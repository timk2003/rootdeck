import { describe, expect, it } from "vitest";
import { parseClaudeRateLimitEvents, parseCodexRateLimits } from "../src/usage/parsers.ts";

const at = "2026-12-04T00:00:00.000Z";

describe("limit probes", () => {
  it("reads Codex account/rateLimits/read results", () => {
    const result = {
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1796357691 }, secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1796889368 }, planType: "plus" },
      },
    };
    const obs = parseCodexRateLimits(result, at);
    expect(obs.map((o) => [o.windowId, o.label, o.usedPercent, o.plan])).toEqual([
      ["primary", "5-hour window", 0, "plus"],
      ["secondary", "Weekly window", 18, "plus"],
    ]);
    expect(obs[1]!.resetsAt).toBe(new Date(1796889368 * 1000).toISOString());
    expect(parseCodexRateLimits(null, at)).toEqual([]);
  });

  it("reads Claude Code rate_limit_event lines", () => {
    const out = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "seven_day", utilization: 0.81, resetsAt: 1796518800, unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1796356800 }, seven_day: { utilization: 0.81, resetsAt: 1796518800 } } } }),
      "not json",
    ].join("\n");
    const obs = parseClaudeRateLimitEvents(out, at);
    expect(obs.map((o) => [o.windowId, o.usedPercent, o.windowMinutes])).toEqual([
      ["five_hour", 5, 300],
      ["seven_day", 81, 10080],
    ]);
  });

  it("falls back to the single window when unified windows are missing", () => {
    const out = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.4, resetsAt: 1796356800 } });
    expect(parseClaudeRateLimitEvents(out, at).map((o) => [o.windowId, o.usedPercent])).toEqual([["five_hour", 40]]);
  });
});
