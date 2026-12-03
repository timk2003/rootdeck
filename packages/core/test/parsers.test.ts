import { describe, expect, it } from "vitest";
import { parseClaudeLine, parseClaudeStatusline, parseCodexLine, type CodexFileState } from "../src/usage/parsers.ts";
import { estimateCost, normalizeModel, priceFor } from "../src/usage/pricing.ts";
import { cpuPercent, parseDiskstats, parseMeminfo, parseMounts, parseNetDev, parseProcStat } from "../src/system/metrics.ts";
import { parsePorcelainV2, parseWorktrees, redactUrl } from "../src/git.ts";
import { parsePanes } from "../src/tmux.ts";
import { parseSystemctlShow, parseSystemctlTimestamp } from "../src/services.ts";
import { parseEnvFile, resticArgsFor, validateRepository } from "../src/backup.ts";
import { compareVersions } from "../src/workstation.ts";

describe("Claude transcript parsing", () => {
  const line = JSON.stringify({
    type: "assistant",
    sessionId: "s1",
    requestId: "req_1",
    timestamp: "2026-11-30T10:00:00.000Z",
    cwd: "/home/dev/workspace/app",
    message: {
      id: "msg_1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 10, output_tokens: 200, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation: { ephemeral_1h_input_tokens: 400 } },
    },
  });
  it("extracts usage with a stable dedupe key", () => {
    const r = parseClaudeLine(line)!;
    expect(r.key).toBe("cc:msg_1:req_1");
    expect(r).toMatchObject({ agent: "claude-code", model: "claude-opus-5-5", input: 10, output: 200, cacheWrite: 1000, cacheWrite1h: 400, cacheRead: 5000, sessionId: "s1" });
  });
  it("ignores non-assistant, synthetic and malformed lines", () => {
    expect(parseClaudeLine('{"type":"user","message":{"usage":{}}}')).toBeNull();
    expect(parseClaudeLine(line.replace("claude-opus-5-5", "<synthetic>"))).toBeNull();
    expect(parseClaudeLine('{"usage": broken')).toBeNull();
  });
  it("reads documented status line rate limits", () => {
    const obs = parseClaudeStatusline(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1738425600 }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } } }), "2026-01-01T00:00:00Z");
    expect(obs).toHaveLength(2);
    expect(obs[0]).toMatchObject({ windowId: "five_hour", usedPercent: 23.5, windowMinutes: 300, resetsAt: new Date(1738425600 * 1000).toISOString() });
    expect(parseClaudeStatusline("{}", "x")).toEqual([]);
  });
});

