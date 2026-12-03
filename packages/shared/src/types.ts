// Domain types shared by daemon, CLI and dashboard.

/** Provenance of a value; the UI must render each kind distinctly. */
export type DataSource =
  | "provider-reported" // confirmed by the provider (e.g. rate-limit window in a CLI payload)
  | "measured" // measured locally (token counts from transcripts, /proc metrics)
  | "estimated" // derived (API-equivalent cost)
  | "heuristic" // inferred (e.g. idle detection from tmux activity)
  | "unavailable";

export interface Sourced<T> {
  value: T | null;
  source: DataSource;
  observedAt: string | null; // ISO timestamp the value was observed
  stale?: boolean;
  note?: string;
}

export type ComponentState = "ok" | "degraded" | "failed" | "awaiting-configuration" | "awaiting-authentication" | "disabled" | "unknown";

export interface ComponentStatus {
  id: string;
  name: string;
  state: ComponentState;
  detail?: string;
  remedy?: string; // a concrete next step for the user
  checkedAt: string;
}

// ---------- Agents ----------
export type AgentId = "claude-code" | "codex" | (string & {});

export interface AgentInfo {
  id: AgentId;
  name: string;
  installed: boolean;
  version: string | null;
  binary: string | null;
  auth: "authenticated" | "unauthenticated" | "unknown";
  authDetail?: string;
  memoryIntegration: ComponentState;
  capabilities: AgentCapability[];
}

/** A model the agent can be started with, as offered by the dashboard. */
export interface AgentModel {
  id: string;
  label: string;
  description?: string;
  /** "alias" always resolves to the newest model of a family. */
  kind: "alias" | "model";
}

// ---------- GitHub ----------
export interface GitHubStatus {
  connected: boolean;
  login: string | null;
  scopes: string[];
  method: "device" | "token" | null;
  /** OAuth App client id used for the device flow; null until configured. */
  clientId: string | null;
  pending: { userCode: string; verificationUri: string; expiresAt: string } | null;
  error: string | null;
}

export interface GitHubRepo {
  fullName: string;
  private: boolean;
  description: string | null;
  cloneUrl: string;
  pushedAt: string | null;
  /** Project id when this repository is already registered. */
  projectId: string | null;
}

export type AgentCapability =
  | "install"
  | "version"
  | "auth-status"
  | "session-discovery"
  | "session-resume"
  | "lifecycle-hooks"
  | "usage-local-tokens"
  | "usage-rate-limits"
  | "memory-hooks";

// ---------- Sessions ----------
export type SessionState =
  | "running"
  | "waiting-for-input"
  | "idle"
  | "completed"
  | "failed"
  | "disconnected"
  | "unknown";

export interface SessionStateInfo {
  state: SessionState;
  /** "confirmed" = from an agent lifecycle event; "heuristic" = inferred. */
  confidence: "confirmed" | "heuristic";
  reason: string;
  since: string | null;
}

export interface AgentSession {
  id: string; // rootdeck session id
  name: string;
  agent: AgentId | "shell";
  projectId: string | null;
  cwd: string;
  branch: string | null;
  worktree: string | null;
  model: string | null;
  tmuxSession: string | null;
  agentSessionId: string | null; // the agent's own session id (for resume)
  origin: "dashboard" | "cli" | "discovered";
  state: SessionStateInfo;
  attachedClients: number;
  createdAt: string;
  lastActivityAt: string | null;
  endedAt: string | null;
  pid: number | null;
  resources: { cpuPercent: number | null; rssBytes: number | null } | null;
}

// ---------- Projects ----------
export interface Project {
  id: string; // stable UUID, never derived from the directory name
  name: string;
  path: string;
  remote: string | null;
  memoryBank: string;
  memoryOptOut: boolean;
  createdAt: string;
}

export interface ProjectGitStatus {
  branch: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  conflicted: number;
  recentCommits: { sha: string; subject: string; author: string; date: string }[];
  worktrees: { path: string; branch: string | null; head: string | null; locked: boolean }[];
}

