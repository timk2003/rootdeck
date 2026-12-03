import type { ComponentState, ManagedService } from "@rootdeck/shared";
import { run } from "./exec.ts";
import type { PrivilegedHelper } from "./privileged.ts";

interface UnitDef {
  id: string;
  name: string;
  unit: string;
  actions: ManagedService["actions"];
  optional?: boolean;
}

/** Units the workstation manages or depends on. Only listed units can be acted on. */
export const MANAGED_UNITS: UnitDef[] = [
  { id: "daemon", name: "Management daemon", unit: "rootdeck.service", actions: ["restart"] },
  { id: "memory", name: "Memory (Hindsight + PostgreSQL)", unit: "rootdeck-memory.service", actions: ["start", "stop", "restart"], optional: true },
  { id: "docker", name: "Docker Engine", unit: "docker.service", actions: ["restart"], optional: true },
  { id: "tailscale", name: "Tailscale", unit: "tailscaled.service", actions: ["restart"], optional: true },
  { id: "ssh", name: "OpenSSH server", unit: "ssh.service", actions: [] },
  { id: "unattended-upgrades", name: "Automatic security updates", unit: "unattended-upgrades.service", actions: [], optional: true },
];

export const MEMORY_COMPOSE_PROJECT = "rootdeck-memory";

export function parseSystemctlShow(out: string): Record<string, string> {
  const res: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) res[line.slice(0, i)] = line.slice(i + 1);
  }
  return res;
}

export function parseSystemctlTimestamp(value: string | undefined): string | null {
  const seconds = /^@(-?\d+)$/.exec(value ?? "")?.[1];
  if (seconds === undefined) return null;
  const date = new Date(Number(seconds) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function unitState(p: Record<string, string>, optional: boolean): ComponentState {
  if (p.LoadState === "not-found") return optional ? "disabled" : "failed";
  if (p.ActiveState === "active") return "ok";
  if (p.ActiveState === "activating" || p.ActiveState === "reloading") return "degraded";
  if (p.ActiveState === "failed") return "failed";
  return p.UnitFileState === "disabled" ? "disabled" : "failed";
}

export class ServiceManager {
  private helper: PrivilegedHelper;
  constructor(helper: PrivilegedHelper) {
    this.helper = helper;
  }

  async systemdAvailable(): Promise<boolean> {
    return (await run("systemctl", ["--version"], { timeoutMs: 3000 })).code === 0;
  }

  async list(): Promise<ManagedService[]> {
    const out: ManagedService[] = [];
    const hasSystemd = await this.systemdAvailable();
    for (const u of MANAGED_UNITS) {
      if (!hasSystemd) {
        out.push({ id: u.id, name: u.name, kind: "systemd", unit: u.unit, state: "unknown", activeState: null, detail: "systemd not available on this host", memoryBytes: null, since: null, actions: [] });
        continue;
      }
      const r = await run("systemctl", ["--timestamp=unix", "show", u.unit, "--no-pager", "--property=LoadState,ActiveState,SubState,UnitFileState,MemoryCurrent,ActiveEnterTimestamp"], { timeoutMs: 5000 });
      const p = parseSystemctlShow(r.stdout);
      const mem = Number(p.MemoryCurrent);
      out.push({
        id: u.id,
        name: u.name,
        kind: "systemd",
        unit: u.unit,
        state: unitState(p, Boolean(u.optional)),
        activeState: p.ActiveState ? `${p.ActiveState} (${p.SubState ?? "?"})` : null,
        memoryBytes: Number.isFinite(mem) && mem < 2 ** 60 ? mem : null,
        since: parseSystemctlTimestamp(p.ActiveEnterTimestamp),
        actions: p.LoadState === "not-found" ? [] : u.actions,
      });
    }
    out.push(...(await this.containers()));
    return out;
  }

  /** Containers of the memory stack (read-only docker CLI query). */
  async containers(): Promise<ManagedService[]> {
    const r = await run("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${MEMORY_COMPOSE_PROJECT}`, "--format", "{{json .}}"], { timeoutMs: 8000 });
    if (r.code !== 0) return [];
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const c = JSON.parse(l) as { Names: string; State: string; Status: string; Image: string };
        const healthy = c.State === "running" && !/unhealthy/.test(c.Status);
        return {
          id: `container:${c.Names}`,
          name: c.Names,
          kind: "docker" as const,
          unit: c.Image,
          state: (healthy ? "ok" : c.State === "running" ? "degraded" : "failed") as ComponentState,
          activeState: c.Status,
          memoryBytes: null,
          since: null,
          actions: [],
        };
      });
  }

  async act(id: string, action: "start" | "stop" | "restart"): Promise<void> {
    const u = MANAGED_UNITS.find((x) => x.id === id);
    if (!u || !u.actions.includes(action)) throw new Error(`action ${action} is not permitted for ${id}`);
    const r = await this.helper.call(["service", action, u.id]);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `helper exited ${r.code}`);
  }

  async logs(id: string, lines = 200): Promise<string> {
    const u = MANAGED_UNITS.find((x) => x.id === id);
    if (!u) throw new Error("unknown service");
    if (!Number.isInteger(lines) || lines < 1) throw new Error("invalid line count");
    const r = await this.helper.call(["logs", id, String(Math.min(lines, 2000))], 10_000);
    return r.code === 0 ? r.stdout : (r.stderr || "journal not readable").trim();
  }
}
