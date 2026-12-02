import { readdir, readFile, readlink } from "node:fs/promises";
import type { Journal } from "./activity.ts";
import { run } from "./exec.ts";
import type { PrivilegedHelper } from "./privileged.ts";

/**
 * Development previews: local dev servers made reachable *inside the tailnet*
 * through Tailscale Serve (HTTPS with an automatic certificate). Never Funnel,
 * never the public internet. Exposure goes through the privileged helper,
 * which only accepts `--https=<port> http://127.0.0.1:<port>` forms.
 */

export interface ListeningPort {
  port: number;
  address: string;
  pid: number | null;
  command: string | null;
  cwd: string | null;
}

export interface PreviewInfo extends ListeningPort {
  shared: boolean;
  url: string | null;
}

/** Ports we never offer as previews (infrastructure). */
const RESERVED = new Set([22, 53, 631, 5432, 7600, 8888, 9999]);

function hexAddr(hex: string): string {
  if (hex.length === 8) {
    const b = hex.match(/../g)!.map((x) => parseInt(x, 16)).reverse();
    return b.join(".");
  }
  // IPv6: 4 little-endian 32-bit words
  const words = hex.match(/.{8}/g)!.map((w) => w.match(/../g)!.reverse().join(""));
  const groups = words.join("").match(/.{4}/g)!.map((g) => g.replace(/^0+/, "") || "0");
  return groups.join(":").replace(/(^|:)0(:0)+(:|$)/, "::");
}

/** Parse /proc/net/tcp{,6}: LISTEN sockets on loopback or wildcard addresses. */
export function parseProcNetTcp(text: string): { port: number; address: string; inode: string }[] {
  const out: { port: number; address: string; inode: string }[] = [];
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;
    const [addrHex, portHex] = f[1]!.split(":");
    const address = hexAddr(addrHex!);
    const loopOrAny = address === "127.0.0.1" || address === "0.0.0.0" || address === "::" || address === "::1" || address.endsWith(":7f00:1");
    if (!loopOrAny) continue;
    out.push({ port: parseInt(portHex!, 16), address, inode: f[9]! });
  }
  return out;
}

async function inodeOwners(): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const pids = (await readdir("/proc").catch(() => [] as string[])).filter((d) => /^\d+$/.test(d));
  for (const pid of pids) {
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => null);
    if (!fds) continue; // other users' processes are not readable: fine
    for (const fd of fds) {
      const l = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
      const m = /^socket:\[(\d+)\]$/.exec(l);
      if (m) map.set(m[1]!, Number(pid));
    }
  }
  return map;
}

export async function listeningPorts(): Promise<ListeningPort[]> {
  const sockets = [
    ...parseProcNetTcp(await readFile("/proc/net/tcp", "utf8").catch(() => "")),
    ...parseProcNetTcp(await readFile("/proc/net/tcp6", "utf8").catch(() => "")),
  ];
  const owners = await inodeOwners();
  const byPort = new Map<number, ListeningPort>();
  for (const s of sockets) {
    if (RESERVED.has(s.port) || s.port < 1024) continue;
    const pid = owners.get(s.inode) ?? null;
    if (pid === null) continue; // only processes of the workstation user
    if (byPort.has(s.port)) continue;
    const command = (await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "")).trim() || null;
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    byPort.set(s.port, { port: s.port, address: s.address, pid, command, cwd });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** Ports currently published via Tailscale Serve, from `tailscale serve status --json`. */
export function parseServeStatus(json: string): { httpsPorts: Map<number, string>; dnsName: string | null } {
  const httpsPorts = new Map<number, string>();
  let dnsName: string | null = null;
  try {
    const j = JSON.parse(json) as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
    for (const [hostPort, cfg] of Object.entries(j.Web ?? {})) {
      const m = /^(.+):(\d+)$/.exec(hostPort);
      if (!m) continue;
      dnsName = m[1]!;
      const proxy = cfg.Handlers?.["/"]?.Proxy;
      if (proxy) httpsPorts.set(Number(m[2]), proxy);
    }
  } catch {
    /* empty */
  }
  return { httpsPorts, dnsName };
}

export class PreviewManager {
  private helper: PrivilegedHelper;
  private journal: Journal;
  constructor(
    helper: PrivilegedHelper,
    journal: Journal,
  ) {
    this.helper = helper;
    this.journal = journal;
  }

  async list(): Promise<{ previews: PreviewInfo[]; tailnetHost: string | null; serveAvailable: boolean }> {
    const ports = await listeningPorts();
    const st = await this.helper.call(["serve-status"], 10_000).catch(() => null);
    const serveAvailable = Boolean(st && st.code === 0);
    const { httpsPorts, dnsName } = parseServeStatus(st?.code === 0 ? st.stdout : "{}");
    let host = dnsName;
    if (!host) {
      const s = await run("tailscale", ["status", "--json"], { timeoutMs: 5000 });
      try {
        host = (JSON.parse(s.stdout) as { Self?: { DNSName?: string } }).Self?.DNSName?.replace(/\.$/, "") ?? null;
      } catch {
        host = null;
      }
    }
    const previews = ports.map((p) => {
      const proxy = httpsPorts.get(p.port);
      const shared = Boolean(proxy && proxy.includes(`127.0.0.1:${p.port}`));
      return { ...p, shared, url: shared && host ? `https://${host}:${p.port}/` : null };
    });
    return { previews, tailnetHost: host, serveAvailable };
  }

  async share(port: number, on: boolean, actor: string) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || RESERVED.has(port)) throw new Error("port not allowed");
    if (on && !(await listeningPorts()).some((p) => p.port === port)) throw new Error("nothing is listening on that port");
    const r = await this.helper.call(["preview", on ? "on" : "off", String(port)], 30_000);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "tailscale serve failed");
    this.journal.audit(actor, on ? "preview.share" : "preview.unshare", String(port), "ok");
    this.journal.record("system", `${on ? "Shared" : "Stopped sharing"} preview on port ${port} in the tailnet`, { actor });
  }
}
