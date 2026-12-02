import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.ts";

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

function scrypt(pw: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number; maxmem: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(pw, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw.normalize("NFKC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(keyB64, "base64url");
  const key = await scrypt(pw.normalize("NFKC"), Buffer.from(saltB64, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export interface AuthSession {
  idHash: string;
  csrf: string;
  createdAt: string;
  expiresAt: string;
  elevatedUntil: string | null;
  tailscaleLogin: string | null;
}

export class LoginRateLimitError extends Error {
  public retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super("too many login attempts");
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

interface SessionRow {
  id_hash: string;
  csrf: string;
  created_at: string;
  expires_at: string;
  elevated_until: string | null;
  tailscale_login: string | null;
}

/**
 * Application-level authentication. Network reachability (e.g. being on the
 * tailnet) is never treated as authorization: every API call needs a valid
 * session, mutations need a CSRF token, and privileged features (terminal,
 * destructive operations) need a recent re-authentication ("elevation").
 */
export class AuthService {
  private tickets = new Map<string, { idHash: string; exp: number; purpose: string }>();

  private db: DB;
  private opts: { sessionTtlHours: number; elevationMinutes: number; maxAttempts?: number; windowMinutes?: number };
  constructor(
    db: DB,
    opts: { sessionTtlHours: number; elevationMinutes: number; maxAttempts?: number; windowMinutes?: number },
  ) {
    this.db = db;
    this.opts = opts;
  }

  hasAdmin(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM admin WHERE id = 1").get());
  }

  async setPassword(pw: string): Promise<void> {
    if (pw.length < 12) throw new Error("password must be at least 12 characters");
    const h = await hashPassword(pw);
    this.db
      .prepare(
        "INSERT INTO admin (id, password_hash, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at",
      )
      .run(h, new Date().toISOString());
    // A password change invalidates every existing browser session.
    this.destroyAll();
  }

  private checkRate(remote: string) {
    const max = this.opts.maxAttempts ?? 8;
    const windowMs = (this.opts.windowMinutes ?? 15) * 60_000;
    const now = Date.now();
    this.db.prepare("DELETE FROM login_attempts WHERE at < ?").run(now - windowMs);
    const rows = this.db.prepare("SELECT at FROM login_attempts WHERE remote = ? ORDER BY at ASC").all(remote) as unknown as { at: number }[];
    if (rows.length >= max) {
      const retry = Math.ceil((rows[0]!.at + windowMs - now) / 1000);
      throw new LoginRateLimitError(Math.max(retry, 1));
    }
  }

  async verify(password: string, remote: string): Promise<boolean> {
    this.checkRate(remote);
    const row = this.db.prepare("SELECT password_hash FROM admin WHERE id = 1").get() as { password_hash: string } | undefined;
    const ok = row ? await verifyPassword(password, row.password_hash) : false;
    if (!ok) this.db.prepare("INSERT INTO login_attempts (remote, at) VALUES (?, ?)").run(remote, Date.now());
    else this.db.prepare("DELETE FROM login_attempts WHERE remote = ?").run(remote);
    return ok;
  }

  /** Returns the raw token (set as cookie) and the session record. A fresh login is also elevated. */
  createSession(meta: { userAgent?: string; remote?: string; tailscaleLogin?: string | null }): { token: string; session: AuthSession } {
    const token = randomToken();
    const now = new Date();
    const s: AuthSession = {
      idHash: sha256(token),
      csrf: randomToken(24),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.opts.sessionTtlHours * 3600_000).toISOString(),
      elevatedUntil: new Date(now.getTime() + this.opts.elevationMinutes * 60_000).toISOString(),
      tailscaleLogin: meta.tailscaleLogin ?? null,
    };
    this.db
      .prepare(
        "INSERT INTO auth_sessions (id_hash, csrf, created_at, expires_at, elevated_until, last_seen_at, user_agent, remote, tailscale_login) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(s.idHash, s.csrf, s.createdAt, s.expiresAt, s.elevatedUntil, s.createdAt, meta.userAgent?.slice(0, 300) ?? null, meta.remote ?? null, s.tailscaleLogin);
    return { token, session: s };
  }

  lookup(token: string | undefined | null): AuthSession | null {
    if (!token || token.length > 200) return null;
    const row = this.db.prepare("SELECT * FROM auth_sessions WHERE id_hash = ?").get(sha256(token)) as SessionRow | undefined;
    if (!row) return null;
    if (row.expires_at < new Date().toISOString()) {
      this.db.prepare("DELETE FROM auth_sessions WHERE id_hash = ?").run(row.id_hash);
      return null;
    }
    this.db.prepare("UPDATE auth_sessions SET last_seen_at = ? WHERE id_hash = ?").run(new Date().toISOString(), row.id_hash);
    return {
      idHash: row.id_hash,
      csrf: row.csrf,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      elevatedUntil: row.elevated_until,
      tailscaleLogin: row.tailscale_login,
    };
  }

  isElevated(s: AuthSession): boolean {
    return Boolean(s.elevatedUntil && s.elevatedUntil > new Date().toISOString());
  }

  elevate(s: AuthSession): string {
    const until = new Date(Date.now() + this.opts.elevationMinutes * 60_000).toISOString();
    this.db.prepare("UPDATE auth_sessions SET elevated_until = ? WHERE id_hash = ?").run(until, s.idHash);
    s.elevatedUntil = until;
    return until;
  }

  destroy(s: AuthSession) {
    this.db.prepare("DELETE FROM auth_sessions WHERE id_hash = ?").run(s.idHash);
  }

  destroyAll() {
    this.db.prepare("DELETE FROM auth_sessions").run();
  }

  /** One-time tickets for WebSocket upgrades (bound to a session, 30 s lifetime). */
  issueTicket(s: AuthSession, purpose: string): string {
    const t = randomToken(24);
    const now = Date.now();
    for (const [k, v] of this.tickets) if (v.exp < now) this.tickets.delete(k);
    this.tickets.set(t, { idHash: s.idHash, exp: now + 30_000, purpose });
    return t;
  }

  redeemTicket(t: string, s: AuthSession, purpose: string): boolean {
    const v = this.tickets.get(t);
    this.tickets.delete(t);
    return Boolean(v && v.exp >= Date.now() && v.idHash === s.idHash && v.purpose === purpose);
  }
}
