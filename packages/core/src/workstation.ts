import { readFile } from "node:fs/promises";
import path from "node:path";
import { BRAND, type AgentInfo, type AgentModel, type ComponentStatus, type Config, type Notification } from "@rootdeck/shared";
import { Journal } from "./activity.ts";
import { AGENTS } from "./agents/index.ts";
import { AuthService } from "./auth.ts";
import { BackupManager } from "./backup.ts";
import { ConfigStore } from "./config.ts";
import { openDb, type DB, kvGet, kvSet } from "./db.ts";
import { run } from "./exec.ts";
import { GitHubService } from "./github.ts";
import { McpManager } from "./mcp.ts";
import { MemoryService } from "./memory/service.ts";
import { resolvePaths, type Paths } from "./paths.ts";
import { PrivilegedHelper } from "./privileged.ts";
import { PreviewManager } from "./previews.ts";
import { ProjectRegistry } from "./projects.ts";
import { ServiceManager } from "./services.ts";
import { SessionManager } from "./sessions.ts";
import { SystemCollector } from "./system/metrics.ts";
import { Tmux } from "./tmux.ts";
import { UsageIndexer } from "./usage/indexer.ts";
import { probeClaudeLimits, probeCodexLimits } from "./usage/probe.ts";

export const VERSION = "0.1.0";

/**
 * Composition root shared by the daemon (long-running) and the CLI (doctor,
 * offline fallbacks). All business logic lives in the services below; HTTP
 * routes and CLI commands are thin adapters over them.
 */
export class Workstation {
  readonly journal: Journal;
  readonly auth: AuthService;
  readonly projects: ProjectRegistry;
  readonly sessions: SessionManager;
  readonly system: SystemCollector;
  readonly usage: UsageIndexer;
  readonly helper: PrivilegedHelper;
  readonly services: ServiceManager;
  readonly backups: BackupManager;
  readonly memory: MemoryService;
  readonly mcp: McpManager;
  readonly previews: PreviewManager;
  readonly github: GitHubService;
  private agentCache: { at: number; data: AgentInfo[] } | null = null;

  readonly paths: Paths;
  readonly config: ConfigStore;
  readonly db: DB;
  private constructor(
    paths: Paths,
    config: ConfigStore,
    db: DB,
  ) {
    this.paths = paths;
    this.config = config;
    this.db = db;
    const cfg = () => config.get();
    this.journal = new Journal(db);
    this.journal.setMuted(cfg().notifications.muted);
    this.auth = new AuthService(db, { sessionTtlHours: cfg().auth.sessionTtlHours, elevationMinutes: cfg().auth.elevationMinutes });
    this.projects = new ProjectRegistry(db, () => cfg().workspaceRoots);
    this.sessions = new SessionManager(db, cfg, this.projects, this.journal);
    this.system = new SystemCollector(db, cfg().metrics, (s) => this.onSystemSample(s));
    this.usage = new UsageIndexer(db, { home: paths.home, statuslineDir: paths.statuslineDir, cfg, overrides: () => cfg().usage.pricingOverrides }, this.journal);
    this.helper = new PrivilegedHelper(paths.appDir);
    this.services = new ServiceManager(this.helper);
    this.backups = new BackupManager(db, { cfg, secretsDir: paths.secretsDir, stateDir: paths.stateDir, home: paths.home, dbFile: paths.dbFile, helper: this.helper, journal: this.journal });
    this.memory = new MemoryService({ cfg, home: paths.home, secretsDir: paths.secretsDir, helper: this.helper, journal: this.journal, projects: () => this.projects.list() });
    this.mcp = new McpManager(db, paths.home);
    this.previews = new PreviewManager(this.helper, this.journal);
    this.github = new GitHubService({ clientId: () => cfg().github.clientId, secretsDir: paths.secretsDir, home: paths.home, version: VERSION, journal: this.journal });
    this.journal.setWebhook((n) => void this.deliverWebhook(n));
  }

  static async open(env: NodeJS.ProcessEnv = process.env): Promise<Workstation> {
    const paths = resolvePaths(env);
    const config = await ConfigStore.load(paths.configFile);
    const db = openDb(paths.dbFile);
    return new Workstation(paths, config, db);
  }

  cfg(): Config {
    return this.config.get();
  }

  private onSystemSample(s: { disks: { mount: string; totalBytes: number; availBytes: number }[]; memory: { totalBytes: number; availableBytes: number } }) {
    const warn = this.cfg().notifications.diskFreePercentWarning;
    for (const d of s.disks) {
      const free = (100 * d.availBytes) / Math.max(1, d.totalBytes);
      if (free < warn) {
        this.journal.notify("disk-low", "warning", `Low disk space on ${d.mount}`, `${free.toFixed(1)}% free`, `disk:${d.mount}`, 12 * 3600_000);
      }
    }
  }

