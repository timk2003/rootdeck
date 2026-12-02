import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startDaemon, type RunningDaemon } from "../../daemon/src/server.ts";
import { setupAgents, stripOurHooks, withOurHooks } from "../src/agent-setup.ts";

const MAIN = path.resolve(import.meta.dirname, "../src/main.ts");
let d: RunningDaemon;
let dir: string;
let env: NodeJS.ProcessEnv;

/** Async on purpose: the daemon runs in this process, a sync spawn would block it. */
function cli(args: string[], input?: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env: { ...env, ...extraEnv, NO_COLOR: "1" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

beforeAll(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "rd-cli-")));
  mkdirSync(path.join(dir, "workspace"));
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ home: dir, workspaceRoots: [path.join(dir, "workspace")] }));
  env = {
    ...process.env,
    HOME: dir,
    ROOTDECK_CONFIG: path.join(dir, "config.json"),
    ROOTDECK_STATE_DIR: path.join(dir, "state"),
    ROOTDECK_SOCKET: path.join(dir, "rd.sock"),
    ROOTDECK_APP_DIR: path.join(dir, "app"),
    ROOTDECK_BIN: "/usr/local/bin/rootdeck",
  };
  Object.assign(process.env, env);
  d = await startDaemon({ port: 0, quiet: true, dashboardDir: path.join(dir, "none") });
});

afterAll(async () => {
  await d?.stop();
});

describe("CLI over the local socket", () => {
  it("prints JSON and uses exit codes", async () => {
    const r = await cli(["--json", "projects", "list"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
    expect((await cli(["projects", "add", "/etc"])).code).toBe(2); // validation error → usage exit code
    expect((await cli(["no-such-command"])).code).toBe(2);
  });

  it("creates projects and lists them", async () => {
    const r = await cli(["projects", "create", "demo"]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(path.join(dir, "workspace", "demo", ".git"))).toBe(true);
    const list = JSON.parse((await cli(["--json", "projects"])).stdout);
    expect(list.map((p: { name: string }) => p.name)).toEqual(["demo"]);
  });

  it("refuses destructive actions without confirmation in non-interactive shells", async () => {
    const r = await cli(["uninstall"]);
    expect(r.code).toBe(5);
    expect(r.stderr).toMatch(/--yes/);
  });

  it("reports an unreachable daemon with exit code 3", async () => {
    const r = await cli(["status"], undefined, { ROOTDECK_SOCKET: path.join(dir, "missing.sock") });
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/not reachable/);
  });
});

describe("agent fast paths", () => {
  it("forwards only lifecycle metadata from hooks", async () => {
    const payload = JSON.stringify({ session_id: "abc-123", cwd: dir, hook_event_name: "UserPromptSubmit", prompt: "SECRET PROMPT TEXT" });
    expect((await cli(["hook", "claude-code", "UserPromptSubmit"], payload)).code).toBe(0);
    const row = d.ws.db.prepare("SELECT * FROM agent_events ORDER BY id DESC LIMIT 1").get() as Record<string, unknown>;
    expect(row.event).toBe("UserPromptSubmit");
    expect(JSON.stringify(row)).not.toContain("SECRET");
  });

  it("spools hook events while the daemon is unreachable and never fails the agent", async () => {
    const r = await cli(["hook", "codex", "Stop"], "{not json", { ROOTDECK_SOCKET: path.join(dir, "missing.sock") });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    const spool = readdirSync(path.join(dir, "state", "spool"));
    expect(spool.some((f) => f.endsWith(".jsonl"))).toBe(true);
  });

  it("records documented rate limits from the status line and renders a line", async () => {
    const input = JSON.stringify({ session_id: "s1", model: { display_name: "Opus" }, context_window: { used_percentage: 12 }, rate_limits: { five_hour: { used_percentage: 41, resets_at: 1900000000 } }, transcript_path: "/x" });
    const r = await cli(["statusline"], input);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("Opus · ctx 12% · 5h 41%");
    const saved = JSON.parse(readFileSync(path.join(dir, "state", "statusline", "claude-s1.json"), "utf8"));
    expect(saved).toEqual({ rate_limits: { five_hour: { used_percentage: 41, resets_at: 1900000000 } } });
  });
});

describe("agent hook configuration", () => {
  it("adds and removes only its own hooks", async () => {
    const user = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-policy.sh" }] }] };
    const withOurs = withOurHooks(user, "claude-code", "/usr/local/bin/rootdeck");
    expect(withOurs.PreToolUse).toEqual(user.PreToolUse);
    expect(withOurs.Stop?.[0]?.hooks[0]).toMatchObject({ command: "/usr/local/bin/rootdeck hook claude-code Stop", async: true });
    // idempotent
    expect(withOurHooks(withOurs, "claude-code", "/usr/local/bin/rootdeck")).toEqual(withOurs);
    expect(stripOurHooks(withOurs)).toEqual(user);
  });

  it("chains an existing status line and restores it on removal", async () => {
    const home = path.join(dir, "h2");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", statusLine: { type: "command", command: "~/my-status.sh" } }));
    const stateDir = path.join(dir, "st2");
    setupAgents({ home, stateDir });
    const s = JSON.parse(readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    expect(s.model).toBe("opus");
    expect(s.statusLine.command).toBe("/usr/local/bin/rootdeck statusline");
    expect(readFileSync(path.join(stateDir, "statusline-previous-command"), "utf8").trim()).toBe("~/my-status.sh");
    expect(JSON.parse(readFileSync(path.join(home, ".codex", "hooks.json"), "utf8")).hooks.PermissionRequest).toHaveLength(1);
    setupAgents({ home, stateDir, remove: true });
    const after = JSON.parse(readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    expect(after).toEqual({ model: "opus", statusLine: { type: "command", command: "~/my-status.sh" } });
  });
});
