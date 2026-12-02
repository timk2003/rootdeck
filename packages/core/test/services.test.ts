import { mkdtemp, readFile, realpath, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { Journal } from "../src/activity.ts";
import { AuthService, LoginRateLimitError } from "../src/auth.ts";
import { openDb } from "../src/db.ts";
import { buildCodingAgentConfig, bankIdFor } from "../src/memory/integration.ts";
import { extractManagedBlock, looksSecret, replaceManagedBlock } from "../src/memory/service.ts";
import { resolveInside } from "../src/paths.ts";
import { ProjectRegistry } from "../src/projects.ts";
import { deriveState } from "../src/sessions.ts";
import type { TmuxPane } from "../src/tmux.ts";
import { UsageIndexer } from "../src/usage/indexer.ts";
import { ConfigSchema } from "@rootdeck/shared";

describe("auth", () => {
  it("hashes, verifies, rate-limits and expires elevation", async () => {
    const db = openDb(":memory:");
    const auth = new AuthService(db, { sessionTtlHours: 1, elevationMinutes: 1, maxAttempts: 3, windowMinutes: 5 });
    await expect(auth.setPassword("short")).rejects.toThrow();
    await auth.setPassword("correct horse battery staple");
    expect(await auth.verify("wrong", "1.1.1.1")).toBe(false);
    expect(await auth.verify("correct horse battery staple", "1.1.1.1")).toBe(true);
    for (let i = 0; i < 3; i++) await auth.verify("nope", "2.2.2.2");
    await expect(auth.verify("correct horse battery staple", "2.2.2.2")).rejects.toBeInstanceOf(LoginRateLimitError);

    const { token, session } = auth.createSession({ remote: "x" });
    expect(auth.lookup(token)?.idHash).toBe(session.idHash);
    expect(auth.isElevated(session)).toBe(true);
    expect(auth.lookup("not-a-token")).toBeNull();
    const t = auth.issueTicket(session, "terminal");
    expect(auth.redeemTicket(t, session, "terminal")).toBe(true);
    expect(auth.redeemTicket(t, session, "terminal")).toBe(false); // one-time
    await auth.setPassword("another long password!");
    expect(auth.lookup(token)).toBeNull(); // password change revokes sessions
  });
});

describe("path guard", () => {
  it("rejects traversal outside roots", () => {
    expect(resolveInside(["/home/dev/workspace"], "/home/dev/workspace/app")).toBe("/home/dev/workspace/app");
    expect(resolveInside(["/home/dev/workspace"], "/home/dev/workspace/../.ssh")).toBeNull();
    expect(resolveInside(["/home/dev/workspace"], "/home/dev/workspace-evil")).toBeNull();
  });
});

describe("session state derivation", () => {
  const pane = (o: Partial<TmuxPane> = {}): TmuxPane => ({ session: "rd-1", sessionId: "$1", created: 0, attached: 0, activity: 1000, windowIndex: 0, paneIndex: 0, active: true, pid: 1, command: "claude", path: "/", dead: false, deadStatus: null, rdSessionId: null, ...o });
  const row = (o: object = {}) => ({ last_event: null, last_event_at: null, ended_at: null, end_reason: null, agent: "claude-code", ...o });
  it("prefers confirmed lifecycle events", () => {
    expect(deriveState(row({ last_event: "Notification:permission_prompt", last_event_at: "t" }), pane(), 1001)).toMatchObject({ state: "waiting-for-input", confidence: "confirmed" });
    expect(deriveState(row({ last_event: "Stop", last_event_at: "t" }), pane(), 1001)).toMatchObject({ state: "idle", confidence: "confirmed" });
    expect(deriveState(row({ last_event: "PermissionRequest", last_event_at: "t", agent: "codex" }), pane(), 1001)).toMatchObject({ state: "waiting-for-input", confidence: "confirmed" });
    expect(deriveState(row({ last_event: "UserPromptSubmit", last_event_at: "t" }), pane(), 1001)).toMatchObject({ state: "running", confidence: "confirmed" });
  });
  it("labels tmux-only inference as heuristic", () => {
    expect(deriveState(row(), pane({ activity: 995 }), 1000)).toMatchObject({ state: "running", confidence: "heuristic" });
    expect(deriveState(row(), pane({ activity: 100 }), 1000)).toMatchObject({ state: "idle", confidence: "heuristic" });
  });
  it("handles exits and vanished sessions", () => {
    expect(deriveState(row(), pane({ dead: true, deadStatus: 0 }), 1)).toMatchObject({ state: "completed" });
    expect(deriveState(row(), pane({ dead: true, deadStatus: 2 }), 1)).toMatchObject({ state: "failed" });
    expect(deriveState(row(), null, 1)).toMatchObject({ state: "disconnected" });
    expect(deriveState(row({ ended_at: "t", end_reason: "stopped" }), null, 1)).toMatchObject({ state: "completed" });
  });
});

describe("Hindsight coding-agent config", () => {
  const proj = (id: string, name: string, p: string, optOut = false) => ({ id, name, path: p, remote: null, memoryBank: bankIdFor("rootdeck", { id, name }), memoryOptOut: optOut, createdAt: "" });
  it("maps projects to stable banks and preserves user keys", () => {
    const a = proj("11111111-aaaa-4000-8000-000000000000", "app", "/w/app");
    const b = proj("22222222-bbbb-4000-8000-000000000000", "app", "/w/other/app", true);
    expect(a.memoryBank).not.toBe(b.memoryBank); // same directory name, different banks
    const existing = { apiToken: "keep", mapPathToBank: { "/custom": "mine" }, banks: { mine: { gitIngest: "full" } } };
    const cfg = buildCodingAgentConfig(existing, { apiUrl: "http://127.0.0.1:8888", projects: [a, b], excludePaths: [], enabled: true });
    expect(cfg.apiToken).toBe("keep");
    expect(cfg.optInOnly).toBe(true);
    expect(cfg.mapPathToBank).toEqual({ "/custom": "mine", "/w/app": a.memoryBank, "/w/other/app": b.memoryBank });
    expect(cfg.banks?.[b.memoryBank]).toEqual({ disabled: true });
    // removing a project removes only our entry
    const next = buildCodingAgentConfig(cfg, { apiUrl: "http://127.0.0.1:8888", projects: [a], excludePaths: [], enabled: true });
    expect(next.mapPathToBank).toEqual({ "/custom": "mine", "/w/app": a.memoryBank });
    expect(next.banks).toEqual({ mine: { gitIngest: "full" } });
    // excluded paths are never mapped
    expect(buildCodingAgentConfig(null, { apiUrl: "x", projects: [a], excludePaths: ["/w"], enabled: true }).mapPathToBank).toEqual({});
  });
  it("manages the global preferences block idempotently", () => {
    const base = "# My notes\n";
    const once = replaceManagedBlock(base, "Use pnpm.");
    expect(replaceManagedBlock(once, "Use pnpm.")).toBe(once);
    expect(extractManagedBlock(once)).toBe("Use pnpm.");
    expect(replaceManagedBlock(once, "")).toBe("# My notes\n");
    expect(looksSecret("token ghp_" + "a".repeat(36))).toBe(true);
    expect(looksSecret("just docs")).toBe(false);
  });
});

describe("project registry (real git)", () => {
  it("registers repos with a stable id that survives moves", async () => {
    // realpath: on macOS the temp dir is a symlink (/var -> /private/var)
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "rd-ws-")));
    const repo = path.join(root, "app");
    await mkdir(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const db = openDb(":memory:");
    const reg = new ProjectRegistry(db, () => [root]);
    const { added } = await reg.discover();
    expect(added).toHaveLength(1);
    const p = added[0]!;
    await expect(reg.register("/etc")).rejects.toThrow(/workspace root/);
    // move the repository: identity is recovered from the marker in .git
    const moved = path.join(root, "renamed");
    execFileSync("mv", [repo, moved]);
    const again = await reg.register(moved);
    expect(again.id).toBe(p.id);
    expect(again.path).toBe(moved);
  });
});