  private async deliverWebhook(n: Notification) {
    const url = this.cfg().notifications.webhookUrl;
    if (!url) return;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": `${BRAND.slug}/${VERSION}` },
        body: JSON.stringify({ source: BRAND.slug, host: (await import("node:os")).hostname(), ...n, text: `${n.title}${n.body ? `: ${n.body}` : ""}` }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      this.journal.record("system", "Webhook delivery failed", { severity: "warning", detail: (e as Error).message });
    }
  }

  async agents(force = false): Promise<AgentInfo[]> {
    if (!force && this.agentCache && Date.now() - this.agentCache.at < 60_000) return this.agentCache.data;
    const hooks: Record<string, boolean> = await this.memory.hooksStatus().catch(() => ({ "claude-code": false, codex: false }));
    const provider = await this.memory.providerStatus();
    const data = await Promise.all(
      Object.values(AGENTS).map(async (a) => {
        const info = await a.detect(this.paths.home);
        info.memoryIntegration = !this.cfg().memory.enabled ? "disabled" : !hooks[a.id] ? "awaiting-configuration" : provider.configured ? "ok" : "awaiting-configuration";
        return info;
      }),
    );
    this.agentCache = { at: Date.now(), data };
    return data;
  }

  private limitProbes = new Map<string, { at: number; running: Promise<void> | null; error: string | null }>();
  /**
   * Refresh subscription windows by asking the agent directly, unless an
   * observation (from a session or an earlier probe) is younger than maxAgeMs.
   * Claude probes use a little quota, so they are spaced at least 5 minutes
   * apart even when forced; Codex probes are free and spaced 30 seconds.
   */
  async refreshLimits(agent: "claude-code" | "codex", opts: { force?: boolean; maxAgeMs?: number } = {}): Promise<{ refreshed: boolean; error: string | null }> {
    const state = this.limitProbes.get(agent) ?? { at: 0, running: null, error: null };
    this.limitProbes.set(agent, state);
    if (state.running) {
      await state.running;
      return { refreshed: true, error: state.error };
    }
    const maxAge = opts.maxAgeMs ?? (agent === "codex" ? 5 * 60_000 : 15 * 60_000);
    const minGap = agent === "codex" ? 30_000 : 5 * 60_000;
    const newest = Math.max(0, ...this.usage.rateLimits(agent).map((w) => Date.parse(w.observedAt)));
    const now = Date.now();
    if (now - state.at < minGap || (!opts.force && now - newest < maxAge)) return { refreshed: false, error: state.error };
    state.at = now;
    state.running = (async () => {
      try {
        const obs = agent === "codex" ? await probeCodexLimits(this.paths.home) : await probeClaudeLimits(this.paths.home, this.paths.stateDir);
        for (const o of obs) this.usage.storeLimit(o);
        state.error = null;
      } catch (e) {
        state.error = (e as Error).message;
      } finally {
        state.running = null;
      }
    })();
    await state.running;
    return { refreshed: true, error: state.error };
  }

