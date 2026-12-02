import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentUsageSummary, Config, RateLimitWindow, TokenTotals, UsageDay } from "@rootdeck/shared";
import type { DB } from "../db.ts";
import type { Journal } from "../activity.ts";
import { parseClaudeLine, parseClaudeStatusline, parseCodexLine, type CodexFileState, type RateLimitObservation, type UsageRecord } from "./parsers.ts";
import { estimateCost, PRICING_AS_OF, priceFor, type ModelPrice } from "./pricing.ts";

const STALE_AFTER_MS = 60 * 60_000;

async function walk(dir: string, depth: number, out: string[] = []): Promise<string[]> {
  if (depth < 0) return out;
  let ents;
  try {
    ents = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, depth - 1, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

const localDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const zero = (): TokenTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });

/**
 * Incrementally indexes local agent usage (transcripts / rollouts / status
 * line snapshots). Reads only new bytes of each file; never sends data anywhere.
 */
export class UsageIndexer {
  private running = false;
  private timer: NodeJS.Timeout | null = null;

  private db: DB;
  private opts: { home: string; statuslineDir: string; cfg: () => Config; overrides?: () => Record<string, ModelPrice> };
  private journal?: Journal;
  constructor(
    db: DB,
    opts: { home: string; statuslineDir: string; cfg: () => Config; overrides?: () => Record<string, ModelPrice> },
    journal?: Journal,
  ) {
    this.db = db;
    this.opts = opts;
    this.journal = journal;
  }

