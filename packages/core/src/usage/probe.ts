import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { run, which } from "../exec.ts";
import { userBinDirs } from "../agents/adapter.ts";
import { parseClaudeRateLimitEvents, parseCodexRateLimits, type RateLimitObservation } from "./parsers.ts";

/**
 * Active subscription-limit probes, for when no agent session has reported
 * its windows recently.
 *
 * - Codex: the app-server JSON-RPC request `account/rateLimits/read`. It reads
 *   the account state and uses no model quota.
 * - Claude Code: one minimal `claude -p` turn on Haiku with stream-json output,
 *   which carries `rate_limit_event` lines. This uses a very small amount of
 *   the subscription, so callers rate-limit it. Hooks are disabled and no
 *   session is persisted, so memory and usage stats are not affected.
 */

export async function probeCodexLimits(home: string, timeoutMs = 30_000): Promise<RateLimitObservation[]> {
  const bin = await which("codex", userBinDirs(home));
  if (!bin) throw new Error("Codex is not installed");
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["app-server"], { cwd: home, env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let settled = false;
    const finish = (err: Error | null, value: RateLimitObservation[] = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("Codex did not answer in time")), timeoutMs);
    child.on("error", (e) => finish(e));
    child.on("close", () => finish(new Error("Codex app-server exited without an answer")));
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== 2) continue;
        if (msg.error) finish(new Error(`Codex: ${msg.error.message ?? "rate limit request failed"}`));
        else finish(null, parseCodexRateLimits(msg.result, new Date().toISOString()));
      }
    });
    const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "rootdeck", version: "0" } } });
    send({ method: "initialized" });
    send({ id: 2, method: "account/rateLimits/read" });
  });
}

export async function probeClaudeLimits(home: string, scratchDir: string, timeoutMs = 90_000): Promise<RateLimitObservation[]> {
  const bin = await which("claude", userBinDirs(home));
  if (!bin) throw new Error("Claude Code is not installed");
  // An empty directory outside every project, so no project memory or instructions load.
  const cwd = path.join(scratchDir, "limit-probe");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const r = await run(
    bin,
    [
      "-p", "Reply with: ok",
      "--model", "haiku",
      "--output-format", "stream-json",
      "--verbose",
      "--max-turns", "1",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--settings", JSON.stringify({ disableAllHooks: true }),
    ],
    { cwd, timeoutMs, env: { ...process.env, HOME: home }, input: "" },
  );
  const obs = parseClaudeRateLimitEvents(r.stdout, new Date().toISOString());
  if (!obs.length) {
    const detail = (r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ").slice(0, 200);
    throw new Error(`Claude Code reported no limits${detail ? `: ${detail}` : ""}`);
  }
  return obs;
}