describe("usage indexer (fixture files)", () => {
  it("indexes incrementally without double counting", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "rd-home-"));
    const dir = path.join(home, ".claude", "projects", "-w-app");
    await mkdir(dir, { recursive: true });
    const now = new Date().toISOString();
    const mk = (id: string) =>
      JSON.stringify({ type: "assistant", sessionId: "s", requestId: "r" + id, timestamp: now, message: { id, model: "claude-sonnet-5-5", usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + "\n";
    const file = path.join(dir, "s.jsonl");
    await writeFile(file, mk("m1") + mk("m1") + mk("m2"));
    const db = openDb(":memory:");
    const cfg = ConfigSchema.parse({});
    const idx = new UsageIndexer(db, { home, statuslineDir: path.join(home, "sl"), cfg: () => cfg }, new Journal(db));
    await idx.scan();
    expect(idx.summary("claude-code").today.input).toBe(200);
    await writeFile(file, (await readFile(file, "utf8")) + mk("m3") + '{"partial":');
    await idx.scan();
    const s = idx.summary("claude-code");
    expect(s.today.input).toBe(300);
    expect(s.estimatedApiCost30dUsd).toBeCloseTo((300 * 2 + 30 * 10) / 1e6, 9);
    expect(s.rateLimits).toEqual([]);
    expect(s.rateLimitsNote).toMatch(/No data yet/);
  });
});