describe("Codex rollout parsing", () => {
  const ev = (total: object, rl?: object) => JSON.stringify({ timestamp: "2026-11-30T10:00:00Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: total }, rate_limits: rl } });
  it("records deltas of cumulative totals and subtracts cached input", () => {
    const st: CodexFileState = { sessionId: null, cwd: null, model: null, lastTotal: null };
    parseCodexLine(JSON.stringify({ type: "session_meta", payload: { id: "sess-1", cwd: "/w/app" } }), st, "a");
    parseCodexLine(JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.5-codex" } }), st, "b");
    const a = parseCodexLine(ev({ input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 20 }), st, "c");
    expect(a.record).toMatchObject({ sessionId: "sess-1", model: "gpt-5.5-codex", input: 400, cacheRead: 600, output: 50, reasoning: 20, cwd: "/w/app" });
    // repeated event with identical totals -> no double counting
    expect(parseCodexLine(ev({ input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 20 }), st, "d").record).toBeNull();
    const b = parseCodexLine(ev({ input_tokens: 1500, cached_input_tokens: 900, output_tokens: 80, reasoning_output_tokens: 20 }), st, "e");
    expect(b.record).toMatchObject({ input: 200, cacheRead: 300, output: 30 });
  });
  it("extracts provider-reported rate-limit windows", () => {
    const st: CodexFileState = { sessionId: null, cwd: null, model: null, lastTotal: null };
    const r = parseCodexLine(ev({ input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 }, { primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1764500000 }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1765000000 }, plan_type: "pro" }), st, "x");
    expect(r.limits.map((l) => [l.windowId, l.label, l.usedPercent, l.plan])).toEqual([
      ["primary", "5-hour window", 12.5, "pro"],
      ["secondary", "Weekly window", 40, "pro"],
    ]);
  });
});

describe("pricing", () => {
  it("normalizes model ids", () => {
    expect(normalizeModel("claude-sonnet-4-6-20260101")).toBe("claude-sonnet-4-6");
    expect(normalizeModel("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
  });
  it("prices cache writes by TTL and leaves unknown models unpriced", () => {
    const c = estimateCost("claude-opus-5-5", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 2_000_000, cacheWrite1h: 1_000_000, reasoning: 0 });
    // 4 + 20 + 0.2 + 1M*5 (5m) + 1M*8 (1h)
    expect(c).toBeCloseTo(4 + 20 + 0.2 + 5 + 8, 6);
    expect(priceFor("gpt-5.5-codex")).toBeNull();
    expect(estimateCost("gpt-5.5-codex", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 })).toBeNull();
  });
  it("applies Haiku 5.5 long-prompt tier", () => {
    const t = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    expect(estimateCost("claude-haiku-5-5", t, {}, 50_000)).toBeCloseTo(0.1);
    expect(estimateCost("claude-haiku-5-5", t, {}, 150_000)).toBeCloseTo(0.5);
  });
});

describe("/proc parsers", () => {
  it("computes CPU usage between samples", () => {
    const a = parseProcStat("cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3")!;
    const b = parseProcStat("cpu  150 0 150 900 0 0 0 0 0 0\n")!;
    expect(cpuPercent(a, b)).toBeCloseTo(50);
  });
  it("parses meminfo, net/dev, diskstats and mounts", () => {
    expect(parseMeminfo("MemTotal:       16384 kB\nMemAvailable:    8192 kB\nHugePages_Total:       0\n")).toMatchObject({ MemTotal: 16384 * 1024, MemAvailable: 8192 * 1024, HugePages_Total: 0 });
    const net = "Inter-|...\n face |...\n    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n  eth0: 5000 10 0 0 0 0 0 0 7000 20 0 0 0 0 0 0\nveth12: 9 9 0 0 0 0 0 0 9 9 0 0 0 0 0 0\n";
    expect(parseNetDev(net)).toEqual({ rx: 5000, tx: 7000 });
    const ds = "   8       0 sda 10 0 100 0 20 0 200 0 0 0 0 0 0 0 0 0 0\n   8       1 sda1 10 0 100 0 20 0 200 0 0 0 0 0 0 0 0 0 0\n 259 0 nvme0n1 1 0 4 0 1 0 8 0 0 0 0";
    expect(parseDiskstats(ds)).toEqual({ readBytes: (100 + 4) * 512, writeBytes: (200 + 8) * 512 });
    expect(parseMounts("/dev/sda1 / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n/dev/loop0 /snap/core squashfs ro 0 0\n/dev/sdb1 /mnt/backup xfs rw 0 0\n")).toEqual([
      { mount: "/", fs: "ext4" },
      { mount: "/mnt/backup", fs: "xfs" },
    ]);
  });
});

describe("git parsing", () => {
  it("parses porcelain v2 status", () => {
    const out = "# branch.oid abc\n# branch.head main\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b src/x.ts\n1 M. N... 100644 100644 100644 a b src/y.ts\n2 R. N... 100644 100644 100644 a b R100 n o\nu UU N... 1 2 3 4 a b c f\n? new.txt\n";
    expect(parsePorcelainV2(out)).toEqual({ branch: "main", head: "abc", ahead: 2, behind: 1, staged: 2, modified: 1, untracked: 1, conflicted: 1 });
  });
  it("parses worktrees and redacts credentials", () => {
    expect(parseWorktrees("worktree /w/app\nHEAD 111\nbranch refs/heads/main\n\nworktree /w/.worktrees/app/feat\nHEAD 222\nbranch refs/heads/feat/x\nlocked\n")).toEqual([
      { path: "/w/app", head: "111", branch: "main", locked: false },
      { path: "/w/.worktrees/app/feat", head: "222", branch: "feat/x", locked: true },
    ]);
    expect(redactUrl("https://user:ghp_secret@github.com/a/b.git")).toBe("https://github.com/a/b.git");
    expect(redactUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
  });
});

describe("tmux / systemd / backup helpers", () => {
  it("parses tmux pane lines", () => {
    const l = ["rd-abc", "$1", "1700000000", "1", "1700000100", "0", "0", "1", "4242", "claude", "/w/app", "0", "", "uuid-1"].join("\x1f");
    expect(parsePanes(l + "\n")[0]).toMatchObject({ session: "rd-abc", attached: 1, pid: 4242, command: "claude", dead: false, deadStatus: null, rdSessionId: "uuid-1" });
  });
  it("parses systemctl show", () => {
    expect(parseSystemctlShow("ActiveState=active\nSubState=running\nMemoryCurrent=123\n")).toEqual({ ActiveState: "active", SubState: "running", MemoryCurrent: "123" });
  });
  it("uses systemd's Unix timestamps and tolerates missing or invalid values", () => {
    expect(parseSystemctlTimestamp("@1796315871")).toBe("2026-12-03T16:37:51.000Z");
    for (const value of [undefined, "", "n/a", "Thu 2026-12-03 17:37:51 CET", "@9000000000000"]) {
      expect(parseSystemctlTimestamp(value)).toBeNull();
    }
  });
  it("validates repositories and builds sftp args without secrets on argv", () => {
    expect(validateRepository({ kind: "hetzner-storagebox", repository: "sftp:u123456@u123456.your-storagebox.de:/rootdeck" })).toBeNull();
    expect(validateRepository({ kind: "hetzner-storagebox", repository: "sftp:u1@example.com:/x" })).toMatch(/storagebox/);
    expect(validateRepository({ kind: "s3", repository: "s3:https://s3.example.com/bucket/prefix" })).toBeNull();
    expect(validateRepository({ kind: "local", repository: "relative/path" })).not.toBeNull();
    const a = resticArgsFor({ id: "hb", name: "x", kind: "hetzner-storagebox", repository: "sftp:u1@u1.your-storagebox.de:/r", enabled: true, schedule: "", retention: { daily: 1, weekly: 1, monthly: 1 } }, { RESTIC_PASSWORD: "pw", SSH_KEY_FILE: "/k" });
    expect(a.extra.join(" ")).toContain("-p 23");
    expect(a.extra.join(" ")).not.toContain("pw");
    expect(parseEnvFile('A=1\nB="two"\n# c\nbad line')).toEqual({ A: "1", B: "two" });
  });
  it("compares versions", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
});

it("reads tmux 3.4 escaped and native delimiters without treating incomplete lines as panes", () => {
  const fields = ["rd-test", "$1", "1700000000", "1", "1700000001", "0", "0", "1", "123", "bash", "/home/rootdeck/workspace", "0", "", "session-id"];
  for (const separator of ["\x1f", "\\037"]) {
    const panes = parsePanes(fields.join(separator) + "\nignored invalid row");
    expect(panes).toHaveLength(1);
    expect(panes[0]).toMatchObject({ session: "rd-test", created: 1700000000, path: "/home/rootdeck/workspace", rdSessionId: "session-id" });
  }
});
