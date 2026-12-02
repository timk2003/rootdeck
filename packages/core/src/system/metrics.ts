import os from "node:os";
import { readFile } from "node:fs/promises";
import { statfs } from "node:fs/promises";
import type { MetricPoint, SystemSnapshot } from "@rootdeck/shared";
import type { DB } from "../db.ts";

// ---------- pure parsers (unit tested with fixtures) ----------

export interface CpuTimes {
  idle: number;
  total: number;
}

/** Parse the aggregate "cpu" line of /proc/stat. */
export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const nums = line.trim().split(/\s+/).slice(1).map(Number);
  // user nice system idle iowait irq softirq steal guest guest_nice
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
  // guest/guest_nice are already included in user/nice
  const total = nums.slice(0, 8).reduce((a, b) => a + b, 0);
  return { idle, total };
}

export function cpuPercent(prev: CpuTimes, cur: CpuTimes): number | null {
  const dt = cur.total - prev.total;
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, (100 * (dt - (cur.idle - prev.idle))) / dt));
}

export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^(\w+(?:\(\w+\))?):\s+(\d+)(?:\s+kB)?/.exec(line);
    if (m) out[m[1]!] = Number(m[2]) * (line.includes("kB") ? 1024 : 1);
  }
  return out;
}

export interface NetCounters {
  rx: number;
  tx: number;
}

/** Sum counters of physical-ish interfaces from /proc/net/dev (excludes lo, docker bridges, veth). */
export function parseNetDev(text: string): NetCounters {
  let rx = 0;
  let tx = 0;
  for (const line of text.split("\n").slice(2)) {
    const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const iface = m[1]!.trim();
    if (iface === "lo" || iface.startsWith("veth") || iface.startsWith("docker") || iface.startsWith("br-")) continue;
    const f = m[2]!.trim().split(/\s+/).map(Number);
    rx += f[0] ?? 0;
    tx += f[8] ?? 0;
  }
  return { rx, tx };
}

export interface DiskCounters {
  readBytes: number;
  writeBytes: number;
}

/** Sum sectors read/written for whole disks in /proc/diskstats (sector = 512 bytes). */
export function parseDiskstats(text: string): DiskCounters {
  let r = 0;
  let w = 0;
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 14) continue;
    const name = f[2]!;
    // whole devices only: sda, vda, xvda, nvme0n1 (not partitions or loop/ram/dm)
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+)$/.test(name)) continue;
    r += Number(f[5]) * 512;
    w += Number(f[9]) * 512;
  }
  return { readBytes: r, writeBytes: w };
}

/** Parse /proc/mounts and keep real filesystems. */
export function parseMounts(text: string): { mount: string; fs: string }[] {
  const keep = new Set(["ext4", "ext3", "xfs", "btrfs", "zfs", "vfat", "f2fs", "apfs", "hfs"]);
  const seen = new Set<string>();
  const out: { mount: string; fs: string }[] = [];
  for (const line of text.split("\n")) {
    const [dev, mount, fs] = line.split(" ");
    if (!dev || !mount || !fs || !keep.has(fs)) continue;
    if (mount.startsWith("/snap") || mount.startsWith("/boot/efi") || seen.has(mount)) continue;
    seen.add(mount);
    out.push({ mount: mount.replace(/\\040/g, " "), fs });
  }
  return out;
}

// ---------- collector ----------

const isLinux = process.platform === "linux";

async function readOpt(p: string): Promise<string | null> {
  try {
    return await readFile(p, "utf8");
  } catch {
    return null;
  }
}

export class SystemCollector {
  private prevCpu: CpuTimes | null = null;
  private prevNet: (NetCounters & { t: number }) | null = null;
  private prevDisk: (DiskCounters & { t: number }) | null = null;
  private last: SystemSnapshot | null = null;
  private timer: NodeJS.Timeout | null = null;

