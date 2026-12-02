import { readdir, readFile } from "node:fs/promises";

interface ProcInfo {
  pid: number;
  ppid: number;
  rss: number;
  ticks: number;
}

/** Snapshot of all processes (Linux). Returns an empty map elsewhere. */
export async function procTable(): Promise<Map<number, ProcInfo>> {
  const out = new Map<number, ProcInfo>();
  if (process.platform !== "linux") return out;
  let dirs: string[] = [];
  try {
    dirs = await readdir("/proc");
  } catch {
    return out;
  }
  await Promise.all(
    dirs
      .filter((d) => /^\d+$/.test(d))
      .map(async (d) => {
        try {
          const stat = await readFile(`/proc/${d}/stat`, "utf8");
          const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          out.set(Number(d), { pid: Number(d), ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), rss: Number(f[21]) * 4096 });
        } catch {
          /* exited */
        }
      }),
  );
  return out;
}

/** Sum RSS and CPU ticks of a process and all its descendants. */
export function treeUsage(table: Map<number, ProcInfo>, root: number): { rss: number; ticks: number } | null {
  if (!table.has(root)) return null;
  const children = new Map<number, number[]>();
  for (const p of table.values()) {
    const arr = children.get(p.ppid) ?? [];
    arr.push(p.pid);
    children.set(p.ppid, arr);
  }
  let rss = 0;
  let ticks = 0;
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const p = table.get(pid);
    if (p) {
      rss += p.rss;
      ticks += p.ticks;
    }
    stack.push(...(children.get(pid) ?? []));
  }
  return { rss, ticks };
}

/** Tracks CPU tick deltas per root pid between calls to produce a percentage. */
export class CpuTracker {
  private prev = new Map<number, { ticks: number; t: number }>();
  percent(pid: number, ticks: number): number | null {
    const now = Date.now();
    const p = this.prev.get(pid);
    this.prev.set(pid, { ticks, t: now });
    if (!p || now - p.t < 500) return null;
    return Math.max(0, ((ticks - p.ticks) / 100 / ((now - p.t) / 1000)) * 100);
  }
}