  private modelCache = new Map<string, { at: number; data: AgentModel[] }>();
  /** Models an agent can start with; cached because Codex fetches its catalog online. */
  async agentModels(id: string, force = false): Promise<AgentModel[]> {
    const adapter = AGENTS[id];
    if (!adapter) return [];
    const hit = this.modelCache.get(id);
    if (!force && hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
    const data = await adapter.models(this.paths.home).catch(() => []);
    if (data.length) this.modelCache.set(id, { at: Date.now(), data });
    return data;
  }

  /** Health checks used by `doctor`, the overview page and post-install verification. */
  async doctor(): Promise<ComponentStatus[]> {
    const now = new Date().toISOString();
    const out: ComponentStatus[] = [];
    const ok = (id: string, name: string, detail?: string): ComponentStatus => ({ id, name, state: "ok", detail, checkedAt: now });
    out.push(ok("database", "Workstation database", this.paths.dbFile));
    const tmux = new Tmux();
    const tv = await tmux.version();
    out.push(tv ? ok("tmux", "tmux", tv) : { id: "tmux", name: "tmux", state: "failed", remedy: "sudo apt-get install tmux", checkedAt: now });
    const gv = await run("git", ["--version"], { timeoutMs: 3000 });
    out.push(gv.code === 0 ? ok("git", "Git", gv.stdout.trim()) : { id: "git", name: "Git", state: "failed", checkedAt: now });
    const ts = await run("tailscale", ["status", "--json"], { timeoutMs: 5000 });
    if (ts.code === 127) out.push({ id: "tailscale", name: "Tailscale", state: "disabled", detail: "not installed", checkedAt: now });
    else {
      try {
        const j = JSON.parse(ts.stdout) as { BackendState?: string; Self?: { DNSName?: string } };
        out.push(
          j.BackendState === "Running"
            ? ok("tailscale", "Tailscale", j.Self?.DNSName?.replace(/\.$/, ""))
            : { id: "tailscale", name: "Tailscale", state: "awaiting-authentication", detail: `state: ${j.BackendState}`, remedy: "sudo tailscale up --ssh", checkedAt: now },
        );
      } catch {
        out.push({ id: "tailscale", name: "Tailscale", state: "unknown", detail: (ts.stderr || ts.stdout).trim().slice(0, 200), checkedAt: now });
      }
    }
    const docker = await run("systemctl", ["is-active", "docker.service"], { timeoutMs: 5000 });
    out.push(
      docker.code === 0 ? ok("docker", "Docker", "systemd service active") :
        { id: "docker", name: "Docker", state: docker.code === 127 || !this.cfg().memory.enabled ? "disabled" : "degraded", detail: "Docker systemd service inactive", checkedAt: now },
    );
    for (const a of await this.agents(true)) {
      out.push({
        id: `agent-${a.id}`,
        name: a.name,
        state: !a.installed ? "disabled" : a.auth === "authenticated" ? "ok" : a.auth === "unauthenticated" ? "awaiting-authentication" : "unknown",
        detail: a.installed ? `${a.version ?? "?"} · ${a.authDetail ?? a.auth}` : "not installed",
        remedy: !a.installed ? AGENTS[a.id]?.installInstructions[0] : a.auth !== "authenticated" ? AGENTS[a.id]?.authInstructions[1] : undefined,
        checkedAt: now,
      });
    }
    out.push(...(await this.memory.status().catch((e: Error) => [{ id: "memory", name: "Memory", state: "failed" as const, detail: e.message, checkedAt: now }])));
    const helperOk = await this.helper.available();
    out.push(helperOk ? ok("helper", "Privileged helper") : { id: "helper", name: "Privileged helper", state: "degraded", detail: "service actions and database dumps unavailable", remedy: "rootdeck repair", checkedAt: now });
    const dests = this.cfg().backup.destinations.filter((d) => d.enabled);
    if (!dests.length) out.push({ id: "backup", name: "Backups", state: "awaiting-configuration", remedy: "Add a destination in Storage & Backups", checkedAt: now });
    for (const d of dests) {
      const last = this.backups.lastSuccess(d.id);
      const age = last ? Date.now() - Date.parse(last.finishedAt ?? last.startedAt) : Infinity;
      out.push({
        id: `backup-${d.id}`,
        name: `Backup: ${d.name}`,
        state: age < 36 * 3600_000 ? "ok" : last ? "degraded" : "awaiting-configuration",
        detail: last ? `last success ${last.finishedAt}` : "no successful backup yet",
        checkedAt: now,
      });
    }
    if (!this.auth.hasAdmin()) out.push({ id: "auth", name: "Dashboard login", state: "awaiting-configuration", remedy: `${BRAND.cli} auth set-password`, checkedAt: now });
    return out;
  }

  /** Installed release info written by the installer. */
  async release(): Promise<{ version: string; channel: string; installedAt: string | null }> {
    try {
      const j = JSON.parse(await readFile(path.join(this.paths.appDir, "release.json"), "utf8")) as { version: string; channel?: string; installedAt?: string };
      return { version: j.version, channel: j.channel ?? "stable", installedAt: j.installedAt ?? null };
    } catch {
      return { version: VERSION, channel: this.cfg().updates.channel, installedAt: null };
    }
  }

  /** Check the configured release feed (GitHub releases API format). No feed configured → "unconfigured". */
  async checkUpdate(): Promise<{ state: "unconfigured" | "up-to-date" | "available" | "error"; current: string; latest?: string; url?: string; error?: string }> {
    const current = (await this.release()).version;
    const url = this.cfg().updates.checkUrl;
    if (!url) return { state: "unconfigured", current };
    try {
      const res = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": `${BRAND.slug}/${current}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = (await res.json()) as { tag_name: string; prerelease: boolean; html_url: string; draft: boolean }[];
      const channel = this.cfg().updates.channel;
      const latest = list.find((r) => !r.draft && (channel === "experimental" || !r.prerelease));
      if (!latest) return { state: "up-to-date", current };
      const v = latest.tag_name.replace(/^v/, "");
      const newer = compareVersions(v, current) > 0;
      kvSet(this.db, "update.last", { at: new Date().toISOString(), latest: v });
      if (newer && kvGet<string>(this.db, "update.notified") !== v) {
        this.journal.notify("update-available", "info", `${BRAND.name} ${v} is available`, latest.html_url, `update:${v}`, 30 * 86400_000);
        kvSet(this.db, "update.notified", v);
      }
      return { state: newer ? "available" : "up-to-date", current, latest: v, url: latest.html_url };
    } catch (e) {
      return { state: "error", current, error: (e as Error).message };
    }
  }

  close() {
    this.system.stop();
    this.usage.stop();
    this.db.close();
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return typeof y === "string" ? 1 : -1; // 1.0 > 1.0-rc
    if (y === undefined) return typeof x === "string" ? -1 : 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}
