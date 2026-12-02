import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

/** Ordered, append-only migrations. Never edit a released migration. */
const MIGRATIONS: string[] = [
  /* 1 */ `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE admin (id INTEGER PRIMARY KEY CHECK (id = 1), password_hash TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE auth_sessions (
    id_hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    elevated_until TEXT, last_seen_at TEXT NOT NULL, user_agent TEXT, remote TEXT, tailscale_login TEXT);
  CREATE TABLE login_attempts (remote TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX login_attempts_remote ON login_attempts(remote, at);
  CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, target TEXT, result TEXT NOT NULL, detail TEXT);
  CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL,
    severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, actor TEXT, ref TEXT);
  CREATE INDEX activity_at ON activity(at);
  CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL,
    severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT, read INTEGER NOT NULL DEFAULT 0, dedupe_key TEXT);
  CREATE INDEX notifications_dedupe ON notifications(dedupe_key, at);
  CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, remote TEXT,
    memory_opt_out INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL, agent TEXT NOT NULL, project_id TEXT,
    cwd TEXT NOT NULL, branch TEXT, worktree TEXT, model TEXT, tmux_session TEXT UNIQUE, agent_session_id TEXT,
    origin TEXT NOT NULL, created_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT,
    last_event TEXT, last_event_at TEXT);
  CREATE TABLE agent_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, agent TEXT NOT NULL,
    agent_session_id TEXT, event TEXT NOT NULL, detail TEXT, cwd TEXT, tmux_session TEXT);
  CREATE INDEX agent_events_session ON agent_events(agent, agent_session_id, at);
  CREATE TABLE usage_files (path TEXT PRIMARY KEY, agent TEXT NOT NULL, offset INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL);
  CREATE TABLE usage_records (key TEXT PRIMARY KEY, agent TEXT NOT NULL, session_id TEXT, ts TEXT NOT NULL,
    day TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, reasoning INTEGER NOT NULL, cwd TEXT);
  CREATE INDEX usage_records_day ON usage_records(day, agent, model);
  CREATE TABLE rate_limits (agent TEXT NOT NULL, window_id TEXT NOT NULL, label TEXT NOT NULL,
    used_percent REAL NOT NULL, window_minutes INTEGER, resets_at TEXT, observed_at TEXT NOT NULL,
    source TEXT NOT NULL, plan TEXT, PRIMARY KEY (agent, window_id));
  CREATE TABLE rate_limit_history (agent TEXT NOT NULL, window_id TEXT NOT NULL, observed_at TEXT NOT NULL,
    used_percent REAL NOT NULL, PRIMARY KEY (agent, window_id, observed_at));
  CREATE TABLE metrics (t TEXT PRIMARY KEY, cpu REAL, mem REAL NOT NULL, swap REAL NOT NULL, load1 REAL NOT NULL, rx REAL, tx REAL);
  CREATE TABLE backup_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, destination_id TEXT NOT NULL, kind TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL, snapshot_id TEXT, bytes_added INTEGER,
    files_new INTEGER, error TEXT);
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
  `,
  /* 2 */ `
  ALTER TABLE usage_records ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE usage_files ADD COLUMN state TEXT;
  `,
];

export type DB = DatabaseSync;

export function openDb(file: string): DB {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db: DB): number {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = db.prepare("SELECT version FROM schema_version LIMIT 1").get() as { version: number } | undefined;
  let v = row?.version ?? 0;
  if (!row) db.prepare("INSERT INTO schema_version (version) VALUES (0)").run();
  while (v < MIGRATIONS.length) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      v++;
      db.prepare("UPDATE schema_version SET version = ?").run(v);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`database migration ${v + 1} failed: ${(e as Error).message}`);
    }
  }
  return v;
}

export const SCHEMA_VERSION = MIGRATIONS.length;

export function kvGet<T>(db: DB, key: string): T | null {
  const r = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return r ? (JSON.parse(r.value) as T) : null;
}
export function kvSet(db: DB, key: string, value: unknown): void {
  db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(
    key,
    JSON.stringify(value),
    new Date().toISOString(),
  );
}
