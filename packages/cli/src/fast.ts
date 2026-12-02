/**
 * Fast paths invoked by the coding agents themselves. They must be quick,
 * never print to stdout unless required, never fail the agent, and never
 * forward prompt or tool content: only lifecycle metadata.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { call } from "./client.ts";

const stateDir = () => process.env.ROOTDECK_STATE_DIR ?? "/var/lib/rootdeck";

function readStdin(maxBytes = 2 * 1024 * 1024): string {
  try {
    const buf = readFileSync(0);
    return buf.subarray(0, maxBytes).toString("utf8");
  } catch {
    return "";
  }
}

/** `rootdeck hook <agent> <event>` — registered as an async command hook in Claude Code and Codex. */
export async function runHook(agent: string, eventArg: string | undefined): Promise<number> {
  try {
    if (agent !== "claude-code" && agent !== "codex") return 0;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(readStdin() || "{}");
    } catch {
      /* agents always send JSON; ignore otherwise */
    }
    const str = (v: unknown, max = 300) => (typeof v === "string" && v.length <= max ? v : null);
    const event = str(payload.hook_event_name, 40) ?? eventArg ?? "";
    if (!/^[A-Za-z]{1,40}$/.test(event)) return 0;
    const ev = {
      agent,
      event,
      agentSessionId: str(payload.session_id, 200),
      notificationType: str(payload.notification_type, 60),
      cwd: str(payload.cwd, 4096),
      rdSessionId: str(process.env.ROOTDECK_SESSION_ID, 100),
      tmuxPane: str(process.env.TMUX_PANE, 50),
    };
    try {
      await call("POST", "/internal/hook", ev, 1500);
    } catch {
      // Daemon down or restarting: spool the event, it is ingested on start.
      const dir = path.join(stateDir(), "spool");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(path.join(dir, `hooks-${process.pid}-${Date.now()}.jsonl`), JSON.stringify(ev) + "\n", { mode: 0o600 });
    }
  } catch {
    /* never break the agent */
  }
  return 0;
}

function pct(v: unknown) {
  return typeof v === "number" && Number.isFinite(v) ? `${Math.round(v)}%` : null;
}

/**
 * `rootdeck statusline` — configured as Claude Code's status line command.
 * Records only the documented `rate_limits` object (subscription usage windows)
 * for the AI usage page, then prints a status line (or the user's previous
 * status line command's output, which is preserved and chained).
 */
export function runStatusline(): number {
  const input = readStdin(512 * 1024);
  let j: Record<string, any> = {};
  try {
    j = JSON.parse(input || "{}");
  } catch {
    /* ignore */
  }
  try {
    if (j.rate_limits && typeof j.rate_limits === "object") {
      const dir = path.join(stateDir(), "statusline");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const sid = String(j.session_id ?? "unknown").replace(/[^\w-]/g, "").slice(0, 80) || "unknown";
      writeFileSync(path.join(dir, `claude-${sid}.json`), JSON.stringify({ rate_limits: j.rate_limits }), { mode: 0o600 });
      // keep the directory small
      if (Math.random() < 0.02) {
        for (const f of readdirSync(dir)) {
          const p = path.join(dir, f);
          if (Date.now() - statSync(p).mtimeMs > 8 * 86400_000) unlinkSync(p);
        }
      }
    }
  } catch {
    /* status line must still render */
  }
  const prevFile = path.join(stateDir(), "statusline-previous-command");
  if (existsSync(prevFile)) {
    const cmd = readFileSync(prevFile, "utf8").trim();
    if (cmd) {
      const r = spawnSync("bash", ["-c", cmd], { input, encoding: "utf8", timeout: 5000 });
      process.stdout.write(r.stdout ?? "");
      return 0;
    }
  }
  const parts = [j.model?.display_name, j.context_window?.used_percentage !== undefined ? `ctx ${pct(j.context_window.used_percentage)}` : null];
  const fh = pct(j.rate_limits?.five_hour?.used_percentage);
  const sd = pct(j.rate_limits?.seven_day?.used_percentage);
  if (fh) parts.push(`5h ${fh}`);
  if (sd) parts.push(`7d ${sd}`);
  process.stdout.write(parts.filter(Boolean).join(" · ") + "\n");
  return 0;
}
