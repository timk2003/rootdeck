import { randomUUID } from "node:crypto";
import type { AgentInfo, AgentModel } from "@rootdeck/shared";
import { run, which } from "../exec.ts";
import { BUILTIN_PRICES } from "../usage/pricing.ts";
import { userBinDirs, type AgentAdapter, type LaunchOptions } from "./adapter.ts";

/** Aliases documented by `claude --help` ("Use an alias for the latest model"). */
const CLAUDE_ALIASES: AgentModel[] = [
  { id: "fable", label: "Fable (latest)", kind: "alias" },
  { id: "opus", label: "Opus (latest)", kind: "alias" },
  { id: "sonnet", label: "Sonnet (latest)", kind: "alias" },
  { id: "haiku", label: "Haiku (latest)", kind: "alias" },
];

/** "claude-opus-5-5" -> "Opus 5.5" */
export function claudeModelLabel(id: string): string {
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)?)$/.exec(id);
  if (!m) return id;
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]!.replace("-", ".")}`;
}

/**
 * Claude Code has no command that lists models, so the choices are the
 * documented aliases plus the full model ids rootdeck knows prices for.
 */
export function claudeModels(): AgentModel[] {
  const full = Object.keys(BUILTIN_PRICES)
    .filter((id) => id.startsWith("claude-") && !id.includes("mythos"))
    .map((id): AgentModel => ({ id, label: claudeModelLabel(id), kind: "model" }));
  return [...CLAUDE_ALIASES, ...full];
}

/**
 * Claude Code adapter.
 * - Install: official native installer (curl -fsSL https://claude.ai/install.sh | bash), run by the installer.
 * - Auth status: `claude auth status` (documented: JSON, exit 0 when logged in, 1 when not).
 * - Session ids: `--session-id <uuid>` lets us pin the id, so resume works with `-r <id>`.
 * - Lifecycle: hooks in ~/.claude/settings.json post events to the daemon.
 * - Usage: local transcripts (~/.claude/projects/**.jsonl) and the documented status line
 *   `rate_limits` payload for subscription windows.
 */
export const claudeAdapter: AgentAdapter = {
  id: "claude-code",
  name: "Claude Code",
  processNames: ["claude"],
  capabilities: ["install", "version", "auth-status", "session-resume", "lifecycle-hooks", "usage-local-tokens", "usage-rate-limits", "memory-hooks"],
  authInstructions: [
    "Open a terminal (SSH or the dashboard terminal) as the workstation user.",
    "Run: claude auth login",
    "Open the printed URL on any device, sign in with your Claude subscription and paste the code back.",
    "Verify with: claude auth status --text",
  ],
  installInstructions: ["rootdeck agents install claude-code", "(runs the official installer: curl -fsSL https://claude.ai/install.sh | bash)"],

  async detect(home: string): Promise<AgentInfo> {
    const bin = await which("claude", userBinDirs(home));
    const base: AgentInfo = {
      id: "claude-code",
      name: "Claude Code",
      installed: Boolean(bin),
      version: null,
      binary: bin,
      auth: "unknown",
      memoryIntegration: "unknown",
      capabilities: this.capabilities,
    };
    if (!bin) return { ...base, auth: "unauthenticated", authDetail: "not installed" };
    const v = await run(bin, ["--version"], { timeoutMs: 10_000 });
    base.version = v.code === 0 ? (v.stdout.trim().split(/\s+/)[0] ?? null) : null;
    const a = await run(bin, ["auth", "status"], { timeoutMs: 15_000 });
    if (a.code === 0) {
      base.auth = "authenticated";
      try {
        const j = JSON.parse(a.stdout) as Record<string, unknown>;
        // Only non-secret descriptive fields are surfaced.
        const method = typeof j.authMethod === "string" ? j.authMethod : typeof j.loginMethod === "string" ? j.loginMethod : null;
        const plan = typeof j.subscriptionType === "string" ? j.subscriptionType : null;
        base.authDetail = [method, plan].filter(Boolean).join(" · ") || "logged in";
      } catch {
        base.authDetail = "logged in";
      }
    } else if (a.code === 1) {
      base.auth = "unauthenticated";
      base.authDetail = "run `claude auth login`";
    } else {
      base.authDetail = (a.stderr || a.stdout).trim().slice(0, 200) || "auth status unavailable";
    }
    return base;
  },

  launch(opts: LaunchOptions) {
    const argv = ["claude"];
    let agentSessionId: string | null = null;
    if (opts.resumeAgentSessionId) {
      argv.push("--resume", opts.resumeAgentSessionId);
      agentSessionId = opts.resumeAgentSessionId;
    } else {
      agentSessionId = randomUUID();
      argv.push("--session-id", agentSessionId, "--name", opts.name);
    }
    if (opts.model) argv.push("--model", opts.model);
    argv.push(...opts.extraArgs);
    return { argv, agentSessionId, env: {} };
  },

  async models() {
    return claudeModels();
  },
};
