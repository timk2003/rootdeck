import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { McpIntegration, McpServerEntry, McpServerStatus } from "@rootdeck/shared";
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

export type AgentCli = "claude-code" | "codex";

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

  async list(): Promise<McpIntegration[]> {
    const enabled = kvGet<string[]>(this.db, "mcp.enabled") ?? [];
    const servers = await this.servers().catch(() => null);
    const out: McpIntegration[] = [];
    for (const e of MCP_CATALOG) {
      const agents: McpIntegration["agents"] = {};
      for (const a of ["claude-code", "codex"] as const) {
        const s = servers?.find((x) => x.name === e.id)?.agents[a];
        agents[a] = !servers || s?.status === "unknown" ? "unknown" : s ? "configured" : "not-configured";
      }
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
    this.cache = null;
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
    this.cache = null;
    return results;
  }

  private cache: { at: number; entries: McpServerEntry[] } | null = null;

  /** Whether an agent has a server of this name, in any scope. */
  private async status(agent: AgentCli, name: string): Promise<"configured" | "not-configured" | "unknown"> {
    const b = await this.bin(agent);
    if (!b) return "unknown";
    const r = await run(b, ["mcp", "get", name], { timeoutMs: 15_000, cwd: this.home });
    if (r.code === 0) return "configured";
    return /not found|no mcp server|does not exist|No MCP/i.test(r.stderr + r.stdout) ? "not-configured" : "unknown";
  }

  /**
   * Every MCP server either agent would load in a session started from the
   * home directory: catalog entries, servers added here or by hand, and
   * Claude Code's claude.ai connectors. Claude Code health-checks each server
   * while listing, which takes a while, so the result is cached for a minute.
   */
  async servers(opts: { refresh?: boolean } = {}): Promise<McpServerEntry[]> {
    if (!opts.refresh && this.cache && Date.now() - this.cache.at < 60_000) return this.cache.entries;
    const byName = new Map<string, McpServerEntry>();
    const entry = (name: string): McpServerEntry => {
      let e = byName.get(name);
      if (!e) {
        const connector = name.startsWith("claude.ai ");
        const catalog = MCP_CATALOG.some((c) => c.id === name);
        e = { name, origin: connector ? "connector" : catalog ? "catalog" : "custom", transport: "unknown", target: "", envKeys: [], headerKeys: [], agents: {}, removable: !connector && !catalog };
        byName.set(name, e);
      }
      return e;
    };

    const claude = await this.bin("claude-code");
    if (claude) {
      const r = await run(claude, ["mcp", "list"], { timeoutMs: 90_000, cwd: this.home });
      const details = await readClaudeUserServers(this.home);
      for (const s of parseClaudeMcpList(r.stdout)) {
        const e = entry(s.name);
        const d = details[s.name];
        e.target = d?.target ?? s.target;
        e.transport = d?.transport ?? (/^https?:\/\//.test(s.target) ? "http" : "stdio");
        e.envKeys = d?.envKeys ?? [];
        e.headerKeys = d?.headerKeys ?? [];
        e.agents["claude-code"] = { status: s.status, ...(s.detail ? { detail: s.detail } : {}) };
      }
    }
    const codex = await this.bin("codex");
    if (codex) {
      const r = await run(codex, ["mcp", "list", "--json"], { timeoutMs: 30_000, cwd: this.home });
      for (const s of parseCodexMcpList(r.stdout)) {
        const e = entry(s.name);
        if (!e.target) {
          e.target = s.target;
          e.transport = s.transport;
        }
        e.envKeys = [...new Set([...e.envKeys, ...s.envKeys])];
        e.headerKeys = [...new Set([...e.headerKeys, ...s.headerKeys])];
        e.agents.codex = { status: s.status };
      }
    }
    const order = { connector: 2, catalog: 1, custom: 0 } as const;
    const entries = [...byName.values()].sort((a, b) => order[a.origin] - order[b.origin] || a.name.localeCompare(b.name));
    this.cache = { at: Date.now(), entries };
    return entries;
  }

  /** Register a server that is not in the catalog with the chosen agents (user scope). */
  async addCustom(input: CustomMcpInput): Promise<Record<string, string>> {
    if (MCP_CATALOG.some((c) => c.id === input.name)) throw new Error(`${input.name} is a catalog integration: enable it in the catalog instead`);
    const results: Record<string, string> = {};
    for (const agent of input.agents) {
      const b = await this.bin(agent);
      if (!b) {
        results[agent] = "skipped (not installed)";
        continue;
      }
      if ((await this.status(agent, input.name)) === "configured") {
        results[agent] = "failed: a server with this name already exists";
        continue;
      }
      // Values reach the agent CLIs as arguments: neither offers another way to
      // store them. Both keep them in their own config files (mode 0600).
      const env = Object.entries(input.env);
      const headers = Object.entries(input.headers);
      let args: string[];
      if (agent === "claude-code") {
        args = input.transport === "stdio"
          ? ["mcp", "add", "--scope", "user", input.name, ...env.flatMap(([k, v]) => ["-e", `${k}=${v}`]), "--", input.command!, ...input.args]
          : ["mcp", "add", "--scope", "user", "--transport", input.transport, input.name, input.url!, ...headers.flatMap(([k, v]) => ["-H", `${k}: ${v}`])];
      } else {
        if (input.transport === "sse") {
          results[agent] = "skipped (Codex supports stdio and streamable HTTP only)";
          continue;
        }
        args = input.transport === "stdio"
          ? ["mcp", "add", input.name, ...env.flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--", input.command!, ...input.args]
          : ["mcp", "add", input.name, "--url", input.url!];
      }
      const r = await run(b, args, { timeoutMs: 30_000, cwd: this.home });
      // Codex saves an OAuth server first and then tries to open a browser for
      // the sign-in, which fails on a server: the server is configured anyway.
      const needsSignIn = r.code !== 0 && agent === "codex" && input.transport === "http" && /browser|oauth|authoriz/i.test(r.stderr + r.stdout) && (await this.status(agent, input.name)) === "configured";
      if (r.code !== 0 && !needsSignIn) {
        results[agent] = `failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
        continue;
      }
      if (agent === "codex" && input.transport === "http" && headers.length) {
        // `codex mcp add` has no header option; Codex reads them from a subtable.
        const file = path.join(process.env.CODEX_HOME || path.join(this.home, ".codex"), "config.toml");
        await appendFile(file, `\n${codexHeaderTable(input.name, input.headers)}`);
      }
      results[agent] = needsSignIn ? "configured, sign-in required: use Sign in next to the server" : "configured";
    }
    const custom = new Set(kvGet<string[]>(this.db, "mcp.custom") ?? []);
    custom.add(input.name);
    kvSet(this.db, "mcp.custom", [...custom]);
    this.cache = null;
    return results;
  }

  private logins = new Map<string, { child: ChildProcess; output: string; exited: Promise<number | null> }>();

  /**
   * Start Codex's OAuth sign-in for an HTTP server without a browser on this
   * machine. Returns the authorization URL; after signing in, the browser lands
   * on a localhost callback that cannot load, and that address goes to
   * completeCodexLogin. A pending sign-in ends after ten minutes.
   */
  async startCodexLogin(name: string): Promise<{ url: string }> {
    this.cancelCodexLogin(name);
    const b = await this.bin("codex");
    if (!b) throw new Error("Codex is not installed");
    const child = spawn(b, ["mcp", "login", name, "--no-browser"], { cwd: this.home, stdio: ["pipe", "pipe", "pipe"] });
    const state = { child, output: "", exited: new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code))) };
    const timer = setTimeout(() => this.cancelCodexLogin(name), 10 * 60_000);
    timer.unref();
    void state.exited.then(() => clearTimeout(timer));
    const onData = (chunk: Buffer) => {
      state.output = (state.output + chunk.toString("utf8")).slice(-16_000);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const url = await new Promise<string>((resolve, reject) => {
      const check = () => {
        const m = /https:\/\/\S+/.exec(state.output);
        if (m) resolve(m[0]);
      };
      child.stdout.on("data", check);
      child.stderr.on("data", check);
      void state.exited.then(() => reject(new Error(state.output.trim().split("\n").pop() || "Codex ended the sign-in")));
      setTimeout(() => reject(new Error("Codex did not provide a sign-in link")), 30_000).unref();
    }).catch((e: Error) => {
      child.kill();
      throw e;
    });
    this.logins.set(name, state);
    return { url };
  }

  async completeCodexLogin(name: string, callbackUrl: string): Promise<{ ok: boolean; message: string }> {
    const state = this.logins.get(name);
    if (!state) throw new Error("No sign-in in progress for this server. Start it again.");
    this.logins.delete(name);
    const marker = state.output.length;
    state.child.stdin?.end(`${callbackUrl}\n`);
    const code = await Promise.race([state.exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 60_000).unref())]);
    if (code === "timeout") state.child.kill();
    this.cache = null;
    const message = state.output.slice(Math.min(marker, state.output.length)).trim().split("\n").filter(Boolean).pop()?.trim() ?? "";
    return code === 0 ? { ok: true, message: message || "Signed in." } : { ok: false, message: message || "Sign-in failed." };
  }

  cancelCodexLogin(name: string) {
    const state = this.logins.get(name);
    if (!state) return;
    this.logins.delete(name);
    state.child.kill();
  }

  /** Remove a server that is neither a catalog entry nor a claude.ai connector. */
  async removeCustom(name: string): Promise<Record<string, string>> {
    if (MCP_CATALOG.some((c) => c.id === name)) throw new Error(`${name} is a catalog integration: disable it in the catalog instead`);
    if (name.startsWith("claude.ai ")) throw new Error("claude.ai connectors are managed in claude.ai settings");
    const results: Record<string, string> = {};
    for (const agent of ["claude-code", "codex"] as const) {
      const b = await this.bin(agent);
      if (!b || (await this.status(agent, name)) !== "configured") continue;
      const r = await run(b, agent === "claude-code" ? ["mcp", "remove", "--scope", "user", name] : ["mcp", "remove", name], { timeoutMs: 30_000, cwd: this.home });
      results[agent] = r.code === 0 ? "removed" : `not removed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
    }
    kvSet(this.db, "mcp.custom", (kvGet<string[]>(this.db, "mcp.custom") ?? []).filter((x) => x !== name));
    this.cache = null;
    return results;
  }
}

export interface CustomMcpInput {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args: string[];
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  agents: AgentCli[];
}

function claudeStatus(text: string): { status: McpServerStatus; detail?: string } {
  const t = text.trim();
  if (/connected/i.test(t) && !/fail|not connected/i.test(t)) return { status: "connected" };
  if (/needs authentication|auth/i.test(t)) return { status: "needs-auth", detail: t.replace(/^\W+\s*/, "") };
  if (/pending/i.test(t)) return { status: "pending", detail: t.replace(/^\W+\s*/, "") };
  if (/disabled/i.test(t)) return { status: "disabled" };
  if (/fail|error/i.test(t)) return { status: "failed", detail: t.replace(/^\W+\s*/, "") };
  return { status: "unknown", ...(t ? { detail: t } : {}) };
}

/** Parse `claude mcp list`: one `name: target - status` line per server. */
export function parseClaudeMcpList(out: string): { name: string; target: string; status: McpServerStatus; detail?: string }[] {
  const servers: { name: string; target: string; status: McpServerStatus; detail?: string }[] = [];
  for (const line of out.split("\n")) {
    const colon = line.indexOf(": ");
    const dash = line.lastIndexOf(" - ");
    if (colon <= 0 || dash < colon) continue;
    const name = line.slice(0, colon).trim();
    if (!name || /checking mcp server health/i.test(name)) continue;
    servers.push({ name, target: line.slice(colon + 2, dash).trim(), ...claudeStatus(line.slice(dash + 3)) });
  }
  return servers;
}

/** Parse `codex mcp list --json`. Environment and header values are dropped. */
export function parseCodexMcpList(out: string): { name: string; target: string; transport: McpServerEntry["transport"]; envKeys: string[]; headerKeys: string[]; status: McpServerStatus }[] {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.flatMap((raw) => {
    const s = raw as { name?: unknown; enabled?: unknown; transport?: Record<string, unknown> };
    if (typeof s.name !== "string" || !s.transport) return [];
    const t = s.transport;
    const keys = (v: unknown) => (v && typeof v === "object" ? Object.keys(v) : []);
    const stdio = t.type === "stdio";
    const target = stdio ? [t.command, ...(Array.isArray(t.args) ? t.args : [])].filter((x) => typeof x === "string").join(" ") : String(t.url ?? "");
    return [{
      name: s.name,
      target,
      transport: stdio ? "stdio" as const : "http" as const,
      envKeys: [...keys(t.env), ...(Array.isArray(t.env_vars) ? t.env_vars.filter((x): x is string => typeof x === "string") : [])],
      headerKeys: [...keys(t.http_headers), ...keys(t.env_http_headers), ...(typeof t.bearer_token_env_var === "string" ? ["Authorization"] : [])],
      status: s.enabled === false ? "disabled" as const : (raw as { auth_status?: unknown }).auth_status === "not_logged_in" ? "needs-auth" as const : "configured" as const,
    }];
  });
}

/** Details of Claude Code's user-scope servers from ~/.claude.json, without values. */
async function readClaudeUserServers(home: string): Promise<Record<string, { target: string; transport: McpServerEntry["transport"]; envKeys: string[]; headerKeys: string[] }>> {
  const text = await readFile(path.join(home, ".claude.json"), "utf8").catch(() => "");
  let servers: Record<string, Record<string, unknown>> = {};
  try {
    servers = (JSON.parse(text) as { mcpServers?: typeof servers }).mcpServers ?? {};
  } catch {
    return {};
  }
  const out: Awaited<ReturnType<typeof readClaudeUserServers>> = {};
  for (const [name, s] of Object.entries(servers)) {
    const type = s.type === "http" || s.type === "sse" ? s.type : s.url ? "http" : "stdio";
    out[name] = {
      transport: type,
      target: type === "stdio" ? [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter((x) => typeof x === "string").join(" ") : String(s.url ?? ""),
      envKeys: s.env && typeof s.env === "object" ? Object.keys(s.env) : [],
      headerKeys: s.headers && typeof s.headers === "object" ? Object.keys(s.headers) : [],
    };
  }
  return out;
}

/** TOML for Codex's `[mcp_servers.<name>.http_headers]` table. JSON strings are valid TOML basic strings. */
export function codexHeaderTable(name: string, headers: Record<string, string>): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("invalid server name");
  return `[mcp_servers.${name}.http_headers]\n${Object.entries(headers).map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join("\n")}\n`;
}
