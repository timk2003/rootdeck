import { createHash } from "node:crypto";
import type { Workstation } from "@rootdeck/core";

type Listener = (event: string, data: unknown) => void;

/**
 * Fan-out of realtime updates to dashboard clients (SSE). Sessions are polled
 * (cheap: one `tmux list-panes`) and only pushed when something changed; the
 * poll also drives state-transition notifications in the SessionManager.
 */
export class Hub {
  private listeners = new Map<Listener, () => void>();
  private timers: NodeJS.Timeout[] = [];
  private lastSessionsHash = "";
  private lastUnread = -1;
  private polling = false;

  private ws: Workstation;
  constructor(ws: Workstation) {
    this.ws = ws;
  }

  subscribe(l: Listener, close: () => void): () => void {
    this.listeners.set(l, close);
    return () => this.listeners.delete(l);
  }

  emit(event: string, data: unknown) {
    for (const l of this.listeners.keys()) {
      try {
        l(event, data);
      } catch {
        /* a broken client must not affect others */
      }
    }
  }

  get clients() {
    return this.listeners.size;
  }

  start() {
    this.ws.journal.onActivity((e) => this.emit("activity", e));
    const every = (ms: number, fn: () => Promise<void> | void) => {
      const t = setInterval(() => void Promise.resolve(fn()).catch((e) => console.error("[hub]", e)), ms);
      t.unref();
      this.timers.push(t);
    };
    every(3000, () => this.pollSessions());
    every(this.ws.cfg().metrics.intervalSeconds * 1000, () => {
      const s = this.ws.system.latest();
      if (s && this.listeners.size) this.emit("system", s);
    });
  }

  /** Re-poll immediately (after a mutation). */
  kick() {
    void this.pollSessions().catch(() => {});
  }

  private async pollSessions() {
    if (this.polling) return;
    this.polling = true;
    try {
      const sessions = await this.ws.sessions.list();
      const hash = createHash("sha1")
        .update(JSON.stringify(sessions.map((s) => [s.id, s.name, s.state.state, s.state.confidence, s.attachedClients, s.endedAt])))
        .digest("hex");
      if (hash !== this.lastSessionsHash) {
        this.lastSessionsHash = hash;
        this.emit("sessions", sessions);
      }
      const unread = this.ws.journal.unreadCount();
      if (unread !== this.lastUnread) {
        this.lastUnread = unread;
        this.emit("notifications", { unread, latest: this.ws.journal.notifications(5) });
      }
    } finally {
      this.polling = false;
    }
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    for (const close of this.listeners.values()) close();
    this.listeners.clear();
  }
}
