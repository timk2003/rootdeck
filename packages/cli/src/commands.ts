import os from "node:os";

import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { Command, CommanderError } from "commander";
import type { AgentSession, ComponentStatus } from "@rootdeck/shared";
import { ApiCallError, call, DaemonUnavailable, EXIT } from "./client.ts";
import { setupAgents } from "./agent-setup.ts";

const VERSION = "0.1.0";
const appDir = () => process.env.ROOTDECK_APP_DIR ?? "/opt/rootdeck/current";

// ---------- output helpers ----------
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c(2);
const red = c(31);
const green = c(32);
const yellow = c(33);
const bold = c(1);

function table(rows: Record<string, unknown>[], cols: string[]) {
  if (!rows.length) {
    console.log(dim("(none)"));
    return;
  }
  const s = (v: unknown) => (v === null || v === undefined ? "–" : String(v));
  const w = cols.map((col) => Math.min(60, Math.max(col.length, ...rows.map((r) => s(r[col]).length))));
  console.log(cols.map((col, i) => bold(col.toUpperCase().padEnd(w[i]!))).join("  "));
  for (const r of rows) console.log(cols.map((col, i) => s(r[col]).slice(0, 60).padEnd(w[i]!)).join("  "));
}

const stateColor = (s: string) => (["ok", "running", "succeeded", "completed"].includes(s) ? green(s) : ["failed", "error"].includes(s) ? red(s) : ["unknown", "disabled", "idle"].includes(s) ? dim(s) : yellow(s));

function bytes(n: number | null | undefined) {
  if (n === null || n === undefined) return "–";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
}
const num = (n: number) => n.toLocaleString("en-US");

