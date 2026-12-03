import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { BackupDestination, BackupRun, BackupSnapshot, Config } from "@rootdeck/shared";
import type { Journal } from "./activity.ts";
import type { DB } from "./db.ts";
import { run, runStreaming } from "./exec.ts";
import { writeFileAtomic } from "./fsutil.ts";
import type { PrivilegedHelper } from "./privileged.ts";

/**
 * Encrypted backups with restic. Secrets (repository password, S3 keys, SSH
 * key path) live in <state>/secrets/backup-<id>.env (mode 0600) and are passed
 * to restic through the environment, never on the command line.
 *
 * What is backed up:
 *   - workspace repositories incl. uncommitted changes (dependency/build dirs excluded)
 *   - a consistent copy of the workstation database (VACUUM INTO)
 *   - a pg_dump of the Hindsight database (via the privileged helper)
 *   - workstation + agent configuration that contains no credentials
 * Agent OAuth credentials (~/.claude/.credentials.json, ~/.codex/auth.json) are
 * deliberately excluded: re-authenticate after restoring on a new machine.
 */

const SECRET_KEYS = ["RESTIC_PASSWORD", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION", "SSH_KEY_FILE", "SSH_PORT"] as const;
export type BackupSecrets = Partial<Record<(typeof SECRET_KEYS)[number], string>>;

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1");
  }
  return out;
}

/** Build the restic invocation pieces for a destination. */
export function resticArgsFor(dest: BackupDestination, secrets: BackupSecrets): { repo: string; extra: string[] } {
  const extra: string[] = [];
  if (dest.kind === "hetzner-storagebox" || dest.kind === "sftp") {
    const port = secrets.SSH_PORT ?? (dest.kind === "hetzner-storagebox" ? "23" : "22");
    const sshArgs = [`-p ${port}`, "-o BatchMode=yes", "-o StrictHostKeyChecking=yes", "-o ServerAliveInterval=60"];
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("invalid SSH port");
    if (secrets.SSH_KEY_FILE && !/^\/[\w./-]+$/.test(secrets.SSH_KEY_FILE)) throw new Error("invalid SSH key path");
    if (secrets.SSH_KEY_FILE) sshArgs.push(`-i ${secrets.SSH_KEY_FILE}`);
    extra.push("-o", `sftp.args=${sshArgs.join(" ")}`);
  }
  return { repo: dest.repository, extra };
}

export function validateRepository(dest: Pick<BackupDestination, "kind" | "repository">): string | null {
  const r = dest.repository;
  switch (dest.kind) {
    case "local":
      return r.startsWith("/") ? null : "local repository must be an absolute path";
    case "sftp":
    case "hetzner-storagebox":
      if (!/^sftp:[\w.-]+@[\w.-]+:[\w./-]*$/.test(r)) return "expected sftp:user@host:/path";
      if (dest.kind === "hetzner-storagebox" && !/@[\w-]+\.your-storagebox\.de:/.test(r)) return "Hetzner Storage Box hosts look like uXXXXX.your-storagebox.de";
      return null;
    case "s3":
      return /^s3:https:\/\/[\w.-]+(:\d+)?\/[\w.-]+(\/[\w./-]*)?$/.test(r) ? null : "expected s3:https://endpoint/bucket[/prefix]";
  }
}

export class BackupManager {
  private active = new Set<string>();

  private db: DB;
  private opts: { cfg: () => Config; secretsDir: string; stateDir: string; home: string; dbFile: string; helper: PrivilegedHelper; journal: Journal };
  constructor(
    db: DB,
    opts: { cfg: () => Config; secretsDir: string; stateDir: string; home: string; dbFile: string; helper: PrivilegedHelper; journal: Journal },
  ) {
    this.db = db;
    this.opts = opts;
  }

  private secretsFile(id: string) {
    return path.join(this.opts.secretsDir, `backup-${id}.env`);
  }

  async readSecrets(id: string): Promise<BackupSecrets> {
    try {
      const all = parseEnvFile(await readFile(this.secretsFile(id), "utf8"));
      const out: BackupSecrets = {};
      for (const k of SECRET_KEYS) if (all[k]) out[k] = all[k];
      return out;
    } catch {
      return {};
    }
  }

