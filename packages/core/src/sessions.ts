import { randomBytes, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { AgentSession, Config, CreateSessionInput, SessionState, SessionStateInfo } from "@rootdeck/shared";
import { AGENTS, adapterForProcess } from "./agents/index.ts";
import type { DB } from "./db.ts";
import { currentBranch, ensureWorktree } from "./git.ts";
import type { Journal } from "./activity.ts";
import { resolveExistingInside } from "./paths.ts";
import type { ProjectRegistry } from "./projects.ts";
import { CpuTracker, procTable, treeUsage } from "./system/proc.ts";
import { Tmux, type TmuxPane } from "./tmux.ts";

interface SessionRow {
  id: string;
  name: string;
  agent: string;
  project_id: string | null;
  cwd: string;
  branch: string | null;
  worktree: string | null;
  model: string | null;
  tmux_session: string | null;
  agent_session_id: string | null;
  origin: AgentSession["origin"];
  created_at: string;
  ended_at: string | null;
  end_reason: string | null;
  last_event: string | null;
  last_event_at: string | null;
}

export interface AgentEventInput {
  agent: string;
  event: string; // hook event name, e.g. SessionStart, UserPromptSubmit, Stop, Notification
  agentSessionId?: string | null;
  notificationType?: string | null;
  cwd?: string | null;
  rdSessionId?: string | null; // ROOTDECK_SESSION_ID from the hook's environment
  tmuxPane?: string | null;
}

const RUNNING_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "SubagentStart"]);
const WAITING_NOTIFICATIONS = new Set(["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]);

/**
 * Derive the displayed state. Lifecycle events from agent hooks are "confirmed";
 * everything inferred from tmux alone is labelled "heuristic".
 */
export function deriveState(row: Pick<SessionRow, "last_event" | "last_event_at" | "ended_at" | "end_reason" | "agent">, pane: TmuxPane | null, nowSec: number): SessionStateInfo {
  if (row.ended_at && !pane) {
    if (row.end_reason === "disconnected") return { state: "disconnected", confidence: "confirmed", reason: "Terminal process is gone; resume from the saved conversation if available", since: row.ended_at };
    const failed = row.end_reason?.startsWith("exit:") && row.end_reason !== "exit:0";
    return { state: failed ? "failed" : "completed", confidence: "confirmed", reason: row.end_reason ?? "ended", since: row.ended_at };
  }
  if (!pane) {
    return { state: "disconnected", confidence: "confirmed", reason: "terminal session no longer exists (e.g. after a reboot); resume if the agent supports it", since: row.last_event_at };
  }
  if (pane.dead) {
    const ok = pane.deadStatus === 0;
    return { state: ok ? "completed" : "failed", confidence: "confirmed", reason: `process exited with status ${pane.deadStatus ?? "?"}`, since: null };
  }
  const ev = row.last_event;
  const evAt = row.last_event_at;
  if (ev && evAt) {
    const [name, sub] = ev.split(":");
    if (name === "Notification" && sub && WAITING_NOTIFICATIONS.has(sub)) return { state: "waiting-for-input", confidence: "confirmed", reason: `agent reported ${sub}`, since: evAt };
    if (name === "Notification" && sub === "idle_prompt") return { state: "idle", confidence: "confirmed", reason: "agent finished and is waiting for the next prompt", since: evAt };
    // Codex (and Claude Code) emit PermissionRequest when an approval dialog is shown.
    if (name === "PermissionRequest") return { state: "waiting-for-input", confidence: "confirmed", reason: "agent is asking for permission", since: evAt };
    if (name === "Stop" || name === "Interrupt") return { state: "idle", confidence: "confirmed", reason: name === "Stop" ? "agent finished its turn" : "turn was interrupted", since: evAt };
    if (name === "SessionEnd") return { state: "completed", confidence: "confirmed", reason: "agent session ended", since: evAt };
    if (name && RUNNING_EVENTS.has(name)) {
      // a turn in progress; activity confirms it is still producing output
      return { state: "running", confidence: "confirmed", reason: `last event ${name}`, since: evAt };
    }
  }
  const quiet = nowSec - pane.activity;
  if (row.agent === "shell") {
    return { state: quiet < 10 ? "running" : "idle", confidence: "heuristic", reason: `terminal output ${quiet}s ago`, since: null };
  }
  return quiet < 15
    ? { state: "running", confidence: "heuristic", reason: `terminal output ${quiet}s ago (no lifecycle events received)`, since: null }
    : { state: "idle", confidence: "heuristic", reason: `no terminal output for ${quiet}s (no lifecycle events received)`, since: null };
}

export class SessionManager {
  private tmux = new Tmux();
  private cpu = new CpuTracker();
  private starting = new Set<string>();
  private lastStates = new Map<string, SessionState>();

  private db: DB;
  private cfg: () => Config;
  private projects: ProjectRegistry;
  private journal: Journal;
  constructor(
    db: DB,
    cfg: () => Config,
    projects: ProjectRegistry,
    journal: Journal,
  ) {
    this.db = db;
    this.cfg = cfg;
    this.projects = projects;
    this.journal = journal;
  }

  tmuxClient() {
    return this.tmux;
  }

  private rows(): SessionRow[] {
    return this.db.prepare("SELECT * FROM sessions ORDER BY created_at DESC LIMIT 500").all() as unknown as SessionRow[];
  }

  private row(id: string): SessionRow | null {
    return (this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined) ?? null;
  }

  /** Register tmux sessions started outside the workstation that run a known agent. */
  private async discover(panes: TmuxPane[]) {
    const known = new Set(this.rows().map((r) => r.tmux_session).filter(Boolean));
    const bySession = new Map<string, TmuxPane[]>();
    for (const p of panes) bySession.set(p.session, [...(bySession.get(p.session) ?? []), p]);
    for (const [name, ps] of bySession) {
      if (known.has(name) || this.starting.has(name)) continue;
      const tagged = ps.find((p) => p.rdSessionId)?.rdSessionId;
      const agentPane = ps.find((p) => adapterForProcess(p.command));
      const first = ps.find((p) => p.active) ?? ps[0]!;
      if (!tagged && !agentPane) {
        // plain shells are listed as discovered terminals so they can be attached
        this.insertDiscovered(name, "shell", first);
        continue;
      }
      const agent = agentPane ? adapterForProcess(agentPane.command)!.id : "shell";
      this.insertDiscovered(name, agent, agentPane ?? first, tagged ?? undefined);
    }
  }

  private insertDiscovered(tmuxName: string, agent: string, pane: TmuxPane, id?: string) {
    const project = this.projects.byPath(pane.path);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO sessions (id, name, agent, project_id, cwd, origin, tmux_session, created_at) VALUES (?, ?, ?, ?, ?, 'discovered', ?, ?)",
      )
      .run(id ?? randomUUID(), tmuxName, agent, project?.id ?? null, pane.path, tmuxName, new Date(pane.created * 1000).toISOString());
  }

  async list(opts: { includeEnded?: boolean } = {}): Promise<AgentSession[]> {
    const panes = await this.tmux.panes();
    await this.discover(panes);
    const nowSec = Math.floor(Date.now() / 1000);
    const procs = await procTable();
    const out: AgentSession[] = [];
    for (const r of this.rows()) {
      if (r.tmux_session && this.starting.has(r.tmux_session)) continue;
      const sessionPanes = panes.filter((p) => p.session === r.tmux_session);
      const pane = sessionPanes.find((p) => p.active) ?? sessionPanes[0] ?? null;
      // Mark sessions whose tmux session disappeared after an explicit stop as ended.
      if (!pane && !r.ended_at && r.end_reason === "stopping") {
        this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'stopped' WHERE id = ?").run(new Date().toISOString(), r.id);
        r.ended_at = new Date().toISOString();
        r.end_reason = "stopped";
      }
      if (!pane && r.origin === "discovered" && r.agent === "shell" && !r.ended_at) {
        this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'closed' WHERE id = ?").run(new Date().toISOString(), r.id);
        continue;
      }
      if (pane?.dead && !r.ended_at && sessionPanes.every((p) => p.dead)) {
        const reason = `exit:${pane.deadStatus ?? "unknown"}`;
        const endedAt = new Date().toISOString();
        this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE id = ?").run(endedAt, reason, r.id);
        r.ended_at = endedAt;
        r.end_reason = reason;
      }
      if (!pane && !r.ended_at && r.tmux_session && nowSec - Date.parse(r.created_at) / 1000 > 5 && !await this.tmux.hasSession(r.tmux_session)) {
        this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'disconnected' WHERE id = ?").run(new Date().toISOString(), r.id);
        r.ended_at = new Date().toISOString();
        r.end_reason = "disconnected";
      }
      if (r.ended_at && !opts.includeEnded) continue;
      const state = deriveState(r, pane, nowSec);
      this.trackTransition(r, state);
      let resources: AgentSession["resources"] = null;
      if (pane) {
        const u = treeUsage(procs, pane.pid);
        if (u) resources = { rssBytes: u.rss, cpuPercent: this.cpu.percent(pane.pid, u.ticks) };
      }
      out.push({
        id: r.id,
        name: r.name,
        agent: r.agent as AgentSession["agent"],
        projectId: r.project_id,
        cwd: r.cwd,
        branch: r.branch,
        worktree: r.worktree,
        model: r.model,
        tmuxSession: pane ? r.tmux_session : null,
        agentSessionId: r.agent_session_id,
        origin: r.origin,
        state,
        attachedClients: pane?.attached ?? 0,
        createdAt: r.created_at,
        lastActivityAt: pane ? new Date(pane.activity * 1000).toISOString() : r.last_event_at,
        endedAt: r.ended_at,
        pid: pane?.pid ?? null,
        resources,
      });
    }
    return out;
  }

  /** Emit activity + notifications on meaningful state changes. */
  private trackTransition(r: SessionRow, s: SessionStateInfo) {
    const prev = this.lastStates.get(r.id);
    this.lastStates.set(r.id, s.state);
    if (prev === undefined || prev === s.state) return;
    if (s.state === "waiting-for-input" && s.confidence === "confirmed") {
      this.journal.notify("agent-input", "warning", `${r.name} needs your input`, s.reason, `input:${r.id}:${r.last_event_at}`, 60_000);
    }
    if ((s.state === "completed" || s.state === "failed") && prev !== "disconnected") {
      this.journal.record("session", `Session ${r.name} ${s.state}`, { severity: s.state === "failed" ? "warning" : "info", ref: r.id, detail: s.reason });
      this.journal.notify("agent-completed", s.state === "failed" ? "warning" : "info", `${r.name} ${s.state}`, s.reason, `done:${r.id}`);
    }
  }

  async create(input: CreateSessionInput, actor: string, loginCommand?: readonly string[]): Promise<AgentSession> {
    const cfg = this.cfg();
    let cwd: string;
    let projectId: string | null = null;
    let worktree: string | null = null;
    if (input.projectId) {
      const p = this.projects.get(input.projectId);
      if (!p) throw new Error("unknown project");
      projectId = p.id;
      cwd = p.path;
      if (input.branch && input.worktree) {
        worktree = await ensureWorktree(p.path, input.branch);
        cwd = worktree;
      }
    } else {
      const requested = input.cwd ?? cfg.workspaceRoots[0] ?? cfg.home;
      const inside = await resolveExistingInside([...cfg.workspaceRoots, cfg.home], requested);
      if (!inside) throw new Error("working directory must be inside the home directory or a workspace root");
      cwd = inside;
      projectId = this.projects.byPath(cwd)?.id ?? null;
    }
    if (!await resolveExistingInside([...cfg.workspaceRoots, cfg.home], cwd)) throw new Error("working directory is outside the workspace roots");
    const st = await stat(cwd).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`working directory does not exist: ${cwd}`);

    const id = randomUUID();
    const short = randomBytes(3).toString("hex");
    const tmuxName = `rd-${short}`;
    const name = input.name ?? `${input.agent === "shell" ? "shell" : input.agent}-${path.basename(cwd)}-${short}`;
    let argv: string[];
    let agentSessionId: string | null = null;
    let model: string | null = null;
    if (input.agent === "shell") {
      argv = loginCommand ? [...loginCommand] : ["bash", "-i"];
    } else {
      const adapter = AGENTS[input.agent];
      if (!adapter) throw new Error(`unsupported agent ${input.agent}`);
      const settings = cfg.agents[input.agent];
      if (settings && !settings.enabled) throw new Error(`${adapter.name} is disabled in settings`);
      model = input.model ?? settings?.defaultModel ?? null;
      const launch = adapter.launch({
        cwd,
        model,
        resumeAgentSessionId: input.resumeAgentSessionId,
        name,
        extraArgs: settings?.extraArgs ?? [],
      });
      agentSessionId = launch.agentSessionId;
      argv = launch.argv;
    }
    const branch = input.branch ?? (await currentBranch(cwd));
    this.db
      .prepare(
        "INSERT INTO sessions (id, name, agent, project_id, cwd, branch, worktree, model, tmux_session, agent_session_id, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, name, input.agent, projectId, cwd, branch, worktree, model, tmuxName, agentSessionId, actor === "cli" ? "cli" : "dashboard", new Date().toISOString());
    this.starting.add(tmuxName);
    try {
      await this.tmux.newSession({ name: tmuxName, cwd, argv, env: { ROOTDECK_SESSION_ID: id }, rdId: id });
    } catch (error) {
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
      throw error;
    } finally {
      this.starting.delete(tmuxName);
    }
    this.journal.record("session", `Started ${input.agent} session ${name}`, { actor, ref: id, detail: cwd });
    return (await this.list({ includeEnded: true })).find((s) => s.id === id)!;
  }

  /** Re-launch an ended/disconnected agent session with the agent's own resume support. */
  async resume(id: string, actor: string): Promise<AgentSession> {
    const r = this.row(id);
    if (!r) throw new Error("unknown session");
    if (r.tmux_session && this.starting.has(r.tmux_session)) throw new Error("session is already starting");
    if (r.tmux_session && (await this.tmux.hasSession(r.tmux_session))) {
      const panes = (await this.tmux.panes()).filter((pane) => pane.session === r.tmux_session);
      if (!panes.length || panes.some((pane) => !pane.dead)) throw new Error("session is still running; attach instead");
      await this.tmux.kill(r.tmux_session);
    }
    if (r.agent === "shell" || !r.agent_session_id) throw new Error("this session cannot be resumed (agent session id unknown)");
    if (!await resolveExistingInside([...this.cfg().workspaceRoots, this.cfg().home], r.cwd)) throw new Error("saved working directory is unavailable or outside the workspace roots");
    const adapter = AGENTS[r.agent];
    if (this.cfg().agents[r.agent]?.enabled === false) throw new Error("agent is disabled in settings");
    if (!adapter) throw new Error("unsupported agent");
    const launch = adapter.launch({ cwd: r.cwd, model: r.model, resumeAgentSessionId: r.agent_session_id, name: r.name, extraArgs: [] });
    const tmuxName = `rd-${randomBytes(3).toString("hex")}`;
    this.starting.add(tmuxName);
    try {
      this.db.prepare("UPDATE sessions SET tmux_session = ?, ended_at = NULL, end_reason = NULL, last_event = NULL, last_event_at = NULL WHERE id = ?").run(tmuxName, id);
      await this.tmux.newSession({ name: tmuxName, cwd: r.cwd, argv: launch.argv, env: { ROOTDECK_SESSION_ID: id }, rdId: id });
    } catch (error) {
      this.db.prepare("UPDATE sessions SET tmux_session = ?, ended_at = ?, end_reason = ?, last_event = ?, last_event_at = ? WHERE id = ?")
        .run(r.tmux_session, r.ended_at, r.end_reason, r.last_event, r.last_event_at, id);
      throw error;
    } finally {
      this.starting.delete(tmuxName);
    }
    this.journal.record("session", `Resumed session ${r.name}`, { actor, ref: id });
    return (await this.list({ includeEnded: true })).find((s) => s.id === id)!;
  }

  async rename(id: string, name: string, actor: string) {
    const r = this.row(id);
    if (!r) throw new Error("unknown session");
    this.db.prepare("UPDATE sessions SET name = ? WHERE id = ?").run(name, id);
    this.journal.record("session", `Renamed session to ${name}`, { actor, ref: id });
  }

  /** Stop: interrupt the agent, then end the terminal session. Transcripts stay on disk for resume. */
  async stop(id: string, actor: string) {
    const r = this.row(id);
    if (!r) throw new Error("unknown session");
    if (r.tmux_session) {
      this.db.prepare("UPDATE sessions SET end_reason = 'stopping' WHERE id = ?").run(id);
      await this.tmux.interrupt(r.tmux_session);
      await new Promise((res) => setTimeout(res, 1500));
      await this.tmux.kill(r.tmux_session);
    }
    this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'stopped' WHERE id = ?").run(new Date().toISOString(), id);
    this.journal.record("session", `Stopped session ${r.name}`, { actor, ref: id });
  }

  /** Remove an ended session from history (does not touch agent transcripts). */
  async forget(id: string) {
    const row = this.row(id);
    if (!row?.ended_at) throw new Error("only ended sessions can be removed");
    if (row.tmux_session) await this.tmux.kill(row.tmux_session);
    this.db.prepare("DELETE FROM sessions WHERE id = ? AND ended_at IS NOT NULL").run(id);
  }

  async sendText(id: string, text: string, enter: boolean) {
    const r = this.row(id);
    if (!r?.tmux_session) throw new Error("session has no live terminal");
    await this.tmux.sendText(r.tmux_session, text, enter);
  }

  async output(id: string, lines = 200): Promise<string> {
    const r = this.row(id);
    if (!r?.tmux_session) return "";
    return this.tmux.capture(r.tmux_session, lines);
  }

  tmuxNameFor(id: string): string | null {
    return this.row(id)?.tmux_session ?? null;
  }

  /** Ingest a lifecycle event from an agent hook. Only metadata is stored, never prompt content. */
  recordAgentEvent(e: AgentEventInput) {
    const at = new Date().toISOString();
    const eventName = e.notificationType ? `${e.event}:${e.notificationType}` : e.event;
    let row: SessionRow | null = null;
    if (e.rdSessionId) row = this.row(e.rdSessionId);
    if (!row && e.agentSessionId) row = (this.db.prepare("SELECT * FROM sessions WHERE agent_session_id = ?").get(e.agentSessionId) as SessionRow | undefined) ?? null;
    if (!row && e.cwd && e.agentSessionId) {
      // Discovered (externally started) session: correlate by agent + working directory, once.
      row =
        (this.db
          .prepare("SELECT * FROM sessions WHERE agent = ? AND cwd = ? AND agent_session_id IS NULL AND ended_at IS NULL AND origin = 'discovered' ORDER BY created_at DESC LIMIT 1")
          .get(e.agent, e.cwd) as SessionRow | undefined) ?? null;
    }
    this.db
      .prepare("INSERT INTO agent_events (at, agent, agent_session_id, event, cwd, tmux_session) VALUES (?, ?, ?, ?, ?, ?)")
      .run(at, e.agent, e.agentSessionId ?? null, eventName, e.cwd ?? null, row?.tmux_session ?? null);
    if (row) {
      this.db
        .prepare("UPDATE sessions SET last_event = ?, last_event_at = ?, agent_session_id = COALESCE(agent_session_id, ?) WHERE id = ?")
        .run(eventName, at, e.agentSessionId ?? null, row.id);
      if (e.event === "SessionEnd") {
        this.db.prepare("UPDATE sessions SET ended_at = COALESCE(ended_at, ?), end_reason = COALESCE(end_reason, 'agent ended') WHERE id = ?").run(at, row.id);
      }
    }
    // keep the event log bounded
    this.db.prepare("DELETE FROM agent_events WHERE id < (SELECT MAX(id) - 20000 FROM agent_events)").run();
  }

  recentEvents(id: string, limit = 50) {
    const r = this.row(id);
    if (!r) return [];
    return this.db
      .prepare("SELECT at, event FROM agent_events WHERE (tmux_session = ? OR (agent_session_id IS NOT NULL AND agent_session_id = ?)) ORDER BY id DESC LIMIT ?")
      .all(r.tmux_session, r.agent_session_id, limit);
  }
}