async function confirm(question: string, yes: boolean): Promise<void> {
  if (yes) return;
  if (!process.stdin.isTTY) {
    console.error(`${question}\nRefusing without confirmation in a non-interactive shell. Re-run with --yes.`);
    process.exit(EXIT.CANCELLED);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise<string>((r) => rl.question(`${question} [y/N] `, r));
  rl.close();
  if (!/^y(es)?$/i.test(a.trim())) {
    console.error("Cancelled.");
    process.exit(EXIT.CANCELLED);
  }
}

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return readFileSync(0, "utf8").split("\n")[0]!.trim();
  process.stdout.write(prompt);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  return new Promise((resolve) => {
    const onData = (d: Buffer) => {
      for (const ch of d.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") process.exit(EXIT.CANCELLED);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function out(cmd: Command, data: unknown, human: () => void) {
  if (cmd.optsWithGlobals().json) console.log(JSON.stringify(data, null, 2));
  else human();
}

function sudoRun(script: string, args: string[]): number {
  const file = path.join(appDir(), "installer", script);
  if (!existsSync(file)) {
    console.error(`${file} not found. Is the workstation installed?`);
    return EXIT.ERROR;
  }
  const r = spawnSync("sudo", ["bash", file, ...args], { stdio: "inherit" });
  return r.status ?? EXIT.ERROR;
}

function printComponents(list: ComponentStatus[]) {
  for (const comp of list) {
    console.log(`${stateColor(comp.state).padEnd(color ? 33 : 24)} ${bold(comp.name)}${comp.detail ? dim(` · ${comp.detail}`) : ""}`);
    if (comp.remedy && comp.state !== "ok") console.log(`${" ".repeat(24)} ${dim("→")} ${comp.remedy}`);
  }
}

async function findSession(ref: string): Promise<AgentSession> {
  const { sessions } = await call<{ sessions: AgentSession[] }>("GET", "/sessions?ended=1");
  const s = sessions.find((x) => x.id === ref || x.id.startsWith(ref) || x.name === ref || x.tmuxSession === ref);
  if (!s) throw new ApiCallError(404, "not_found", `No session matches "${ref}"`);
  return s;
}

declare module "commander" {
  interface Command {
    /** Actions may return a numeric exit code (see Cmd below). */
    action(fn: (...args: any[]) => number | void | Promise<number | void>): this;
  }
}

let lastCode: number = EXIT.OK;

/** Command subclass that records the numeric return value of actions as the exit code. */
class Cmd extends Command {
  override createCommand(name?: string): Command {
    return new Cmd(name);
  }
  override action(fn: (...args: any[]) => unknown): this {
    return super.action(async (...args: any[]) => {
      const r = await fn(...args);
      if (typeof r === "number") lastCode = r;
    });
  }
}

export function buildProgram(): Command {
  const program = new Cmd("rootdeck")
    .description("Manage your AI development workstation")
    .version(VERSION)
    .option("--json", "machine-readable JSON output")
    .showHelpAfterError()
    .configureOutput({ outputError: (s, w) => w(red(s)) });

  // ---------- status & doctor ----------
  program
    .command("status")
    .description("Overview of the workstation")
    .action(async (_o, cmd: Command) => {
      const o = await call("GET", "/overview");
      out(cmd, o, () => {
        const s = o.system;
        console.log(bold(`Rootdeck ${o.release.version}`) + dim(` (${o.release.channel})`));
        if (s) {
          const mem = (100 * s.memory.usedBytes) / s.memory.totalBytes;
          const root = s.disks.find((d: { mount: string }) => d.mount === "/") ?? s.disks[0];
          console.log(`Host     ${s.hostname} · up ${Math.floor(s.uptimeSeconds / 86400)}d · CPU ${s.cpu.usagePercent?.toFixed(0) ?? "–"}% · RAM ${mem.toFixed(0)}% · disk ${root ? ((100 * root.usedBytes) / root.totalBytes).toFixed(0) + "%" : "–"}`);
        }
        console.log(`Sessions ${o.sessions.total} ${dim(JSON.stringify(o.sessions.byState))}`);
        for (const a of o.agents) console.log(`Agent    ${a.name}: ${a.installed ? `${a.version ?? ""} · ${a.auth}` : "not installed"}`);
        for (const [agent, u] of Object.entries<any>(o.usage)) {
          const w = u.rateLimits.map((r: any) => `${r.label} ${Math.round(r.usedPercent)}%${r.stale ? " (stale)" : ""}`).join(", ");
          console.log(`Usage    ${agent}: ${w || dim("no provider-reported limits yet")}`);
        }
        const problems = o.components.filter((x: ComponentStatus) => x.state !== "ok" && x.state !== "disabled");
        console.log(problems.length ? yellow(`${problems.length} item(s) need attention — run: rootdeck doctor`) : green("All checks passed."));
      });
      return o.components.some((x: ComponentStatus) => x.state === "failed") ? EXIT.UNHEALTHY : EXIT.OK;
    });

  program
    .command("doctor")
    .description("Run health checks (works even if the daemon is down)")
    .action(async (_o, cmd: Command) => {
      let components: ComponentStatus[];
      let daemon = true;
      try {
        components = (await call("GET", "/doctor?refresh=1")).components;
      } catch (e) {
        if (!(e instanceof DaemonUnavailable)) throw e;
        daemon = false;
        const { Workstation } = await import("@rootdeck/core");
        const ws = await Workstation.open();
        components = await ws.doctor();
        ws.close();
      }
      const now = new Date().toISOString();
      components.unshift(daemon ? { id: "daemon", name: "Daemon", state: "ok", checkedAt: now } : { id: "daemon", name: "Daemon", state: "failed", remedy: "sudo systemctl restart rootdeck && journalctl -u rootdeck -n 50", checkedAt: now });
      out(cmd, { components }, () => printComponents(components));
      return components.some((x) => x.state === "failed") ? EXIT.UNHEALTHY : EXIT.OK;
    });

  // ---------- auth ----------
  const auth = program.command("auth").description("Dashboard login");
  auth
    .command("set-password")
    .description("Set the dashboard password (revokes all browser sessions)")
    .action(async () => {
      const pw = await readSecret("New dashboard password (min. 12 characters): ");
      if (process.stdin.isTTY && (await readSecret("Repeat: ")) !== pw) {
        console.error(red("Passwords do not match."));
        return EXIT.USAGE;
      }
      const { Workstation } = await import("@rootdeck/core");
      const ws = await Workstation.open();
      await ws.auth.setPassword(pw);
      ws.journal.audit("cli", "auth.password.set", null, "ok");
      ws.close();
      console.log(green("Password set. All existing browser sessions were signed out."));
      return EXIT.OK;
    });
  auth
    .command("logout-all")
    .description("Sign out every browser session")
    .action(async () => {
      const { Workstation } = await import("@rootdeck/core");
      const ws = await Workstation.open();
      ws.auth.destroyAll();
      ws.journal.audit("cli", "auth.logout-all", null, "ok");
      ws.close();
      console.log("All browser sessions revoked.");
      return EXIT.OK;
    });

  // ---------- config ----------
  const config = program.command("config").description("Show or change configuration");
  config
    .command("get [key]")
    .description("Print configuration (dot path, e.g. auth.elevationMinutes)")
    .action(async (key: string | undefined, _o, cmd: Command) => {
      const { config: cfg } = await call("GET", "/settings");
      const v = key ? key.split(".").reduce<any>((a, k) => a?.[k], cfg) : cfg;
      if (v === undefined) {
        console.error(`Unknown key ${key}`);
        return EXIT.USAGE;
      }
      out(cmd, v, () => console.log(typeof v === "object" ? JSON.stringify(v, null, 2) : String(v)));
      return EXIT.OK;
    });
  config
    .command("set <key> <value>")
    .description("Change a setting (value is parsed as JSON when possible), e.g. notifications.webhookUrl '\"https://…\"'")
    .action(async (key: string, value: string) => {
      const parts = key.split(".");
      let v: unknown;
      try {
        v = JSON.parse(value);
      } catch {
        v = value;
      }
      const patch: any = {};
      if (parts.length === 1) patch[parts[0]!] = v;
      else if (parts.length === 2) patch[parts[0]!] = { [parts[1]!]: v };
      else throw new ApiCallError(400, "usage", "Only top-level or section.key paths can be set");
      await call("PATCH", "/settings", patch);
      console.log(green(`${key} updated.`));
      return EXIT.OK;
    });
  config.command("path").description("Print the configuration file path").action(() => {
    console.log(process.env.ROOTDECK_CONFIG ?? "/etc/rootdeck/config.json");
    return EXIT.OK;
  });

  // ---------- logs ----------
  program
    .command("logs [service]")
    .description("Show service logs (daemon, memory, docker, tailscale, ssh)")
    .option("-n, --lines <n>", "number of lines", "200")
    .option("-f, --follow", "follow (uses journalctl)")
    .action(async (service: string | undefined, o: { lines: string; follow?: boolean }) => {
      const id = service ?? "daemon";
      if (o.follow) {
        const unit = { daemon: "rootdeck", memory: "rootdeck-memory", docker: "docker", tailscale: "tailscaled", ssh: "ssh" }[id] ?? id;
        return spawnSync("journalctl", ["-u", unit, "-f", "-n", o.lines], { stdio: "inherit" }).status ?? 1;
      }
      const { logs } = await call("GET", `/services/${encodeURIComponent(id)}/logs?lines=${Number(o.lines)}`);
      process.stdout.write(logs.endsWith("\n") ? logs : logs + "\n");
      return EXIT.OK;
    });

  // ---------- agents ----------
  const agents = program.command("agents").description("Coding agents (Claude Code, Codex)");
  agents
    .command("list", { isDefault: true })
    .description("Installed agents, versions and authentication state")
    .action(async (_o, cmd: Command) => {
      const { agents: list } = await call("GET", "/agents?refresh=1");
      out(cmd, list, () =>
        table(
          list.map((a: any) => ({ agent: a.name, installed: a.installed ? "yes" : "no", version: a.version, auth: a.auth, detail: a.authDetail, memory: a.memoryIntegration })),
          ["agent", "installed", "version", "auth", "detail", "memory"],
        ),
      );
      return EXIT.OK;
    });
  agents
    .command("setup")
    .description("Register lifecycle hooks and the usage status line in Claude Code and Codex")
    .option("--remove", "remove the workstation's hooks and status line again")
    .action((o: { remove?: boolean }, cmd: Command) => {
      const r = setupAgents({ remove: o.remove });
      out(cmd, r, () => {
        console.log(`${o.remove ? "Removed from" : "Configured"}: ${r.claude}, ${r.codex}`);
        for (const n of r.notes) console.log(dim(`· ${n}`));
      });
      return EXIT.OK;
    });
  agents
    .command("update")
    .description("Update both agent CLIs installed by Rootdeck")
    .action(() => {
      const prefix = path.join(os.homedir(), ".local");
      return spawnSync("npm", ["install", "-g", "--allow-scripts=@anthropic-ai/claude-code", "--prefix", prefix, "@anthropic-ai/claude-code", "@openai/codex"], { stdio: "inherit" }).status ?? EXIT.ERROR;
    });
  agents
    .command("login <agent>")
    .description("Authenticate an agent with its official login flow (runs in this terminal)")
    .action((agent: string) => {
      const argv = agent === "claude" || agent === "claude-code" ? ["claude", ["auth", "login"]] : agent === "codex" ? ["codex", ["login", "--device-auth"]] : null;
      if (!argv) {
        console.error("Unknown agent. Use: claude | codex");
        return EXIT.USAGE;
      }
      return spawnSync(argv[0] as string, argv[1] as string[], { stdio: "inherit" }).status ?? EXIT.ERROR;
    });

  // ---------- sessions ----------
  const sessions = program.command("sessions").alias("s").description("Persistent agent and terminal sessions");
  sessions
    .command("list", { isDefault: true })
    .option("-a, --all", "include ended sessions")
    .action(async (o: { all?: boolean }, cmd: Command) => {
      const { sessions: list } = await call<{ sessions: AgentSession[] }>("GET", `/sessions${o.all ? "?ended=1" : ""}`);
      out(cmd, list, () =>
        table(
          list.map((s) => ({ id: s.id.slice(0, 8), name: s.name, agent: s.agent, state: `${s.state.state}${s.state.confidence === "heuristic" ? "~" : ""}`, cwd: s.cwd.replace(process.env.HOME ?? "~", "~"), branch: s.branch, attached: s.attachedClients })),
          ["id", "name", "agent", "state", "cwd", "branch", "attached"],
        ),
      );
      if (!cmd.optsWithGlobals().json && list.some((s) => s.state.confidence === "heuristic")) console.log(dim("~ = inferred from terminal activity (no lifecycle event received)"));
      return EXIT.OK;
    });
  sessions
    .command("new <agent>")
    .description("Start a session: claude-code | codex | shell")
    .option("-p, --project <id>", "project id")
    .option("-C, --cwd <dir>", "working directory (inside a workspace root)")
    .option("-b, --branch <branch>", "git branch")
    .option("-w, --worktree", "use an isolated git worktree for the branch")
    .option("-n, --name <name>", "session name")
    .option("-m, --model <model>", "model")
    .option("--attach", "attach immediately")
    .action(async (agent: string, o: any, cmd: Command) => {
      const ag = agent === "claude" ? "claude-code" : agent;
      const { session } = await call("POST", "/sessions", { agent: ag, projectId: o.project ?? null, cwd: o.cwd ? path.resolve(o.cwd) : o.project ? null : process.cwd(), branch: o.branch ?? null, worktree: Boolean(o.worktree), name: o.name ?? null, model: o.model ?? null });
      out(cmd, session, () => console.log(`${green("Started")} ${session.name} ${dim(session.id)} in ${session.cwd}`));
      if (o.attach && session.tmuxSession) return spawnSync("tmux", ["attach-session", "-t", `=${session.tmuxSession}`], { stdio: "inherit" }).status ?? 0;
      return EXIT.OK;
    });
  sessions
    .command("attach <session>")
    .description("Attach this terminal to a session (detach with Ctrl-b d)")
    .action(async (ref: string) => {
      const s = await findSession(ref);
      if (!s.tmuxSession || s.endedAt) {
        console.error(`Session ${s.name} is not running. Try: rootdeck sessions resume ${s.id.slice(0, 8)}`);
        return EXIT.ERROR;
      }
      return spawnSync("tmux", ["attach-session", "-t", `=${s.tmuxSession}`], { stdio: "inherit" }).status ?? 0;
    });
  sessions.command("output <session>").option("-n, --lines <n>", "lines", "100").action(async (ref: string, o: { lines: string }) => {
    const s = await findSession(ref);
    process.stdout.write((await call("GET", `/sessions/${s.id}/output?lines=${Number(o.lines)}`)).output);
    return EXIT.OK;
  });
  sessions.command("send <session> <text...>").description("Type text into a session (Enter appended)").option("--no-enter", "do not press Enter").action(async (ref: string, text: string[], o: { enter: boolean }) => {
    const s = await findSession(ref);
    await call("POST", `/sessions/${s.id}/keys`, { text: text.join(" "), enter: o.enter });
    return EXIT.OK;
  });
  sessions.command("rename <session> <name>").action(async (ref: string, name: string) => {
    await call("POST", `/sessions/${(await findSession(ref)).id}/rename`, { name });
    return EXIT.OK;
  });
  sessions.command("resume <session>").description("Resume an ended agent session (uses the agent's own resume)").action(async (ref: string) => {
    const { session } = await call("POST", `/sessions/${(await findSession(ref)).id}/resume`);
    console.log(`${green("Resumed")} ${session.name}`);
    return EXIT.OK;
  });
  sessions.command("stop <session>").option("-y, --yes", "do not ask").action(async (ref: string, o: { yes?: boolean }) => {
    const s = await findSession(ref);
    await confirm(`Stop session "${s.name}" (${s.agent})? Unsaved agent work in progress is interrupted.`, Boolean(o.yes));
    await call("POST", `/sessions/${s.id}/stop`);
    console.log("Stopped.");
    return EXIT.OK;
  });

  // ---------- projects ----------
  const projects = program.command("projects").alias("p").description("Workspace projects");
  projects.command("list", { isDefault: true }).action(async (_o, cmd: Command) => {
    const { projects: list } = await call("GET", "/projects");
    out(cmd, list, () => table(list.map((p: any) => ({ id: p.id.slice(0, 8), name: p.name, path: p.path, memory: p.memoryOptOut ? "off" : "on", remote: p.remote })), ["id", "name", "path", "memory", "remote"]));
    return EXIT.OK;
  });
  projects.command("add <path>").description("Register an existing repository").option("--name <name>").action(async (p: string, o: { name?: string }) => {
    const { project } = await call("POST", "/projects/register", { path: path.resolve(p), name: o.name });
    console.log(`${green("Registered")} ${project.name} ${dim(project.id)}`);
    return EXIT.OK;
  });
  projects.command("clone <url> [directory]").action(async (url: string, directory?: string) => {
    const { project } = await call("POST", "/projects/clone", { url, directory }, 15 * 60_000);
    console.log(`${green("Cloned")} ${project.name} → ${project.path}`);
    return EXIT.OK;
  });
  projects.command("create <name>").description("Create a new git repository in the workspace").action(async (name: string) => {
    const { project } = await call("POST", "/projects/create", { name });
    console.log(`${green("Created")} ${project.path}`);
    return EXIT.OK;
  });
  projects.command("discover").description("Find repositories in the workspace roots").action(async (_o, cmd: Command) => {
    const r = await call("POST", "/projects/discover");
    out(cmd, r, () => console.log(`${r.added.length} added, ${r.missing.length} missing`));
    return EXIT.OK;
  });
  projects.command("memory <project> <on|off>").description("Enable or disable memory for a project").action(async (ref: string, state: string) => {
    const { projects: list } = await call("GET", "/projects");
    const p = list.find((x: any) => x.id.startsWith(ref) || x.name === ref);
    if (!p) throw new ApiCallError(404, "not_found", `No project matches "${ref}"`);
    await call("POST", `/projects/${p.id}/memory`, { optOut: state === "off" });
    console.log(`Memory ${state === "off" ? "disabled" : "enabled"} for ${p.name}.`);
    return EXIT.OK;
  });
  projects.command("remove <project>").description("Unregister a project (files are never deleted)").action(async (ref: string) => {
    const { projects: list } = await call("GET", "/projects");
    const p = list.find((x: any) => x.id.startsWith(ref) || x.name === ref);
    if (!p) throw new ApiCallError(404, "not_found", `No project matches "${ref}"`);
    await call("DELETE", `/projects/${p.id}`);
    console.log(`Unregistered ${p.name}. Files in ${p.path} were not touched.`);
    return EXIT.OK;
  });

  // ---------- usage ----------
  const usage = program.command("usage").description("AI usage, limits and estimated API-equivalent cost");
  usage.command("show", { isDefault: true }).action(async (_o, cmd: Command) => {
    const u = await call("GET", "/usage");
    out(cmd, u, () => {
      for (const [agent, s] of Object.entries<any>(u.summaries)) {
        console.log(bold(agent === "codex" ? "Codex" : "Claude Code") + dim(`  plan: ${s.plan.value ?? "unknown"} (${s.plan.source})`));
        if (!s.rateLimits.length) console.log(dim(`  ${s.rateLimitsNote}`));
        for (const w of s.rateLimits) console.log(`  ${w.label.padEnd(16)} ${String(Math.round(w.usedPercent)).padStart(3)}%  ${dim(`resets ${w.resetsAt ?? "–"} · provider-reported ${w.stale ? "· STALE" : ""}`)}`);
        const t = s.last30Days;
        console.log(`  30 days tokens   in ${num(t.input)} · out ${num(t.output)} · cache read ${num(t.cacheRead)} · cache write ${num(t.cacheWrite)} ${dim("(measured from local logs)")}`);
        if (s.estimatedApiCost30dUsd !== null) console.log(`  API-equivalent   ~$${s.estimatedApiCost30dUsd.toFixed(2)} ${dim(`(estimated, prices as of ${s.pricingAsOf}; not what you paid)`)}`);
        if (s.unpricedModels.length) console.log(dim(`  not priced: ${s.unpricedModels.join(", ")} (add prices with: rootdeck config set usage.pricingOverrides …)`));
      }
    });
    return EXIT.OK;
  });
  usage.command("rescan").description("Re-index local agent logs now").action(async () => {
    const r = await call("POST", "/usage/rescan");
    console.log(`${r.records} new records from ${r.files} files.`);
    return EXIT.OK;
  });

  // ---------- memory ----------
  const memory = program.command("memory").description("Persistent project memory (Hindsight)");
  memory.command("status", { isDefault: true }).action(async (_o, cmd: Command) => {
    const m = await call("GET", "/memory/status");
    out(cmd, m, () => printComponents(m.components));
    return m.components.some((x: ComponentStatus) => x.state === "failed") ? EXIT.UNHEALTHY : EXIT.OK;
  });
  memory.command("banks").action(async (_o, cmd: Command) => {
    const { banks } = await call("GET", "/memory/banks");
    out(cmd, banks, () => table(banks.map((b: any) => ({ bank: b.bank_id, project: b.project?.name ?? "", name: b.name })), ["bank", "project", "name"]));
    return EXIT.OK;
  });
  memory.command("search <bank> <query...>").description("Recall memories from a bank").action(async (bank: string, q: string[], _o, cmd: Command) => {
    const { results } = await call("POST", "/memory/search", { bank, query: q.join(" ") });
    out(cmd, results, () => {
      for (const r of results) console.log(`• ${r.text}${r.type ? dim(` [${r.type}]`) : ""}`);
      if (!results.length) console.log(dim("No matching memories."));
    });
    return EXIT.OK;
  });
  memory.command("provider <provider>").description("Set the LLM Hindsight uses (openai, anthropic, gemini, groq, openrouter, openai-compatible, ollama, lmstudio)").option("--model <model>").option("--base-url <url>").option("--key-stdin", "read the API key from stdin").action(async (provider: string, o: any) => {
    const apiKey = o.keyStdin ? readFileSync(0, "utf8").trim() : process.stdin.isTTY ? (await readSecret("API key (empty to keep / none): ")) || null : null;
    const r = await call("PUT", "/memory/provider", { provider, model: o.model ?? null, apiKey, baseUrl: o.baseUrl ?? null }, 300_000);
    console.log(green(`Memory provider: ${r.status.provider}${r.status.model ? ` (${r.status.model})` : ""}`));
    return EXIT.OK;
  });
  memory.command("install-hooks").description("Install the official Hindsight hooks for Claude Code and Codex").action(async () => {
    const r = await call("POST", "/memory/install-hooks", undefined, 15 * 60_000);
    console.log(r.output);
    return EXIT.OK;
  });
  memory.command("sync").description("Apply project memory settings to the agent integration").action(async (_o, cmd: Command) => {
    const r = await call("POST", "/memory/sync");
    out(cmd, r, () => console.log(`Updated ${r.file}${r.defenseApplied ? `; Memory Defense enabled on ${r.defenseApplied} bank(s)` : ""}`));
    return EXIT.OK;
  });
  memory.command("preferences").description("Show or set global engineering preferences").option("--set <file>", "replace with the contents of a Markdown file").action(async (o: { set?: string }) => {
    if (o.set) {
      await call("PUT", "/memory/preferences", { text: readFileSync(o.set, "utf8") });
      console.log(green("Global preferences updated in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md."));
    } else console.log((await call("GET", "/memory/preferences")).text || dim("(none)"));
    return EXIT.OK;
  });
  memory.command("import <project> <path>").description("Import Markdown knowledge (docs, ADRs, AGENTS.md, CLAUDE.md, Obsidian vault)").action(async (ref: string, p: string) => {
    const { projects: list } = await call("GET", "/projects");
    const proj = list.find((x: any) => x.id.startsWith(ref) || x.name === ref);
    if (!proj) throw new ApiCallError(404, "not_found", `No project matches "${ref}"`);
    const r = await call("POST", "/memory/import", { projectId: proj.id, path: path.resolve(p) }, 30 * 60_000);
    console.log(`Imported ${r.imported} document(s); ${r.skipped} skipped (large, empty or likely containing secrets).`);
    return EXIT.OK;
  });
  memory.command("export <bank>").option("-o, --output <file>").action(async (bank: string, o: { output?: string }) => {
    const data = await call("GET", `/memory/banks/${encodeURIComponent(bank)}/export`);
    const file = o.output ?? `${bank.replace(/[^\w.-]/g, "_")}.json`;
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2), { mode: 0o600 });
    console.log(`Exported to ${file}`);
    return EXIT.OK;
  });
  memory.command("forget <bank> <documentId>").description("Delete a document and the memories extracted from it").option("-y, --yes").action(async (bank: string, doc: string, o: { yes?: boolean }) => {
    await confirm(`Delete document ${doc} and its memories from ${bank}? This cannot be undone.`, Boolean(o.yes));
    await call("DELETE", `/memory/banks/${encodeURIComponent(bank)}/documents/${encodeURIComponent(doc)}`);
    console.log("Deleted.");
    return EXIT.OK;
  });

  // ---------- services ----------
  const services = program.command("services").description("Managed services");
  services.command("list", { isDefault: true }).action(async (_o, cmd: Command) => {
    const r = await call("GET", "/services");
    out(cmd, r, () => table(r.services.map((s: any) => ({ id: s.id, name: s.name, state: stateColor(s.state), status: s.activeState, memory: bytes(s.memoryBytes) })), ["id", "name", "state", "status", "memory"]));
    return EXIT.OK;
  });
  for (const action of ["start", "stop", "restart"] as const) {
    services.command(`${action} <service>`).option("-y, --yes").action(async (id: string, o: { yes?: boolean }) => {
      if (action !== "start") await confirm(`${action} ${id}?`, Boolean(o.yes));
      await call("POST", `/services/${encodeURIComponent(id)}`, { action }, 180_000);
      console.log(`${id}: ${action} requested.`);
      return EXIT.OK;
    });
  }

  // ---------- previews ----------
  const previews = program.command("previews").description("Share local dev servers inside your tailnet");
  previews.command("list", { isDefault: true }).action(async (_o, cmd: Command) => {
    const r = await call("GET", "/previews");
    out(cmd, r, () => table(r.previews.map((p: any) => ({ port: p.port, process: p.command, cwd: p.cwd, shared: p.shared ? "yes" : "no", url: p.url })), ["port", "process", "cwd", "shared", "url"]));
    return EXIT.OK;
  });
  previews.command("share <port>").description("Publish http://127.0.0.1:<port> at https://<host>.ts.net:<port> (tailnet only)").action(async (port: string) => {
    const r = await call("POST", `/previews/${Number(port)}`, { shared: true });
    console.log(`${green("Shared")} ${r.previews.find((p: any) => p.port === Number(port))?.url ?? ""}`);
    return EXIT.OK;
  });
  previews.command("unshare <port>").action(async (port: string) => {
    await call("POST", `/previews/${Number(port)}`, { shared: false });
    console.log("Stopped sharing.");
    return EXIT.OK;
  });

  // ---------- MCP ----------
  const mcp = program.command("mcp").description("Curated MCP integrations");
  mcp.command("list", { isDefault: true }).action(async (_o, cmd: Command) => {
    const { integrations } = await call("GET", "/mcp");
    out(cmd, integrations, () => table(integrations.map((i: any) => ({ id: i.id, name: i.name, version: i.version, claude: i.agents["claude-code"], codex: i.agents.codex, reviewed: i.reviewed ? "yes" : "manual" })), ["id", "name", "version", "claude", "codex", "reviewed"]));
    return EXIT.OK;
  });
  for (const action of ["enable", "disable"] as const) {
    mcp.command(`${action} <id>`).action(async (id: string) => {
      const { result } = await call("POST", `/mcp/${encodeURIComponent(id)}/${action}`, undefined, 120_000);
      for (const [k, v] of Object.entries(result)) console.log(`${k}: ${v}`);
      return EXIT.OK;
    });
  }

  // ---------- backup & restore ----------
  const backup = program.command("backup").description("Encrypted backups (restic)");
  backup.command("list", { isDefault: true }).action(async (_o, cmd: Command) => {
    const r = await call("GET", "/backups");
    out(cmd, r, () => {
      table(r.destinations.map((d: any) => ({ id: d.id, name: d.name, kind: d.kind, schedule: d.schedule, password: d.hasPassword ? "set" : "MISSING", last: d.lastSuccess?.finishedAt ?? "never" })), ["id", "name", "kind", "schedule", "password", "last"]);
      console.log(dim(r.restic ?? "restic not installed"));
    });
    return EXIT.OK;
  });
  backup
    .command("add <id>")
    .description("Add or update a destination (Hetzner Storage Box, SFTP, S3, local)")
    .requiredOption("--kind <kind>", "hetzner-storagebox | sftp | s3 | local")
    .requiredOption("--repo <repository>", "e.g. sftp:u123456@u123456.your-storagebox.de:/rootdeck")
    .option("--name <name>")
    .option("--schedule <calendar>", "systemd OnCalendar expression", "*-*-* 03:30:00")
    .option("--ssh-key <file>", "SSH private key for SFTP / Storage Box")
    .option("--keep <d,w,m>", "retention daily,weekly,monthly", "7,4,6")
    .action(async (id: string, o: any) => {
      const [daily, weekly, monthly] = String(o.keep).split(",").map(Number);
      const password = await readSecret("Repository encryption password (store it safely — without it backups cannot be restored): ");
      const secrets: Record<string, string> = { RESTIC_PASSWORD: password };
      if (o.sshKey) secrets.SSH_KEY_FILE = path.resolve(o.sshKey);
      if (o.kind === "s3") {
        secrets.AWS_ACCESS_KEY_ID = await readSecret("S3 access key id: ");
        secrets.AWS_SECRET_ACCESS_KEY = await readSecret("S3 secret access key: ");
      }
      const r = await call("PUT", "/backups/destinations", { id, name: o.name ?? id, kind: o.kind, repository: o.repo, enabled: true, schedule: o.schedule, retention: { daily, weekly, monthly }, secrets });
      console.log(`${green("Saved")} ${id} (timer ${r.timer}). Next: rootdeck backup init ${id}`);
      return EXIT.OK;
    });
  backup.command("init <id>").description("Initialise the repository").action(async (id: string) => {
    console.log(`Repository ${(await call("POST", `/backups/${id}/init`, undefined, 600_000)).result}.`);
    return EXIT.OK;
  });
  backup.command("run <id>").description("Run a backup now").option("--wait", "wait for completion").action(async (id: string, o: { wait?: boolean }) => {
    await call("POST", `/backups/${id}/run`);
    if (!o.wait) {
      console.log("Backup started. Follow progress with: rootdeck backup list");
      return EXIT.OK;
    }
    for (;;) {
      await new Promise((r) => setTimeout(r, 3000));
      const r = await call("GET", "/backups");
      const d = r.destinations.find((x: any) => x.id === id);
      if (!d?.running) {
        const last = r.runs.find((x: any) => x.destinationId === id && x.kind === "backup");
        console.log(last?.status === "succeeded" ? green(`Backup succeeded: snapshot ${last.snapshotId?.slice(0, 8)}, ${bytes(last.bytesAdded)} added`) : red(`Backup failed: ${last?.error ?? "unknown error"}`));
        return last?.status === "succeeded" ? EXIT.OK : EXIT.ERROR;
      }
    }
  });
  backup.command("check <id>").description("Verify repository integrity (reads a 2% sample)").action(async (id: string) => {
    const { run } = await call("POST", `/backups/${id}/check`, undefined, 6 * 3600_000);
    console.log(run.status === "succeeded" ? green("Integrity check passed.") : red(`Integrity check failed: ${run.error}`));
    return run.status === "succeeded" ? EXIT.OK : EXIT.UNHEALTHY;
  });
  backup.command("snapshots <id>").action(async (id: string, _o, cmd: Command) => {
    const { snapshots } = await call("GET", `/backups/${id}/snapshots`);
    out(cmd, snapshots, () => table(snapshots.map((s: any) => ({ id: s.shortId, time: s.time, host: s.hostname })), ["id", "time", "host"]));
    return EXIT.OK;
  });
  program
    .command("restore <destination> <snapshot>")
    .description("Restore a snapshot into a NEW directory (never in place) and verify it")
    .requiredOption("-t, --target <dir>", "new directory inside your home")
    .option("--no-verify", "skip the database integrity check")
    .option("-y, --yes")
    .action(async (dest: string, snapshot: string, o: { target: string; verify: boolean; yes?: boolean }) => {
      await confirm(`Restore snapshot ${snapshot} from ${dest} into ${path.resolve(o.target)}?`, Boolean(o.yes));
      const { run } = await call("POST", `/backups/${dest}/restore`, { snapshot, target: path.resolve(o.target), verify: o.verify }, 12 * 3600_000);
      console.log(run.status === "succeeded" ? green(`Restored and verified into ${path.resolve(o.target)}`) : red(`Restore failed: ${run.error}`));
      if (run.status === "succeeded") console.log(dim("See docs/guides/restore-and-migration.md to move restored data into place."));
      return run.status === "succeeded" ? EXIT.OK : EXIT.ERROR;
    });

  // ---------- updates & lifecycle (delegated to the root-owned installer) ----------
  program
    .command("update")
    .description("Check for or apply an update (with automatic rollback on failure)")
    .option("--check", "only check")
    .option("--version <version>", "install a specific version")
    .option("--rollback", "switch back to the previous release")
    .action(async (o: { check?: boolean; version?: string; rollback?: boolean }, cmd: Command) => {
      if (o.check) {
        const r = await call("GET", "/update");
        out(cmd, r, () => console.log(r.state === "available" ? `Update available: ${r.current} → ${bold(r.latest)}` : r.state === "unconfigured" ? "No update feed configured (updates.checkUrl)." : r.state === "error" ? red(`Check failed: ${r.error}`) : green(`Up to date (${r.current}).`)));
        return EXIT.OK;
      }
      return sudoRun("install.sh", o.rollback ? ["--rollback"] : ["--update", ...(o.version ? ["--version", o.version] : [])]);
    });
  program.command("repair").description("Re-run installer checks and fix drift (idempotent)").action(() => sudoRun("install.sh", ["--repair"]));
  program
    .command("uninstall")
    .description("Remove the workstation (repositories are never deleted)")
    .option("--purge-data", "also delete workstation state (database, logs, configuration)")
    .option("--purge-memory", "also delete the memory database volume")
    .option("-y, --yes")
    .action(async (o: { purgeData?: boolean; purgeMemory?: boolean; yes?: boolean }) => {
      await confirm(`Uninstall Rootdeck${o.purgeData ? " and delete its state" : ""}${o.purgeMemory ? " and ALL stored memories" : ""}? Your repositories stay untouched.`, Boolean(o.yes));
      return sudoRun("uninstall.sh", [...(o.purgeData ? ["--purge-data"] : []), ...(o.purgeMemory ? ["--purge-memory"] : []), "--yes"]);
    });

  return program;
}

export async function runCli(argv: string[]): Promise<number> {
  const program = buildProgram();
  program.exitOverride();
  lastCode = EXIT.OK;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode === 0 ? EXIT.OK : EXIT.USAGE;
    if (e instanceof DaemonUnavailable) {
      console.error(red(e.message));
      return EXIT.DAEMON_UNAVAILABLE;
    }
    if (e instanceof ApiCallError) {
      console.error(red(`Error: ${e.message}`));
      if (e.code === "elevation_required") console.error(dim("This action needs confirmation in the dashboard; from the CLI it runs as the workstation user."));
      return e.status === 400 || e.status === 404 ? EXIT.USAGE : EXIT.ERROR;
    }
    console.error(red(`Error: ${(e as Error).message}`));
    return EXIT.ERROR;
  }
  return lastCode;
}