  async writeSecrets(id: string, s: BackupSecrets): Promise<void> {
    const cur = await this.readSecrets(id);
    const merged = { ...cur, ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== "")) };
    for (const [k, v] of Object.entries(merged)) if (/[\n\r]/.test(v ?? "")) throw new Error(`invalid value for ${k}`);
    await mkdir(this.opts.secretsDir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.secretsFile(id), Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", 0o600);
  }

  async hasPassword(id: string) {
    return Boolean((await this.readSecrets(id)).RESTIC_PASSWORD);
  }

  private dest(id: string): BackupDestination {
    const d = this.opts.cfg().backup.destinations.find((x) => x.id === id);
    if (!d) throw new Error(`unknown backup destination ${id}`);
    return d;
  }

  private async restic(dest: BackupDestination, args: string[], timeoutMs = 6 * 3600_000) {
    const invalid = validateRepository(dest);
    if (invalid) throw new Error(invalid);
    const s = await this.readSecrets(dest.id);
    if (!s.RESTIC_PASSWORD) throw new Error("repository password not configured");
    const { repo, extra } = resticArgsFor(dest, s);
    const env: NodeJS.ProcessEnv = { ...process.env, RESTIC_REPOSITORY: repo, RESTIC_PASSWORD: s.RESTIC_PASSWORD, RESTIC_CACHE_DIR: path.join(this.opts.stateDir, "restic-cache") };
    if (s.AWS_ACCESS_KEY_ID) env.AWS_ACCESS_KEY_ID = s.AWS_ACCESS_KEY_ID;
    if (s.AWS_SECRET_ACCESS_KEY) env.AWS_SECRET_ACCESS_KEY = s.AWS_SECRET_ACCESS_KEY;
    if (s.AWS_DEFAULT_REGION) env.AWS_DEFAULT_REGION = s.AWS_DEFAULT_REGION;
    return { env, args: [...extra, ...args], timeoutMs };
  }

  async resticVersion(): Promise<string | null> {
    const r = await run("restic", ["version"], { timeoutMs: 5000 });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** Initialise the repository if it does not exist yet. */
  async init(id: string): Promise<"created" | "exists"> {
    const dest = this.dest(id);
    const err = validateRepository(dest);
    if (err) throw new Error(err);
    const x = await this.restic(dest, ["cat", "config"]);
    const probe = await run("restic", x.args, { env: x.env, timeoutMs: 120_000 });
    if (probe.code === 0) return "exists";
    const i = await this.restic(dest, ["init"]);
    const r = await run("restic", i.args, { env: i.env, timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").slice(-3).join(" ") || "restic init failed");
    this.opts.journal.record("backup", `Initialised backup repository ${dest.name}`);
    return "created";
  }

  private startRun(destId: string, kind: BackupRun["kind"]): number {
    const r = this.db.prepare("INSERT INTO backup_runs (destination_id, kind, started_at, status) VALUES (?, ?, ?, 'running')").run(destId, kind, new Date().toISOString());
    return Number(r.lastInsertRowid);
  }
  private finishRun(id: number, patch: Partial<Pick<BackupRun, "status" | "snapshotId" | "bytesAdded" | "filesNew" | "error">>) {
    this.db
      .prepare("UPDATE backup_runs SET finished_at = ?, status = ?, snapshot_id = ?, bytes_added = ?, files_new = ?, error = ? WHERE id = ?")
      .run(new Date().toISOString(), patch.status ?? "failed", patch.snapshotId ?? null, patch.bytesAdded ?? null, patch.filesNew ?? null, patch.error ?? null, id);
  }

  /** Paths included in a backup (existing ones only). */
  async includePaths(staging: string): Promise<string[]> {
    const cfg = this.opts.cfg();
    const h = this.opts.home;
    const candidates = [
      staging,
      ...(cfg.backup.includeProjects ? cfg.workspaceRoots : []),
      path.join(h, ".claude", "CLAUDE.md"),

      path.join(h, ".claude", "skills"),
      path.join(h, ".claude", "agents"),
      path.join(h, ".claude", "commands"),

      path.join(h, ".codex", "AGENTS.md"),
      path.join(h, ".codex", "skills"),
      ...(cfg.backup.includeAgentContexts ? [
        path.join(h, ".claude", "projects"),
        path.join(h, ".codex", "sessions"),
        path.join(h, ".codex", "archived_sessions"),
      ] : []),
      ...cfg.backup.extraPaths,
    ];
    const out: string[] = [];
    for (const c of candidates) if (await stat(c).then(() => true, () => false)) out.push(c);
    return out;
  }

  async backup(id: string, actor: string): Promise<BackupRun> {
    const dest = this.dest(id);
    if (this.active.has(id)) throw new Error("a backup for this destination is already running");
    this.active.add(id);
    const runId = this.startRun(id, "backup");
    const staging = path.join(this.opts.stateDir, "backup-staging", id);
    try {
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true, mode: 0o700 });
      // 1. consistent copy of the workstation database
      const { DatabaseSync } = await import("node:sqlite");
      const src = new DatabaseSync(this.opts.dbFile);
      try {
        src.exec(`VACUUM INTO '${path.join(staging, "rootdeck.db").replace(/'/g, "''")}'`);
      } finally {
        src.close();
      }
      const dumpPath = path.join(staging, "hindsight.sql");
      const memoryConfigured = await stat(path.join(this.opts.secretsDir, "memory.env")).then((file) => file.isFile(), () => false);
      const dumped = memoryConfigured && await this.opts.helper.dumpMemory(dumpPath).catch(() => false);
      if (!dumped) await rm(dumpPath, { force: true });
      const config = structuredClone(this.opts.cfg());
      config.notifications.webhookUrl = null;
      await writeFileAtomic(path.join(staging, "config.json"), JSON.stringify(config, null, 2) + "\n", 0o600);

      const paths = await this.includePaths(staging);
      const excludes = [
        ...this.opts.cfg().backup.excludes,
        ".credentials.json", "auth.json", ".env", ".env.*", "*.env", ".ssh", "*.pem", "*.key",
        ".npmrc", ".netrc", ".git-credentials", "credentials", this.opts.secretsDir,
        ...(dest.kind === "local" ? [dest.repository] : []),
      ];
      const args = ["backup", "--json", "--tag", "rootdeck", "--exclude-caches", "--one-file-system"];
      for (const e of excludes) args.push("--exclude", e);
      args.push("--", ...paths);
      const x = await this.restic(dest, args);
      let summary: Record<string, unknown> | null = null;
      let lastErr = "";
      const code = await runStreaming(
        "restic",
        x.args,
        (line, stream) => {
          if (stream === "stderr") {
            lastErr = line;
            return;
          }
          if (!line.includes('"summary"')) return;
          try {
            const j = JSON.parse(line);
            if (j.message_type === "summary") summary = j;
          } catch {
            /* progress lines */
          }
        },
        { env: x.env, timeoutMs: x.timeoutMs },
      );
      // restic exit 3 = snapshot created but some files could not be read
      if ((code !== 0 && code !== 3) || !summary) throw new Error(lastErr || `restic exited ${code}`);
      const s = summary as { snapshot_id: string; data_added: number; files_new: number };
      const warning = [code === 3 ? "Some files could not be read" : "", memoryConfigured && !dumped ? "Hindsight database was not included" : ""].filter(Boolean).join(". ");
      this.finishRun(runId, { status: warning ? "failed" : "succeeded", snapshotId: s.snapshot_id, bytesAdded: s.data_added, filesNew: s.files_new, error: warning || null });
      this.opts.journal.record("backup", `Backup snapshot ${s.snapshot_id.slice(0, 8)} written to ${dest.name}`, { actor, detail: warning || undefined, severity: warning ? "warning" : "info" });
      if (!warning) await this.forget(dest).catch((e: Error) => this.opts.journal.record("backup", `Retention cleanup failed for ${dest.name}`, { severity: "warning", detail: e.message }));
    } catch (e) {
      const msg = (e as Error).message;
      this.finishRun(runId, { status: "failed", error: msg });
      this.opts.journal.record("backup", `Backup to ${dest.name} failed`, { actor, severity: "error", detail: msg });
      this.opts.journal.notify("backup-failed", "error", `Backup to ${dest.name} failed`, msg, `backup:${id}:${new Date().toDateString()}`);
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      this.active.delete(id);
    }
    return this.runs(1, id, runId)[0]!;
  }

  private async forget(dest: BackupDestination) {
    const r = dest.retention;
    const x = await this.restic(dest, ["forget", "--tag", "rootdeck", "--prune", "--keep-daily", String(r.daily), "--keep-weekly", String(r.weekly), "--keep-monthly", String(r.monthly)]);
    const res = await run("restic", x.args, { env: x.env, timeoutMs: x.timeoutMs });
    if (res.code !== 0) throw new Error(res.stderr.trim().split("\n").pop() ?? "forget failed");
  }

  async snapshots(id: string): Promise<BackupSnapshot[]> {
    const dest = this.dest(id);
    const x = await this.restic(dest, ["snapshots", "--json", "--tag", "rootdeck"]);
    const r = await run("restic", x.args, { env: x.env, timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() ?? "could not list snapshots");
    const list = JSON.parse(r.stdout || "[]") as { id: string; short_id: string; time: string; hostname: string; paths: string[]; tags?: string[] }[];
    return list.map((s) => ({ id: s.id, shortId: s.short_id, time: s.time, hostname: s.hostname, paths: s.paths, tags: s.tags ?? [] })).reverse();
  }

  /** Repository integrity check (reads a sample of pack data). */
  async check(id: string, actor: string): Promise<BackupRun> {
    const dest = this.dest(id);
    const x = await this.restic(dest, ["check", "--read-data-subset=2%"]);
    const runId = this.startRun(id, "check");
    const r = await run("restic", x.args, { env: x.env, timeoutMs: x.timeoutMs });
    if (r.code === 0) {
      this.finishRun(runId, { status: "succeeded" });
      this.opts.journal.record("backup", `Integrity check of ${dest.name} passed`, { actor });
    } else {
      const err = r.stderr.trim().split("\n").slice(-3).join(" ");
      this.finishRun(runId, { status: "failed", error: err });
      this.opts.journal.notify("backup-failed", "error", `Integrity check of ${dest.name} failed`, err);
    }
    return this.runs(1, id, runId)[0]!;
  }

  /**
   * Restore a snapshot into a NEW directory (never in place). With verify=true
   * the restored workstation database is opened to prove it is readable.
   */
  async restore(id: string, snapshot: string, target: string, actor: string, verify = true): Promise<BackupRun> {
    if (!/^([0-9a-f]{8,64}|latest)$/.test(snapshot)) throw new Error("invalid snapshot id");
    const exists = await stat(target).then(() => true, () => false);
    if (exists) throw new Error("restore target must not exist; choose a new directory");
    const dest = this.dest(id);
    const x = await this.restic(dest, ["restore", snapshot, "--target", target, "--verify"]);
    await mkdir(target, { mode: 0o700 });
    const runId = this.startRun(id, verify ? "restore-test" : "restore");
    const r = await run("restic", x.args, { env: x.env, timeoutMs: x.timeoutMs });
    if (r.code !== 0) {
      const err = r.stderr.trim().split("\n").slice(-3).join(" ");
      this.finishRun(runId, { status: "failed", error: err });
      return this.runs(1, id, runId)[0]!;
    }
    let error: string | null = null;
    if (verify) {
      const current = path.join(target, this.opts.stateDir, "backup-staging", id, "rootdeck.db");
      const staged = await stat(current).then(() => current, () => path.join(target, this.opts.stateDir, "backup-staging", "rootdeck.db"));
      try {
        const { DatabaseSync } = await import("node:sqlite");
        const d = new DatabaseSync(staged, { readOnly: true });
        const v = d.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
        d.close();
        if (v.integrity_check !== "ok") error = `restored database integrity: ${v.integrity_check}`;
      } catch (e) {
        error = `restored database not readable: ${(e as Error).message}`;
      }
    }
    this.finishRun(runId, { status: error ? "failed" : "succeeded", snapshotId: snapshot, error });
    this.opts.journal.record("backup", `Restored snapshot ${snapshot.slice(0, 8)} to ${target}`, { actor, severity: error ? "error" : "info", detail: error ?? undefined });
    return this.runs(1, id, runId)[0]!;
  }

  runs(limit = 50, destId?: string, runId?: number): BackupRun[] {
    const rows = this.db
      .prepare("SELECT * FROM backup_runs WHERE (? IS NULL OR destination_id = ?) AND (? IS NULL OR id = ?) ORDER BY id DESC LIMIT ?")
      .all(destId ?? null, destId ?? null, runId ?? null, runId ?? null, limit) as unknown as {
      id: number;
      destination_id: string;
      kind: BackupRun["kind"];
      started_at: string;
      finished_at: string | null;
      status: BackupRun["status"];
      snapshot_id: string | null;
      bytes_added: number | null;
      files_new: number | null;
      error: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      destinationId: r.destination_id,
      kind: r.kind,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      status: r.status,
      snapshotId: r.snapshot_id,
      bytesAdded: r.bytes_added,
      filesNew: r.files_new,
      error: r.error,
    }));
  }

  lastSuccess(destId: string): BackupRun | null {
    return this.runs(200, destId).find((r) => r.kind === "backup" && r.status === "succeeded") ?? null;
  }

  isRunning(destId: string) {
    return this.active.has(destId);
  }
}
