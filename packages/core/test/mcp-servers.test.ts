import { describe, expect, it } from "vitest";
import { codexHeaderTable, parseClaudeMcpList, parseCodexMcpList } from "../src/mcp.ts";

describe("MCP server listings", () => {
  it("parses claude mcp list including connectors and statuses", () => {
    const out = [
      "Checking MCP server health…",
      "",
      "claude.ai FellAkte Admin: https://admin.example.de/api/mcp - ✔ Connected",
      "claude.ai Sentry: https://mcp.sentry.dev/mcp - ! Needs authentication",
      "context7: npx -y @upstash/context7-mcp@4.9.2 - ✔ Connected",
      "broken: node /x - y.js - ✗ Failed to connect",
    ].join("\n");
    expect(parseClaudeMcpList(out).map((s) => [s.name, s.target, s.status])).toEqual([
      ["claude.ai FellAkte Admin", "https://admin.example.de/api/mcp", "connected"],
      ["claude.ai Sentry", "https://mcp.sentry.dev/mcp", "needs-auth"],
      ["context7", "npx -y @upstash/context7-mcp@4.9.2", "connected"],
      ["broken", "node /x - y.js", "failed"],
    ]);
  });

  it("parses codex mcp list --json without values", () => {
    const out = JSON.stringify([
      { name: "hindsight", enabled: true, transport: { type: "stdio", command: "node", args: ["/srv/mcp.js"], env: { SECRET: "x" }, env_vars: [] } },
      { name: "oauth", enabled: true, auth_status: "not_logged_in", transport: { type: "streamable_http", url: "https://o.com/mcp" } },
      { name: "remote", enabled: false, transport: { type: "streamable_http", url: "https://e.com/mcp", http_headers: { "X-Api-Key": "abc" }, bearer_token_env_var: null } },
    ]);
    const s = parseCodexMcpList(out);
    expect(s.map((x) => [x.name, x.transport, x.target, x.envKeys, x.headerKeys, x.status])).toEqual([
      ["hindsight", "stdio", "node /srv/mcp.js", ["SECRET"], [], "configured"],
      ["oauth", "http", "https://o.com/mcp", [], [], "needs-auth"],
      ["remote", "http", "https://e.com/mcp", [], ["X-Api-Key"], "disabled"],
    ]);
    expect(JSON.stringify(s)).not.toContain("abc");
    expect(parseCodexMcpList("not json")).toEqual([]);
  });

  it("writes Codex header tables with escaped values", () => {
    expect(codexHeaderTable("api", { Authorization: 'Bearer a"b' })).toBe('[mcp_servers.api.http_headers]\n"Authorization" = "Bearer a\\"b"\n');
    expect(() => codexHeaderTable("a.b", {})).toThrow();
  });
});