// ---------- Usage ----------
export interface RateLimitWindow {
  id: string; // "five_hour" | "seven_day" | "primary" | ...
  label: string;
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
  source: DataSource;
  observedAt: string;
  stale: boolean;
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface UsageDay {
  date: string; // YYYY-MM-DD (server local time)
  agent: AgentId;
  model: string;
  tokens: TokenTotals;
  estimatedCostUsd: number | null;
  sessions: number;
}

export interface AgentUsageSummary {
  agent: AgentId;
  plan: Sourced<string>;
  rateLimits: RateLimitWindow[];
  rateLimitsNote: string;
  today: TokenTotals;
  last30Days: TokenTotals;
  estimatedApiCost30dUsd: number | null;
  subscriptionCostMonthlyUsd: number | null;
  pricingAsOf: string | null;
  unpricedModels: string[];
}

// ---------- System ----------
export interface SystemSnapshot {
  hostname: string;
  os: string;
  kernel: string;
  uptimeSeconds: number;
  cpu: { cores: number; usagePercent: number | null; load: [number, number, number] };
  memory: { totalBytes: number; availableBytes: number; usedBytes: number; swapTotalBytes: number; swapUsedBytes: number };
  disks: { mount: string; fs: string; totalBytes: number; usedBytes: number; availBytes: number }[];
  diskIo: { readBytesPerSec: number; writeBytesPerSec: number } | null;
  network: { rxBytesPerSec: number; txBytesPerSec: number } | null;
  collectedAt: string;
  platformSupported: boolean;
}

export interface MetricPoint {
  t: string;
  cpu: number | null;
  mem: number;
  swap: number;
  load1: number;
  rx: number | null;
  tx: number | null;
}

// ---------- Activity / audit ----------
export type ActivityKind =
  | "session"
  | "project"
  | "git"
  | "service"
  | "memory"
  | "backup"
  | "install"
  | "security"
  | "usage"
  | "system";

export interface ActivityEvent {
  id: number;
  at: string;
  kind: ActivityKind;
  severity: "info" | "warning" | "error";
  title: string;
  detail?: string;
  actor?: string; // who triggered it (user, cli, daemon, agent hook)
  ref?: string; // related entity id
}

export interface Notification {
  id: number;
  at: string;
  kind: string;
  severity: "info" | "warning" | "error";
  title: string;
  body?: string;
  read: boolean;
}

// ---------- Services ----------
export interface ManagedService {
  id: string;
  name: string;
  kind: "systemd" | "docker" | "daemon-internal";
  unit: string;
  state: ComponentState;
  activeState: string | null;
  detail?: string;
  memoryBytes: number | null;
  since: string | null;
  actions: ("start" | "stop" | "restart")[];
}

// ---------- Backups ----------
export interface BackupDestination {
  id: string;
  name: string;
  kind: "hetzner-storagebox" | "sftp" | "s3" | "local";
  repository: string; // restic repository string (no secrets)
  enabled: boolean;
  schedule: string; // systemd OnCalendar expression
  retention: { daily: number; weekly: number; monthly: number };
}

export interface BackupRun {
  id: number;
  destinationId: string;
  kind: "backup" | "check" | "restore-test" | "restore" | "forget";
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "succeeded" | "failed";
  snapshotId: string | null;
  bytesAdded: number | null;
  filesNew: number | null;
  error: string | null;
}

export interface BackupSnapshot {
  id: string;
  shortId: string;
  time: string;
  hostname: string;
  paths: string[];
  tags: string[];
}

// ---------- MCP ----------
export interface McpIntegration {
  id: string;
  name: string;
  description: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  version: string | null;
  requiresCredentials: string[];
  enabled: boolean;
  agents: Record<string, "configured" | "not-configured" | "unknown">;
  reviewed: boolean;
  homepage: string;
  license: string;
}

// ---------- API envelope ----------
export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

/** One MCP server as an agent sees it: catalog, added in Rootdeck or by hand, or a claude.ai connector. */
export type McpServerStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "configured" | "unknown";
export interface McpServerEntry {
  name: string;
  origin: "catalog" | "custom" | "connector";
  transport: "stdio" | "http" | "sse" | "unknown";
  /** Command line or URL. Environment and header values are never included. */
  target: string;
  envKeys: string[];
  headerKeys: string[];
  agents: Partial<Record<"claude-code" | "codex", { status: McpServerStatus; detail?: string }>>;
  /** Catalog entries are toggled in the catalog; connectors are managed on claude.ai. */
  removable: boolean;
}
