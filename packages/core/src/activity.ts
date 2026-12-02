import type { ActivityEvent, ActivityKind, Notification } from "@rootdeck/shared";
import type { DB } from "./db.ts";

type Listener = (e: ActivityEvent) => void;

/** Activity timeline, audit log and in-app notifications. */
export class Journal {
  private listeners = new Set<Listener>();
  private webhook: ((n: Notification) => void) | null = null;
  private muted = new Set<string>();

  private db: DB;
  constructor(db: DB) {
    this.db = db;
  }

  onActivity(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  setWebhook(fn: ((n: Notification) => void) | null) {
    this.webhook = fn;
  }
  setMuted(kinds: string[]) {
    this.muted = new Set(kinds);
  }

  record(kind: ActivityKind, title: string, opts: { severity?: ActivityEvent["severity"]; detail?: string; actor?: string; ref?: string } = {}): ActivityEvent {
    const at = new Date().toISOString();
    const severity = opts.severity ?? "info";
    const r = this.db
      .prepare("INSERT INTO activity (at, kind, severity, title, detail, actor, ref) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(at, kind, severity, title, opts.detail ?? null, opts.actor ?? null, opts.ref ?? null);
    const ev: ActivityEvent = { id: Number(r.lastInsertRowid), at, kind, severity, title, detail: opts.detail, actor: opts.actor, ref: opts.ref };
    for (const l of this.listeners) l(ev);
    return ev;
  }

  activity(limit = 100, before?: number, kind?: string): ActivityEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM activity WHERE (? IS NULL OR id < ?) AND (? IS NULL OR kind = ?) ORDER BY id DESC LIMIT ?`,
      )
      .all(before ?? null, before ?? null, kind ?? null, kind ?? null, Math.min(limit, 500)) as unknown as ActivityEvent[];
    return rows.map((r) => ({ ...r, detail: r.detail ?? undefined, actor: r.actor ?? undefined, ref: r.ref ?? undefined }));
  }

  audit(actor: string, action: string, target: string | null, result: "ok" | "denied" | "error", detail?: string): void {
    this.db
      .prepare("INSERT INTO audit_log (at, actor, action, target, result, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .run(new Date().toISOString(), actor, action, target, result, detail ?? null);
    this.record("security", `${action}${target ? ` ${target}` : ""}: ${result}`, {
      severity: result === "ok" ? "info" : "warning",
      actor,
      detail,
    });
  }

  auditLog(limit = 200) {
    return this.db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(Math.min(limit, 1000));
  }

  /**
   * Create a notification unless an identical dedupe key fired within the window.
   * Returns null when suppressed (muted or duplicate).
   */
  notify(kind: string, severity: Notification["severity"], title: string, body?: string, dedupeKey?: string, dedupeWindowMs = 6 * 3600_000): Notification | null {
    if (this.muted.has(kind)) return null;
    const now = Date.now();
    if (dedupeKey) {
      const since = new Date(now - dedupeWindowMs).toISOString();
      const dup = this.db.prepare("SELECT id FROM notifications WHERE dedupe_key = ? AND at > ? LIMIT 1").get(dedupeKey, since);
      if (dup) return null;
    }
    const at = new Date(now).toISOString();
    const r = this.db
      .prepare("INSERT INTO notifications (at, kind, severity, title, body, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)")
      .run(at, kind, severity, title, body ?? null, dedupeKey ?? null);
    const n: Notification = { id: Number(r.lastInsertRowid), at, kind, severity, title, body, read: false };
    try {
      this.webhook?.(n);
    } catch {
      /* delivery failures are logged by the webhook sender */
    }
    return n;
  }

  notifications(limit = 50): Notification[] {
    const rows = this.db.prepare("SELECT * FROM notifications ORDER BY id DESC LIMIT ?").all(Math.min(limit, 500)) as unknown as (Omit<Notification, "read"> & { read: number })[];
    return rows.map((r) => ({ ...r, body: r.body ?? undefined, read: Boolean(r.read) }));
  }
  unreadCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE read = 0").get() as { c: number }).c;
  }
  markRead(id?: number) {
    if (id === undefined) this.db.prepare("UPDATE notifications SET read = 1").run();
    else this.db.prepare("UPDATE notifications SET read = 1 WHERE id = ?").run(id);
  }

  prune(days = 90) {
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    this.db.prepare("DELETE FROM activity WHERE at < ?").run(cutoff);
    this.db.prepare("DELETE FROM notifications WHERE at < ? AND read = 1").run(cutoff);
  }
}