  start(intervalMs = 60_000) {
    void this.scan().catch(() => {});
    this.timer = setInterval(() => void this.scan().catch(() => {}), intervalMs);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async scan(): Promise<{ files: number; records: number }> {
    if (this.running) return { files: 0, records: 0 };
    this.running = true;
    try {
      const cutoff = Date.now() - this.opts.cfg().usage.retentionDays * 86400_000;
      let files = 0;
      let records = 0;
      const claudeFiles = await walk(path.join(this.opts.home, ".claude", "projects"), 3);
      for (const f of claudeFiles) {
        const r = await this.ingestFile(f, "claude-code", cutoff);
        files += r ? 1 : 0;
        records += r;
      }
      const codexRoot = process.env.CODEX_HOME ?? path.join(this.opts.home, ".codex");
      const codexFiles = [...(await walk(path.join(codexRoot, "sessions"), 4)), ...(await walk(path.join(codexRoot, "archived_sessions"), 1))];
      for (const f of codexFiles) {
        const r = await this.ingestFile(f, "codex", cutoff);
        files += r ? 1 : 0;
        records += r;
      }
      await this.ingestStatusline();
      this.prune();
      this.checkAlerts();
      return { files, records };
    } finally {
      this.running = false;
    }
  }

  private async ingestFile(file: string, agent: "claude-code" | "codex", cutoff: number): Promise<number> {
    const st = await stat(file).catch(() => null);
    if (!st || st.mtimeMs < cutoff) return 0;
    const row = this.db.prepare("SELECT offset, size, mtime_ms, state FROM usage_files WHERE path = ?").get(file) as
      | { offset: number; size: number; mtime_ms: number; state: string | null }
      | undefined;
    let offset = row?.offset ?? 0;
    let state: CodexFileState = row?.state ? JSON.parse(row.state) : { sessionId: null, cwd: null, model: null, lastTotal: null };
    if (row && st.size < row.offset) {
      offset = 0; // truncated or replaced
      state = { sessionId: null, cwd: null, model: null, lastTotal: null };
    }
    if (row && st.size === row.size && st.mtimeMs === row.mtime_ms) return 0;
    if (st.size === offset) return 0;

    const fh = await open(file, "r");
    let buf: Buffer;
    try {
      const len = Math.min(st.size - offset, 64 * 1024 * 1024);
      buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, offset);
    } finally {
      await fh.close();
    }
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return 0;
    const text = buf.subarray(0, lastNl + 1).toString("utf8");
    const recs: UsageRecord[] = [];
    const limits: RateLimitObservation[] = [];
    let pos = offset;
    for (const line of text.split("\n")) {
      const lineKey = `${path.basename(file)}:${pos}`;
      pos += Buffer.byteLength(line, "utf8") + 1;
      if (!line) continue;
      if (agent === "claude-code") {
        const r = parseClaudeLine(line);
        if (r) recs.push(r);
      } else {
        const r = parseCodexLine(line, state, lineKey);
        if (r.record) recs.push(r.record);
        limits.push(...r.limits);
      }
    }
    const ins = this.db.prepare(
      "INSERT OR IGNORE INTO usage_records (key, agent, session_id, ts, day, model, input, output, cache_read, cache_write, cache_write_1h, reasoning, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.exec("BEGIN");
    try {
      for (const r of recs) ins.run(r.key, r.agent, r.sessionId, r.ts, localDay(r.ts), r.model, r.input, r.output, r.cacheRead, r.cacheWrite, r.cacheWrite1h, r.reasoning, r.cwd);
      this.db
        .prepare(
          "INSERT INTO usage_files (path, agent, offset, size, mtime_ms, state) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, size = excluded.size, mtime_ms = excluded.mtime_ms, state = excluded.state",
        )
        .run(file, agent, offset + lastNl + 1, st.size, st.mtimeMs, agent === "codex" ? JSON.stringify(state) : null);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    // the newest observation per window wins
    for (const l of limits.sort((a, b) => a.observedAt.localeCompare(b.observedAt))) this.storeLimit(l);
    return recs.length;
  }

  private async ingestStatusline() {
    let files: string[] = [];
    try {
      files = (await readdir(this.opts.statuslineDir)).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of files) {
      const p = path.join(this.opts.statuslineDir, f);
      const st = await stat(p).catch(() => null);
      if (!st) continue;
      const obs = parseClaudeStatusline(await readFile(p, "utf8").catch(() => ""), new Date(st.mtimeMs).toISOString());
      for (const o of obs) this.storeLimit(o);
    }
  }

  storeLimit(l: RateLimitObservation) {
    const cur = this.db.prepare("SELECT observed_at FROM rate_limits WHERE agent = ? AND window_id = ?").get(l.agent, l.windowId) as { observed_at: string } | undefined;
    if (cur && cur.observed_at >= l.observedAt) return;
    this.db
      .prepare(
        "INSERT INTO rate_limits (agent, window_id, label, used_percent, window_minutes, resets_at, observed_at, source, plan) VALUES (?, ?, ?, ?, ?, ?, ?, 'provider-reported', ?) ON CONFLICT(agent, window_id) DO UPDATE SET label = excluded.label, used_percent = excluded.used_percent, window_minutes = excluded.window_minutes, resets_at = excluded.resets_at, observed_at = excluded.observed_at, plan = COALESCE(excluded.plan, rate_limits.plan)",
      )
      .run(l.agent, l.windowId, l.label, l.usedPercent, l.windowMinutes, l.resetsAt, l.observedAt, l.plan);
    // history at most every 5 minutes per window
    const bucket = new Date(Math.floor(Date.parse(l.observedAt) / 300_000) * 300_000).toISOString();
    this.db.prepare("INSERT OR REPLACE INTO rate_limit_history (agent, window_id, observed_at, used_percent) VALUES (?, ?, ?, ?)").run(l.agent, l.windowId, bucket, l.usedPercent);
  }

  rateLimits(agent: string): RateLimitWindow[] {
    const rows = this.db.prepare("SELECT * FROM rate_limits WHERE agent = ? ORDER BY window_minutes").all(agent) as unknown as {
      window_id: string;
      label: string;
      used_percent: number;
      window_minutes: number | null;
      resets_at: string | null;
      observed_at: string;
    }[];
    const now = Date.now();
    return rows.map((r) => {
      const reset = r.resets_at ? Date.parse(r.resets_at) : null;
      const resetSinceObservation = reset !== null && reset < now;
      return {
        id: r.window_id,
        label: r.label,
        // A window that has reset since we last saw it: the old percentage no longer applies.
        usedPercent: resetSinceObservation ? 0 : r.used_percent,
        windowMinutes: r.window_minutes,
        resetsAt: resetSinceObservation ? null : r.resets_at,
        source: "provider-reported",
        observedAt: r.observed_at,
        stale: resetSinceObservation || now - Date.parse(r.observed_at) > STALE_AFTER_MS,
      };
    });
  }

  rateLimitHistory(agent: string, hours = 24 * 7) {
    const since = new Date(Date.now() - hours * 3600_000).toISOString();
    return this.db
      .prepare("SELECT window_id AS windowId, observed_at AS t, used_percent AS usedPercent FROM rate_limit_history WHERE agent = ? AND observed_at >= ? ORDER BY observed_at")
      .all(agent, since);
  }

  days(days = 30, agent?: string): UsageDay[] {
    const since = localDay(new Date(Date.now() - (days - 1) * 86400_000).toISOString());
    const rows = this.db
      .prepare(
        `SELECT day, agent, model, (input + cache_read + cache_write) > 100000 AS long_prompt,
           SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
           SUM(cache_write_1h) AS cache_write_1h, SUM(reasoning) AS reasoning, COUNT(DISTINCT session_id) AS sessions
         FROM usage_records WHERE day >= ? AND (? IS NULL OR agent = ?)
         GROUP BY day, agent, model, long_prompt ORDER BY day`,
      )
      .all(since, agent ?? null, agent ?? null) as unknown as {
      day: string;
      agent: string;
      model: string;
      long_prompt: number;
      input: number;
      output: number;
      cache_read: number;
      cache_write: number;
      cache_write_1h: number;
      reasoning: number;
      sessions: number;
    }[];
    const overrides = this.opts.overrides?.() ?? {};
    const merged = new Map<string, UsageDay>();
    for (const r of rows) {
      const k = `${r.day}|${r.agent}|${r.model}`;
      const t = { input: r.input, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write, reasoning: r.reasoning };
      const cost = estimateCost(r.model, { ...t, cacheWrite1h: r.cache_write_1h }, overrides, r.long_prompt ? 100_001 : 0);
      const ex = merged.get(k);
      if (!ex) {
        merged.set(k, { date: r.day, agent: r.agent, model: r.model, tokens: t, estimatedCostUsd: cost, sessions: r.sessions });
      } else {
        ex.tokens.input += t.input;
        ex.tokens.output += t.output;
        ex.tokens.cacheRead += t.cacheRead;
        ex.tokens.cacheWrite += t.cacheWrite;
        ex.tokens.reasoning += t.reasoning;
        ex.estimatedCostUsd = ex.estimatedCostUsd === null || cost === null ? null : ex.estimatedCostUsd + cost;
        ex.sessions = Math.max(ex.sessions, r.sessions);
      }
    }
    return [...merged.values()];
  }

  summary(agent: "claude-code" | "codex"): AgentUsageSummary {
    const cfg = this.opts.cfg();
    const d30 = this.days(30, agent);
    const today = localDay(new Date().toISOString());
    const sum = (list: UsageDay[]) =>
      list.reduce((a, d) => {
        a.input += d.tokens.input;
        a.output += d.tokens.output;
        a.cacheRead += d.tokens.cacheRead;
        a.cacheWrite += d.tokens.cacheWrite;
        a.reasoning += d.tokens.reasoning;
        return a;
      }, zero());
    const overrides = this.opts.overrides?.() ?? {};
    const unpriced = [...new Set(d30.filter((d) => !priceFor(d.model, overrides)).map((d) => d.model))];
    const priced = d30.filter((d) => d.estimatedCostUsd !== null);
    const plan = (this.db.prepare("SELECT plan FROM rate_limits WHERE agent = ? AND plan IS NOT NULL ORDER BY observed_at DESC LIMIT 1").get(agent) as { plan: string } | undefined)?.plan;
    const settings = cfg.agents[agent];
    const limits = this.rateLimits(agent);
    return {
      agent,
      plan: plan
        ? { value: plan, source: "provider-reported", observedAt: null }
        : settings?.planLabel
          ? { value: settings.planLabel, source: "estimated", observedAt: null, note: "entered in settings" }
          : { value: null, source: "unavailable", observedAt: null },
      rateLimits: limits,
      rateLimitsNote:
        limits.length > 0
          ? "Reported by the agent CLI itself during your sessions. Values update only while the agent is in use."
          : agent === "claude-code"
            ? "No data yet. Claude Code reports subscription windows to its status line after the first response of a session on a Pro/Max plan; the workstation status line wrapper records them."
            : "No data yet. Codex records rate-limit windows in its session files once you have used it with a ChatGPT plan.",
      today: sum(d30.filter((d) => d.date === today)),
      last30Days: sum(d30),
      estimatedApiCost30dUsd: priced.length ? priced.reduce((a, d) => a + (d.estimatedCostUsd ?? 0), 0) : null,
      subscriptionCostMonthlyUsd: settings?.subscriptionMonthlyUsd ?? null,
      pricingAsOf: agent === "claude-code" ? PRICING_AS_OF : null,
      unpricedModels: unpriced,
    };
  }

  private prune() {
    const days = this.opts.cfg().usage.retentionDays;
    this.db.prepare("DELETE FROM usage_records WHERE day < ?").run(localDay(new Date(Date.now() - days * 86400_000).toISOString()));
    this.db.prepare("DELETE FROM rate_limit_history WHERE observed_at < ?").run(new Date(Date.now() - days * 86400_000).toISOString());
  }

  /** Threshold alerts on fresh provider-reported windows. */
  private checkAlerts() {
    if (!this.journal) return;
    const thresholds = [...this.opts.cfg().usage.alertThresholds].sort((a, b) => b - a);
    for (const agent of ["claude-code", "codex"] as const) {
      for (const w of this.rateLimits(agent)) {
        if (w.stale) continue;
        const hit = thresholds.find((t) => w.usedPercent >= t);
        if (hit === undefined) continue;
        const reached = w.usedPercent >= 100;
        this.journal.notify(
          reached ? "usage-limit-reached" : "usage-limit-approaching",
          reached ? "error" : "warning",
          `${agent === "claude-code" ? "Claude" : "Codex"} ${w.label}: ${Math.round(w.usedPercent)}% used`,
          w.resetsAt ? `Resets ${w.resetsAt}` : undefined,
          `limit:${agent}:${w.id}:${hit}:${w.resetsAt ?? ""}`,
          7 * 86400_000,
        );
      }
    }
  }
}
