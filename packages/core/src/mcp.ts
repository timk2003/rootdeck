import type { McpIntegration } from "@rootdeck/shared";
import { run, which } from "./exec.ts";
import { userBinDirs } from "./agents/index.ts";
import type { DB } from "./db.ts";
import { kvGet, kvSet } from "./db.ts";

/**
 * Curated, version-pinned MCP integrations. Nothing is fetched from a remote
 * registry and nothing outside this list is ever executed automatically.
 * Upgrading a pin is a reviewed code change.
 */
interface CatalogEntry extends Omit<McpIntegration, "enabled" | "agents"> {
  /** Integrations managed by another installer (e.g. Hindsight's own installer). */
  managedExternally?: string;
}

export const MCP_CATALOG: CatalogEntry[] = [
  {
    id: "hindsight",
    name: "Hindsight memory",
    description: "Project memory tools (pages, search). Registered by the official Hindsight coding-agent installer together with its lifecycle hooks.",
    transport: "stdio",
    version: "0.9.1",
    requiresCredentials: [],
    reviewed: true,
    homepage: "https://github.com/vectorize-io/hindsight",
    license: "MIT",
    managedExternally: "rootdeck memory install-hooks",
  },
  {
    id: "context7",
    name: "Context7",
    description: "Up-to-date library documentation for the agent. Works without a key at lower rate limits; CONTEXT7_API_KEY raises them.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp@4.9.2"],
    version: "4.9.2",
    requiresCredentials: [],
    reviewed: true,
    homepage: "https://github.com/upstash/context7",
    license: "MIT",
  },
  {
    id: "playwright",
    name: "Playwright",
    description: "Browser automation for testing web previews (headless Chromium; run `npx playwright install --with-deps chromium` once).",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.86", "--headless"],
    version: "0.0.86",
    requiresCredentials: [],
    reviewed: true,
    homepage: "https://github.com/microsoft/playwright-mcp",
    license: "Apache-2.0",
  },
  {
    id: "git",
    name: "Git",
    description: "Git repository inspection and operations (reference MCP server).",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git==2026.11.27"],
    version: "2026.11.27",
    requiresCredentials: [],
    reviewed: true,
    homepage: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
    license: "MIT",
  },
  {
    id: "serena",
    name: "Serena",
    description: "Semantic code navigation and editing. Not installed automatically: its licensing terms need your review. Follow the upstream setup guide, then it appears here as configured.",
    transport: "stdio",
    version: "v2.1.0",
    requiresCredentials: [],
    reviewed: false,
    homepage: "https://github.com/oraios/serena",
    license: "see upstream (custom licensing overview)",
  },
];

type AgentCli = "claude-code" | "codex";

export class McpManager {
  private db: DB;
  private home: string;
  constructor(
    db: DB,
    home: string,
  ) {
    this.db = db;
    this.home = home;
  }

  private async bin(agent: AgentCli) {
    return which(agent === "claude-code" ? "claude" : "codex", userBinDirs(this.home));
  }

  private async status(agent: AgentCli, name: string): Promise<"configured" | "not-configured" | "unknown"> {
    const b = await this.bin(agent);
    if (!b) return "unknown";
    const args = agent === "claude-code" ? ["mcp", "get", name] : ["mcp", "get", name];
    const r = await run(b, args, { timeoutMs: 15_000, cwd: this.home });
    if (r.code === 0) return "configured";
    return /not found|no mcp server|does not exist|No MCP/i.test(r.stderr + r.stdout) ? "not-configured" : "unknown";
  }

  async list(): Promise<McpIntegration[]> {
    const enabled = kvGet<string[]>(this.db, "mcp.enabled") ?? [];
    const out: McpIntegration[] = [];
    for (const e of MCP_CATALOG) {
      const agents: McpIntegration["agents"] = {};
      for (const a of ["claude-code", "codex"] as const) agents[a] = await this.status(a, e.id);
      const { managedExternally: _m, ...rest } = e;
      out.push({ ...rest, enabled: enabled.includes(e.id) || Object.values(agents).includes("configured"), agents });
    }
    return out;
  }

  /** Register a catalog integration with every installed agent (user scope). */
  async enable(id: string): Promise<Record<string, string>> {
    const e = MCP_CATALOG.find((x) => x.id === id);
    if (!e) throw new Error("unknown integration");
    if (!e.reviewed) throw new Error(`${e.name} requires manual review and setup: ${e.homepage}`);
    if (e.managedExternally) throw new Error(`${e.name} is managed by: ${e.managedExternally}`);
    if (!e.command) throw new Error("integration has no launch command");
    const results: Record<string, string> = {};
    for (const agent of ["claude-code", "codex"] as const) {
      const b = await this.bin(agent);
      if (!b) {
        results[agent] = "skipped (not installed)";
        continue;
      }
      if ((await this.status(agent, e.id)) === "configured") {
        results[agent] = "already configured";
        continue;
      }
      const args = agent === "claude-code" ? ["mcp", "add", "--scope", "user", e.id, "--", e.command, ...(e.args ?? [])] : ["mcp", "add", e.id, "--", e.command, ...(e.args ?? [])];
      const r = await run(b, args, { timeoutMs: 30_000, cwd: this.home });
      results[agent] = r.code === 0 ? "configured" : `failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
    }
    const enabled = new Set(kvGet<string[]>(this.db, "mcp.enabled") ?? []);
    enabled.add(id);
    kvSet(this.db, "mcp.enabled", [...enabled]);
    return results;
  }

  async disable(id: string): Promise<Record<string, string>> {
    const e = MCP_CATALOG.find((x) => x.id === id);
    if (!e) throw new Error("unknown integration");
    if (e.managedExternally) throw new Error(`${e.name} is managed by: ${e.managedExternally}`);
    const results: Record<string, string> = {};
    for (const agent of ["claude-code", "codex"] as const) {
      const b = await this.bin(agent);
      if (!b) continue;
      const args = agent === "claude-code" ? ["mcp", "remove", "--scope", "user", e.id] : ["mcp", "remove", e.id];
      const r = await run(b, args, { timeoutMs: 30_000, cwd: this.home });
      results[agent] = r.code === 0 ? "removed" : `not removed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
    }
    kvSet(this.db, "mcp.enabled", (kvGet<string[]>(this.db, "mcp.enabled") ?? []).filter((x) => x !== id));
    return results;
  }
}
