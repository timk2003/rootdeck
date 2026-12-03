import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Workstation } from "@rootdeck/core";
import { SESSION_COOKIE } from "./security.ts";

/**
 * Browser terminal. Every terminal is a tmux session, so closing the browser
 * never kills work; the WebSocket only attaches a tmux client inside a PTY.
 *
 * Upgrade requirements (all must hold):
 *  - TCP listener only (never via the CLI socket)
 *  - Origin header matches the dashboard origin
 *  - valid session cookie
 *  - a one-time ticket issued for exactly this session id by an *elevated*
 *    browser session (POST /api/v1/terminal/ticket), at most 30 s old
 */
export const TERMINAL_PATH = "/api/v1/terminal/ws";
const MAX_TERMINALS = 8;

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function originAllowed(ws: Workstation, req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  const allowed = new Set<string>();
  const pub = ws.cfg().daemon.publicOrigin;
  if (pub) allowed.add(pub.replace(/\/$/, ""));
  const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host;
  if (host) {
    allowed.add(`https://${host}`);
    if (/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) allowed.add(`http://${host}`);
  }
  return allowed.has(origin);
}

export class TerminalServer {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private open = new Set<WebSocket>();
  private pty: typeof import("node-pty") | null = null;

  private ws: Workstation;
  constructor(ws: Workstation) {
    this.ws = ws;
  }

  private reject(socket: Duplex, status: number, msg: string) {
    socket.write(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== TERMINAL_PATH) return this.reject(socket, 404, "Not Found");
    const ws = this.ws;
    if (!ws.cfg().auth.terminalEnabled) return this.reject(socket, 403, "Forbidden");
    if (!originAllowed(ws, req)) {
      ws.journal.audit("anonymous", "terminal.open", null, "denied", `bad origin ${req.headers.origin ?? "(none)"}`);
      return this.reject(socket, 403, "Forbidden");
    }
    const session = ws.auth.lookup(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    const allow = ws.cfg().auth.allowedTailscaleLogins;
    const login = req.headers["tailscale-user-login"];
    if (allow.length && (typeof login !== "string" || !allow.includes(login))) return this.reject(socket, 403, "Forbidden");
    if (session?.tailscaleLogin && session.tailscaleLogin !== login) return this.reject(socket, 403, "Forbidden");
    const sessionId = url.searchParams.get("session") ?? "";
    const ticket = url.searchParams.get("ticket") ?? "";
    if (!session || !/^[\w.:-]{1,100}$/.test(sessionId) || !ws.auth.redeemTicket(ticket, session, `terminal:${sessionId}`)) {
      ws.journal.audit("web", "terminal.open", sessionId || null, "denied", "invalid session or ticket");
      return this.reject(socket, 401, "Unauthorized");
    }
    const tmuxName = ws.sessions.tmuxNameFor(sessionId);
    if (!tmuxName) return this.reject(socket, 404, "Not Found");
    if (this.open.size >= MAX_TERMINALS) return this.reject(socket, 503, "Too Many Terminals");
    this.pty ??= await import("node-pty");
    const pty = this.pty;

    this.wss.handleUpgrade(req, socket, head, (conn) => {
      const cols = Math.trunc(Math.min(Math.max(Number(url.searchParams.get("cols")) || 120, 20), 500));
      const rows = Math.trunc(Math.min(Math.max(Number(url.searchParams.get("rows")) || 32, 5), 200));
      const argv = ws.sessions.tmuxClient().attachArgv(tmuxName);
      const env: Record<string, string> = {};
      for (const k of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL", "TMUX_TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
      env.TERM = "xterm-256color";
      env.COLORTERM = "truecolor";
      let term: ReturnType<typeof pty.spawn>;
      try {
        term = pty.spawn(argv[0]!, argv.slice(1), { name: "xterm-256color", cols, rows, cwd: ws.paths.home, env });
      } catch (error) {
        console.error("[terminal] Could not start tmux attachment", error);
        conn.close(1011, "Could not start the terminal attachment");
        return;
      }
      this.open.add(conn);
      const actor = `web${session.tailscaleLogin ? `:${session.tailscaleLogin}` : ""}`;
      ws.journal.audit(actor, "terminal.open", sessionId, "ok", tmuxName);

      let paused = false;
      term.onData((d) => {
        if (conn.readyState !== conn.OPEN) return;
        conn.send(d);
        if (!paused && conn.bufferedAmount > 1024 * 1024) {
          paused = true;
          term.pause();
        }
      });
      let lastPong = Date.now();
      let lastPing = 0;
      conn.on("pong", () => { lastPong = Date.now(); });
      const drain = setInterval(() => {
        const now = Date.now();
        if (now - lastPong > 45_000) {
          conn.terminate();
          return;
        }
        if (now - lastPing > 15_000 && conn.readyState === conn.OPEN) {
          lastPing = now;
          conn.ping();
        }
        if (paused && conn.bufferedAmount < 256 * 1024) {
          paused = false;
          term.resume();
        }
        // the login session may have been revoked (logout / password change)
        if (!ws.auth.lookup(parseCookies(req.headers.cookie)[SESSION_COOKIE])) conn.close(4001, "session ended");
      }, 1000);
      term.onExit(() => conn.close(1000, "detached"));

      conn.on("message", (raw, isBinary) => {
        if (isBinary) return;
        let msg: { t?: string; d?: unknown; c?: unknown; r?: unknown };
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg.t === "i" && typeof msg.d === "string" && msg.d.length <= 64 * 1024) term.write(msg.d);
        else if (msg.t === "r") {
          const c = Number(msg.c);
          const r = Number(msg.r);
          if (Number.isInteger(c) && Number.isInteger(r) && c >= 20 && c <= 500 && r >= 5 && r <= 200) term.resize(c, r);
        }
      });
      conn.on("close", () => {
        clearInterval(drain);
        this.open.delete(conn);
        try {
          term.kill(); // kills only the tmux *client*; the tmux session keeps running
        } catch {
          /* already gone */
        }
        ws.journal.audit(actor, "terminal.close", sessionId, "ok");
      });
    });
  }

  get count() {
    return this.open.size;
  }

  closeAll() {
    for (const c of this.open) c.close(1001, "server shutting down");
  }
}
