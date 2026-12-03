import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { HttpBindings } from "@hono/node-server";
import type { AuthSession, Workstation } from "@rootdeck/core";

export const SESSION_COOKIE = "rd_session";

export type Transport = "tcp" | "unix";

export interface AppEnv {
  Bindings: HttpBindings & { transport: Transport };
  Variables: {
    session: AuthSession | null;
    /** Who performs the request, for the audit log. */
    actor: string;
  };
}

export class HttpError extends Error {
  public status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 501 | 503;
  public code: string;
  public details?: unknown;
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 501 | 503,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Remote address as seen by the daemon (always loopback behind Tailscale Serve). */
export function remoteOf(c: Context<AppEnv>): string {
  if (c.env.transport === "unix") return "unix";
  return c.env.incoming.socket.remoteAddress ?? "unknown";
}

/**
 * Tailscale Serve adds identity headers (Tailscale-User-Login) for requests
 * from tailnet users. They are *additional* context, never a replacement for
 * the application login.
 */
export function tailscaleLogin(c: Context<AppEnv>): string | null {
  return c.req.header("tailscale-user-login") ?? null;
}

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  c.header("Cross-Origin-Opener-Policy", "same-origin");
  c.header("Cross-Origin-Resource-Policy", "same-origin");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  if (c.req.path.startsWith("/api/")) {
    c.header("Cache-Control", "no-store");
    if (!c.res.headers.get("content-security-policy")) c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  }
};

/** Simple fixed-window limiter keyed by session (or remote address). */
export function rateLimiter(limitPerMinute: number): MiddlewareHandler<AppEnv> {
  const hits = new Map<string, { window: number; count: number }>();
  return async (c, next) => {
    if (c.env.transport === "unix") return next();
    const key = c.get("session")?.idHash ?? remoteOf(c);
    const w = Math.floor(Date.now() / 60_000);
    const h = hits.get(key);
    if (!h || h.window !== w) hits.set(key, { window: w, count: 1 });
    else if (++h.count > limitPerMinute) {
      c.header("Retry-After", String(60 - (Math.floor(Date.now() / 1000) % 60)));
      throw new HttpError(429, "rate_limited", "Too many requests");
    }
    if (hits.size > 10_000) hits.clear();
    return next();
  };
}

/** Origins accepted for state-changing browser requests. */
export function allowedOrigins(ws: Workstation, c: Context<AppEnv>): Set<string> {
  const set = new Set<string>();
  const pub = ws.cfg().daemon.publicOrigin;
  if (pub) set.add(pub.replace(/\/$/, ""));
  const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
  if (host) {
    // Tailscale Serve terminates TLS; direct local access is plain http.
    set.add(`https://${host}`);
    if (/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) set.add(`http://${host}`);
  }
  return set;
}

export function checkOrigin(ws: Workstation, c: Context<AppEnv>): boolean {
  const origin = c.req.header("origin");
  if (!origin) {
    // Browsers always send Origin on cross-site POST/fetch; a missing Origin with
    // a cross-site Sec-Fetch-Site is rejected, same-origin navigations are fine.
    const site = c.req.header("sec-fetch-site");
    return !site || site === "same-origin" || site === "none";
  }
  return allowedOrigins(ws, c).has(origin);
}

/**
 * Authentication + authorisation:
 *  - Unix socket: local CLI / agent hooks running as the workstation user (the
 *    socket is mode 0600, owned by that user) → trusted, actor "cli".
 *  - TCP: a valid session cookie is required for everything except /api/v1/health
 *    and the auth endpoints. Mutations additionally need the per-session CSRF
 *    token and an allowed Origin. Optional Tailscale login allowlist on top.
 */
export function authenticate(ws: Workstation): MiddlewareHandler<AppEnv> {
  const PUBLIC = new Set(["/api/v1/health", "/api/v1/auth/state", "/api/v1/auth/login"]);
  return async (c, next) => {
    if (c.env.transport === "unix") {
      c.set("session", null);
      c.set("actor", "cli");
      return next();
    }
    if (c.req.path === "/api/v1/health") return next();
    const allow = ws.cfg().auth.allowedTailscaleLogins;
    const tsLogin = tailscaleLogin(c);
    if (allow.length > 0 && (!tsLogin || !allow.includes(tsLogin))) {
      ws.journal.audit(tsLogin ?? "anonymous", "access.denied", c.req.path, "denied", "tailscale login not in allowlist");
      throw new HttpError(403, "forbidden", "This tailnet identity is not allowed to use the workstation dashboard.");
    }
    const session = ws.auth.lookup(getCookie(c, SESSION_COOKIE));
    if (session?.tailscaleLogin && session.tailscaleLogin !== tsLogin) {
      throw new HttpError(403, "forbidden", "The current tailnet identity differs from the identity that signed in.");
    }
    c.set("session", session);
    c.set("actor", session ? `web${tsLogin ? `:${tsLogin}` : ""}` : "anonymous");
    const mutating = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
    if (mutating && !checkOrigin(ws, c)) {
      ws.journal.audit(c.get("actor"), "csrf.origin", c.req.path, "denied", c.req.header("origin"));
      throw new HttpError(403, "bad_origin", "Cross-origin request rejected");
    }
    if (PUBLIC.has(c.req.path)) return next();
    if (!session) throw new HttpError(401, "unauthenticated", "Login required");
    if (mutating && c.req.header("x-csrf-token") !== session.csrf) {
      ws.journal.audit(c.get("actor"), "csrf.token", c.req.path, "denied");
      throw new HttpError(403, "bad_csrf", "Missing or invalid CSRF token");
    }
    return next();
  };
}

/** Privileged operations require a recent password re-entry in the browser. */
export function requireElevation(ws: Workstation, c: Context<AppEnv>) {
  if (c.env.transport === "unix") return;
  const s = c.get("session");
  if (!s || !ws.auth.isElevated(s)) throw new HttpError(403, "elevation_required", "Confirm your password to continue");
}