  private db: DB;
  private opts: { intervalSeconds: number; retentionHours: number };
  private onSample?: (s: SystemSnapshot) => void;
  constructor(
    db: DB,
    opts: { intervalSeconds: number; retentionHours: number },
    onSample?: (s: SystemSnapshot) => void,
  ) {
    this.db = db;
    this.opts = opts;
    this.onSample = onSample;
  }

  latest(): SystemSnapshot | null {
    return this.last;
  }

  start() {
    void this.sample();
    this.timer = setInterval(() => void this.sample().catch(() => {}), this.opts.intervalSeconds * 1000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async sample(): Promise<SystemSnapshot> {
    const now = Date.now();
    let cpuUsage: number | null = null;
    let memTotal = os.totalmem();
    let memAvail = os.freemem();
    let swapTotal = 0;
    let swapFree = 0;
    let net: SystemSnapshot["network"] = null;
    let diskIo: SystemSnapshot["diskIo"] = null;
    let mounts: { mount: string; fs: string }[] = [{ mount: "/", fs: "unknown" }];

    if (isLinux) {
      const [stat, meminfo, netdev, diskstats, mountsTxt] = await Promise.all([
        readOpt("/proc/stat"),
        readOpt("/proc/meminfo"),
        readOpt("/proc/net/dev"),
        readOpt("/proc/diskstats"),
        readOpt("/proc/mounts"),
      ]);
      const cpu = stat ? parseProcStat(stat) : null;
      if (cpu && this.prevCpu) cpuUsage = cpuPercent(this.prevCpu, cpu);
      this.prevCpu = cpu;
      if (meminfo) {
        const m = parseMeminfo(meminfo);
        memTotal = m.MemTotal ?? memTotal;
        memAvail = m.MemAvailable ?? memAvail;
        swapTotal = m.SwapTotal ?? 0;
        swapFree = m.SwapFree ?? 0;
      }
      if (netdev) {
        const n = parseNetDev(netdev);
        if (this.prevNet) {
          const dt = (now - this.prevNet.t) / 1000;
          net = { rxBytesPerSec: Math.max(0, (n.rx - this.prevNet.rx) / dt), txBytesPerSec: Math.max(0, (n.tx - this.prevNet.tx) / dt) };
        }
        this.prevNet = { ...n, t: now };
      }
      if (diskstats) {
        const d = parseDiskstats(diskstats);
        if (this.prevDisk) {
          const dt = (now - this.prevDisk.t) / 1000;
          diskIo = {
            readBytesPerSec: Math.max(0, (d.readBytes - this.prevDisk.readBytes) / dt),
            writeBytesPerSec: Math.max(0, (d.writeBytes - this.prevDisk.writeBytes) / dt),
          };
        }
        this.prevDisk = { ...d, t: now };
      }
      if (mountsTxt) mounts = parseMounts(mountsTxt);
    }

    const disks: SystemSnapshot["disks"] = [];
    for (const m of mounts.slice(0, 12)) {
      try {
        const s = await statfs(m.mount);
        const total = s.blocks * s.bsize;
        const avail = s.bavail * s.bsize;
        const free = s.bfree * s.bsize;
        disks.push({ mount: m.mount, fs: m.fs, totalBytes: total, usedBytes: total - free, availBytes: avail });
      } catch {
        /* unreadable mount */
      }
    }

    const load = os.loadavg() as [number, number, number];
    const snap: SystemSnapshot = {
      hostname: os.hostname(),
      os: await osName(),
      kernel: os.release(),
      uptimeSeconds: Math.round(os.uptime()),
      cpu: { cores: os.availableParallelism(), usagePercent: cpuUsage, load },
      memory: {
        totalBytes: memTotal,
        availableBytes: memAvail,
        usedBytes: memTotal - memAvail,
        swapTotalBytes: swapTotal,
        swapUsedBytes: swapTotal - swapFree,
      },
      disks,
      diskIo,
      network: net,
      collectedAt: new Date(now).toISOString(),
      platformSupported: isLinux,
    };
    this.last = snap;
    this.persist(snap);
    this.onSample?.(snap);
    return snap;
  }

  private persist(s: SystemSnapshot) {
    const memPct = (100 * s.memory.usedBytes) / Math.max(1, s.memory.totalBytes);
    const swapPct = s.memory.swapTotalBytes ? (100 * s.memory.swapUsedBytes) / s.memory.swapTotalBytes : 0;
    this.db
      .prepare("INSERT OR REPLACE INTO metrics (t, cpu, mem, swap, load1, rx, tx) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(s.collectedAt, s.cpu.usagePercent, memPct, swapPct, s.cpu.load[0], s.network?.rxBytesPerSec ?? null, s.network?.txBytesPerSec ?? null);
    const cutoff = new Date(Date.now() - this.opts.retentionHours * 3600_000).toISOString();
    this.db.prepare("DELETE FROM metrics WHERE t < ?").run(cutoff);
  }

  /** Downsampled history: averages into at most `points` buckets. */
  history(hours: number, points = 240): MetricPoint[] {
    const since = new Date(Date.now() - hours * 3600_000).toISOString();
    const rows = this.db.prepare("SELECT * FROM metrics WHERE t >= ? ORDER BY t ASC").all(since) as unknown as MetricPoint[];
    if (rows.length <= points) return rows;
    const size = Math.ceil(rows.length / points);
    const out: MetricPoint[] = [];
    for (let i = 0; i < rows.length; i += size) {
      const chunk = rows.slice(i, i + size);
      const avg = (k: keyof MetricPoint) => {
        const v = chunk.map((r) => r[k]).filter((x): x is number => typeof x === "number");
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
      };
      out.push({ t: chunk[chunk.length - 1]!.t, cpu: avg("cpu"), mem: avg("mem") ?? 0, swap: avg("swap") ?? 0, load1: avg("load1") ?? 0, rx: avg("rx"), tx: avg("tx") });
    }
    return out;
  }
}

let osNameCache: string | null = null;
async function osName(): Promise<string> {
  if (osNameCache) return osNameCache;
  const rel = await readOpt("/etc/os-release");
  const m = rel ? /^PRETTY_NAME="?([^"\n]+)"?/m.exec(rel) : null;
  osNameCache = m?.[1] ?? `${os.type()} ${os.release()}`;
  return osNameCache;
}

/** Top processes by RSS (Linux only, from /proc). */
export async function topProcesses(limit = 15): Promise<{ pid: number; user: string; command: string; rssBytes: number; cpuSeconds: number }[]> {
  if (!isLinux) return [];
  const { readdir } = await import("node:fs/promises");
  const pageSize = 4096;
  const clk = 100;
  const out: { pid: number; user: string; command: string; rssBytes: number; cpuSeconds: number; uid: number }[] = [];
  for (const d of await readdir("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const [stat, status, cmdline] = await Promise.all([readOpt(`/proc/${d}/stat`), readOpt(`/proc/${d}/status`), readOpt(`/proc/${d}/cmdline`)]);
    if (!stat || !status) continue;
    const rparen = stat.lastIndexOf(")");
    const fields = stat.slice(rparen + 2).split(" ");
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    const rss = Number(fields[21]) * pageSize;
    const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1] ?? -1);
    const comm = stat.slice(stat.indexOf("(") + 1, rparen);
    const cmd = cmdline ? cmdline.split("\0").filter(Boolean).join(" ").slice(0, 200) : `[${comm}]`;
    out.push({ pid: Number(d), user: String(uid), command: cmd || `[${comm}]`, rssBytes: rss, cpuSeconds: (utime + stime) / clk, uid });
  }
  out.sort((a, b) => b.rssBytes - a.rssBytes);
  const passwd = (await readOpt("/etc/passwd")) ?? "";
  const users = new Map(passwd.split("\n").map((l) => l.split(":")).filter((f) => f.length > 2).map((f) => [Number(f[2]), f[0]!] as const));
  return out.slice(0, limit).map(({ uid, ...p }) => ({ ...p, user: users.get(uid) ?? String(uid) }));
}
