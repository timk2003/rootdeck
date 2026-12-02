import type { AgentInfo } from "@rootdeck/shared";
import { run, which } from "../exec.ts";
import { userBinDirs, type AgentAdapter, type LaunchOptions } from "./adapter.ts";

/**
 * OpenAI Codex CLI adapter.
 * - Install: npm package @openai/codex (official), installed for the workstation user.
 * - Auth status: `codex login status` (exit 0 when logged in). Headless login: `codex login --device-auth`.
 * - Resume: `codex resume <SESSION_ID>`; the id is discovered from the session rollout file
 *   (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl) or the SessionStart hook.
 * - Usage: rollout `token_count` events carry token usage and provider-reported rate-limit windows.
 */
export const codexAdapter: AgentAdapter = {
  id: "codex",
  name: "OpenAI Codex CLI",
  processNames: ["codex", "codex-x86_64-unknown-linux-musl", "codex-aarch64-unknown-linux-musl"],
  capabilities: ["install", "version", "auth-status", "session-resume", "lifecycle-hooks", "usage-local-tokens", "usage-rate-limits", "memory-hooks"],
  authInstructions: [
    "Open a terminal (SSH or the dashboard terminal) as the workstation user.",
    "Run: codex login --device-auth",
    "Open the printed URL on any device, enter the code and sign in with your ChatGPT plan.",
    "Verify with: codex login status",
  ],
  installInstructions: ["rootdeck agents install codex", "(runs: npm install -g @openai/codex for the workstation user)"],

  async detect(home: string): Promise<AgentInfo> {
    const bin = await which("codex", userBinDirs(home));
    const base: AgentInfo = {
      id: "codex",
      name: "OpenAI Codex CLI",
      installed: Boolean(bin),
      version: null,
      binary: bin,
      auth: "unknown",
      memoryIntegration: "unknown",
      capabilities: this.capabilities,
    };
    if (!bin) return { ...base, auth: "unauthenticated", authDetail: "not installed" };
    const v = await run(bin, ["--version"], { timeoutMs: 10_000 });
    base.version = v.code === 0 ? (v.stdout.trim().split(/\s+/).pop() ?? null) : null;
    const a = await run(bin, ["login", "status"], { timeoutMs: 15_000 });
    const text = (a.stdout + a.stderr).trim();
    if (a.code === 0) {
      base.auth = "authenticated";
      base.authDetail = text.split("\n")[0]?.slice(0, 120) || "logged in";
    } else {
      base.auth = /not logged in/i.test(text) ? "unauthenticated" : "unknown";
      base.authDetail = base.auth === "unauthenticated" ? "run `codex login --device-auth`" : text.slice(0, 200);
    }
    return base;
  },

  launch(opts: LaunchOptions) {
    const argv = opts.resumeAgentSessionId ? ["codex", "resume", opts.resumeAgentSessionId] : ["codex"];
    if (opts.model) argv.push("--model", opts.model);
    argv.push(...opts.extraArgs);
    return { argv, agentSessionId: opts.resumeAgentSessionId, env: {} };
  },
};
