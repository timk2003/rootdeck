/**
 * Pure parsers for agent usage data. Each returns normalized records; the
 * indexer handles file offsets, dedupe and persistence.
 */

export interface UsageRecord {
  key: string; // dedupe key
  agent: "claude-code" | "codex";
  sessionId: string | null;
  ts: string;
  model: string;
  input: number; // uncached input tokens
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  reasoning: number;
  cwd: string | null;
}

export interface RateLimitObservation {
  agent: "claude-code" | "codex";
  windowId: string;
  label: string;
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
  observedAt: string;
  plan: string | null;
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Claude Code transcript line (~/.claude/projects/<dir>/<session>.jsonl).
 * Assistant messages carry Anthropic API `usage`. A single API message can be
 * split over several lines (one per content block) with identical usage, so
 * records are keyed by message id + request id.
 */
export function parseClaudeLine(line: string): UsageRecord | null {
  if (!line.includes('"usage"')) return null;
  let j: Record<string, any>;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (j.type !== "assistant" || !j.message?.usage) return null;
  const m = j.message;
  const u = m.usage;
  const model = typeof m.model === "string" ? m.model : "unknown";
  if (model === "<synthetic>") return null;
  const id = m.id ?? j.uuid;
  if (!id) return null;
  const w1h = n(u.cache_creation?.ephemeral_1h_input_tokens);
  return {
    key: `cc:${id}:${j.requestId ?? ""}`,
    agent: "claude-code",
    sessionId: typeof j.sessionId === "string" ? j.sessionId : null,
    ts: typeof j.timestamp === "string" ? j.timestamp : new Date().toISOString(),
    model,
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cacheRead: n(u.cache_read_input_tokens),
    cacheWrite: n(u.cache_creation_input_tokens),
    cacheWrite1h: w1h,
    reasoning: 0,
    cwd: typeof j.cwd === "string" ? j.cwd : null,
  };
}

export interface CodexFileState {
  sessionId: string | null;
  cwd: string | null;
  model: string | null;
  lastTotal: { input: number; cached: number; output: number; reasoning: number } | null;
}

/**
 * Result of Codex's app-server request `account/rateLimits/read`. Window ids
 * match the rollout parser, so probes and session logs update the same rows.
 */
export function parseCodexRateLimits(result: unknown, observedAt: string): RateLimitObservation[] {
  const r = result as { rateLimitsByLimitId?: Record<string, any>; rateLimits?: any } | null;
  const snapshots = r?.rateLimitsByLimitId && typeof r.rateLimitsByLimitId === "object" ? Object.values(r.rateLimitsByLimitId) : r?.rateLimits ? [r.rateLimits] : [];
  const out: RateLimitObservation[] = [];
  for (const rl of snapshots) {
    if (!rl || typeof rl !== "object") continue;
    const limitId = typeof rl.limitId === "string" && rl.limitId !== "codex" ? `${rl.limitId}:` : "";
    for (const key of ["primary", "secondary"] as const) {
      const w = rl[key];
      if (!w || typeof w.usedPercent !== "number") continue;
      const minutes = typeof w.windowDurationMins === "number" ? w.windowDurationMins : null;
      out.push({
        agent: "codex",
        windowId: `${limitId}${key}`,
        label: (rl.limitName ? `${rl.limitName} · ` : "") + windowLabel(minutes, key),
        usedPercent: w.usedPercent,
        windowMinutes: minutes,
        resetsAt: typeof w.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : null,
        observedAt,
        plan: typeof rl.planType === "string" ? rl.planType : null,
      });
    }
  }
  return out;
}

/**
 * `rate_limit_event` lines from `claude -p --output-format stream-json`.
 * Utilization is a fraction (0.81 = 81 %); ids match the status line parser.
 */
export function parseClaudeRateLimitEvents(output: string, observedAt: string): RateLimitObservation[] {
  const defs: Record<string, [string, number]> = { five_hour: ["5-hour window", 300], seven_day: ["Weekly window", 10080] };
  const latest = new Map<string, RateLimitObservation>();
  for (const line of output.split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const info = j?.type === "rate_limit_event" ? j.rate_limit_info : null;
    const windows: Record<string, any> = info?.unifiedWindows && typeof info.unifiedWindows === "object" ? { ...info.unifiedWindows } : {};
    if (info && typeof info.rateLimitType === "string" && typeof info.utilization === "number" && !windows[info.rateLimitType]) {
      windows[info.rateLimitType] = { utilization: info.utilization, resetsAt: info.resetsAt };
    }
    for (const [id, w] of Object.entries(windows)) {
      const def = defs[id];
      if (!def || typeof w?.utilization !== "number") continue;
      latest.set(id, {
        agent: "claude-code",
        windowId: id,
        label: def[0],
        usedPercent: Math.round(w.utilization * 1000) / 10,
        windowMinutes: def[1],
        resetsAt: typeof w.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : null,
        observedAt,
        plan: null,
      });
    }
  }
  return [...latest.values()];
}

function windowLabel(minutes: number | null, fallback: string) {
  if (minutes === 300) return "5-hour window";
  if (minutes === 10080) return "Weekly window";
  if (minutes && minutes % 1440 === 0) return `${minutes / 1440}-day window`;
  if (minutes && minutes % 60 === 0) return `${minutes / 60}-hour window`;
  return fallback;
}

/**
 * Codex rollout line (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl).
 * `token_count` events carry cumulative `total_token_usage`; we record the
 * delta against the previous total in the same file, which is robust against
 * repeated events. OpenAI semantics: cached_input_tokens is a subset of input_tokens.
 */
export function parseCodexLine(line: string, state: CodexFileState, lineKey: string): { record: UsageRecord | null; limits: RateLimitObservation[] } {
  const none = { record: null, limits: [] as RateLimitObservation[] };
  let j: Record<string, any>;
  try {
    j = JSON.parse(line);
  } catch {
    return none;
  }
  const p = j.payload ?? {};
  const ts = typeof j.timestamp === "string" ? j.timestamp : new Date().toISOString();
  if (j.type === "session_meta") {
    state.sessionId = p.id ?? p.session_id ?? state.sessionId;
    state.cwd = p.cwd ?? state.cwd;
    return none;
  }
  if (j.type === "turn_context") {
    if (typeof p.model === "string") state.model = p.model;
    if (typeof p.cwd === "string") state.cwd = p.cwd;
    return none;
  }
  if (j.type !== "event_msg" || p.type !== "token_count") return none;

  const limits: RateLimitObservation[] = [];
  const rl = p.rate_limits;
  if (rl) {
    for (const key of ["primary", "secondary"] as const) {
      const w = rl[key];
      if (!w || typeof w.used_percent !== "number") continue;
      const minutes = typeof w.window_minutes === "number" ? w.window_minutes : null;
      const limitId = typeof rl.limit_id === "string" && rl.limit_id !== "codex" ? `${rl.limit_id}:` : "";
      limits.push({
        agent: "codex",
        windowId: `${limitId}${key}`,
        label: (rl.limit_name ? `${rl.limit_name} · ` : "") + windowLabel(minutes, key),
        usedPercent: w.used_percent,
        windowMinutes: minutes,
        resetsAt: typeof w.resets_at === "number" ? new Date(w.resets_at * 1000).toISOString() : null,
        observedAt: ts,
        plan: typeof rl.plan_type === "string" ? rl.plan_type : null,
      });
    }
  }

  const total = p.info?.total_token_usage;
  if (!total) return { record: null, limits };
  const cur = { input: n(total.input_tokens), cached: n(total.cached_input_tokens), output: n(total.output_tokens), reasoning: n(total.reasoning_output_tokens) };
  const prev = state.lastTotal ?? { input: 0, cached: 0, output: 0, reasoning: 0 };
  state.lastTotal = cur;
  const d = { input: cur.input - prev.input, cached: cur.cached - prev.cached, output: cur.output - prev.output, reasoning: cur.reasoning - prev.reasoning };
  if (d.input <= 0 && d.output <= 0) return { record: null, limits };
  return {
    record: {
      key: `cx:${lineKey}`,
      agent: "codex",
      sessionId: state.sessionId,
      ts,
      model: state.model ?? "unknown",
      input: Math.max(0, d.input - Math.max(0, d.cached)),
      output: Math.max(0, d.output),
      cacheRead: Math.max(0, d.cached),
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: Math.max(0, d.reasoning),
      cwd: state.cwd,
    },
    limits,
  };
}

/** Claude Code status line payload (documented `rate_limits` object), captured by our wrapper. */
export function parseClaudeStatusline(json: string, observedAt: string): RateLimitObservation[] {
  let j: Record<string, any>;
  try {
    j = JSON.parse(json);
  } catch {
    return [];
  }
  const rl = j.rate_limits;
  if (!rl || typeof rl !== "object") return [];
  const out: RateLimitObservation[] = [];
  const defs: [string, string, number | null][] = [
    ["five_hour", "5-hour window", 300],
    ["seven_day", "Weekly window", 10080],
    ["spend_limit", "Spend limit", null],
  ];
  for (const [id, label, minutes] of defs) {
    const w = rl[id];
    if (!w || typeof w.used_percentage !== "number") continue;
    out.push({
      agent: "claude-code",
      windowId: id,
      label,
      usedPercent: w.used_percentage,
      windowMinutes: minutes,
      resetsAt: typeof w.resets_at === "number" ? new Date(w.resets_at * 1000).toISOString() : null,
      observedAt,
      plan: null,
    });
  }
  return out;
}
