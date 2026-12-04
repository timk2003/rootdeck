"use client";

import { useId, useState } from "react";
import { Activity, Cpu, HardDrive, MemoryStick } from "lucide-react";
import type { MetricPoint, SystemSnapshot } from "@rootdeck/shared";
import { ago, bytes } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { cx } from "./ui";

const periodOptions = [1, 6, 24] as const;
const series = [
  { key: "cpu", label: "CPU", color: "#36e99a" },
  { key: "mem", label: "Memory", color: "#8cbbd0" },
] as const;

export const percentage = (used: number, total: number) => total > 0 ? 100 * used / total : null;
const displayPercent = (v: number | null | undefined) => v == null ? "–" : `${Math.round(v)}%`;
const formatTime = (time: number) => new Date(time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

export function Telemetry({ snapshot }: { snapshot: SystemSnapshot | null }) {
  const [hours, setHours] = useState<number>(6);
  const supported = snapshot?.platformSupported;
  return (
    <section className="rd-telemetry min-w-0 p-4 sm:p-6" aria-labelledby="telemetry-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-white/10 text-accent"><Activity size={18} aria-hidden /></span>
          <div className="min-w-0">
            <h2 id="telemetry-title" className="text-xl leading-tight font-bold tracking-tight">Workstation load</h2>
            <p className="truncate text-[13px] text-[#bacbd3]">{snapshot?.hostname ?? "System metrics"}{supported && snapshot ? ` · ${snapshot.cpu.cores} cores` : ""}</p>
          </div>
        </div>
        {supported ? (
          <div className="flex rounded-lg border border-white/15 bg-black/10 p-0.5" role="group" aria-label="Time range">
            {periodOptions.map((period) => <button key={period} aria-pressed={hours === period} onClick={() => setHours(period)} className={cx("min-h-8 rounded-md px-2.5 text-xs font-semibold", hours === period ? "bg-accent text-accent-ink" : "text-[#daeaef] hover:bg-white/10")}>{period}h</button>)}
          </div>
        ) : null}
      </div>
      {supported ? <LoadChart key={hours} hours={hours} /> : (
        <div className="rd-telemetry-empty my-4 grid min-h-[178px] content-center justify-items-center gap-1 rounded-xl p-4 text-center">
          <Activity size={25} className="mb-1 text-accent" aria-hidden />
          <p className="font-bold">{snapshot ? "Host metrics unavailable" : "Waiting for a system snapshot"}</p>
          <p className="text-[13px] text-[#bacbd3]">{snapshot ? "Rootdeck collects CPU, memory and disk metrics on Linux." : "Metrics appear after the daemon collects its first sample."}</p>
        </div>
      )}
      <ResourceReadings snapshot={supported ? snapshot : null} />
      {supported && snapshot ? <p className="mt-3 text-xs text-[#bacbd3]">Measured locally · {ago(snapshot.collectedAt)}</p> : null}
    </section>
  );
}

function ResourceReadings({ snapshot }: { snapshot: SystemSnapshot | null }) {
  const disk = snapshot?.disks.find((item) => item.mount === "/") ?? snapshot?.disks[0];
  const readings = [
    { label: "CPU", icon: Cpu, value: snapshot?.cpu.usagePercent, detail: snapshot ? `Load ${snapshot.cpu.load[0].toFixed(2)}` : null },
    { label: "Memory", icon: MemoryStick, value: snapshot ? percentage(snapshot.memory.usedBytes, snapshot.memory.totalBytes) : null, detail: snapshot ? `${bytes(snapshot.memory.usedBytes)} used` : null },
    { label: "Disk", icon: HardDrive, value: disk ? percentage(disk.usedBytes, disk.totalBytes) : null, detail: disk ? `${bytes(disk.availBytes)} free` : null },
  ];
  return (
    <dl className="grid grid-cols-3 divide-x divide-white/15 overflow-hidden rounded-xl border border-white/10 bg-white/5">
      {readings.map(({ label, icon: Icon, value, detail }) => (
        <div key={label} className="min-w-0 px-2.5 py-2.5 sm:px-4">
          <dt className="flex items-center gap-1.5 text-xs text-[#cddfe6]"><Icon size={14} className="hidden sm:block" aria-hidden />{label}</dt>
          <dd className="mt-0.5 text-xl leading-tight font-bold sm:text-2xl">{displayPercent(value)}</dd>
          {detail ? <dd className="mt-0.5 break-words text-[11px] text-[#bacbd3]">{detail}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

function LoadChart({ hours }: { hours: number }) {
  const history = useApi<{ points: MetricPoint[] }>(`/system/history?hours=${hours}`, { refreshMs: 60_000 });
  const [hover, setHover] = useState<number | null>(null);
  const fill = useId();
  const points = history.data?.points ?? [];
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last || first.t === last.t) {
    return <p className="rd-telemetry-empty my-4 grid min-h-[178px] place-items-center rounded-xl p-4 text-center text-[#d7e7ec]" role="status">{history.error ? "Could not load measurement history." : history.loading ? "Loading measurement history…" : "Waiting for more measurements in this range."}</p>;
  }

  const start = Date.parse(first.t);
  const end = Date.parse(last.t);
  const x = (time: string) => 600 * (Date.parse(time) - start) / (end - start);
  const y = (value: number) => 100 - Math.max(0, Math.min(100, value));
  const active = hover === null ? undefined : points[hover];
  const timeTicks = [start, start + (end - start) / 2, end];

  return (
    <div className="my-4 space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#cddfe6]">
        {series.map(({ key, label, color }) => <span key={key} className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ backgroundColor: color }} />{label}{active ? <b className="text-white">{displayPercent(active[key])}</b> : null}</span>)}
        {active ? <time className="ml-auto" dateTime={active.t}>{formatTime(Date.parse(active.t))}</time> : null}
        {history.error ? <span className="text-[#f6c982]">History refresh failed</span> : null}
      </div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        <div className="flex flex-col justify-between text-right font-mono text-[10px] leading-none text-[#bacbd3]" aria-hidden>{["100%", "75", "50", "25", "0"].map((tick) => <span key={tick}>{tick}</span>)}</div>
        <div className="rd-telemetry-chart" onPointerLeave={() => setHover(null)} onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const time = start + (event.clientX - box.left) / box.width * (end - start);
          let index = 0;
          while (index < points.length - 1 && Math.abs(Date.parse(points[index + 1]!.t) - time) <= Math.abs(Date.parse(points[index]!.t) - time)) index++;
          if (index !== hover) setHover(index);
        }}>
          <svg viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label={`CPU and memory utilization from ${new Date(start).toLocaleString()} to ${new Date(end).toLocaleString()}. Latest sample: CPU ${displayPercent(last.cpu)}, memory ${displayPercent(last.mem)}.`}>
            <defs><linearGradient id={fill} x2="0" y2="1"><stop stopColor="#8cbbd0" stopOpacity=".24" /><stop offset="100%" stopColor="#8cbbd0" stopOpacity="0" /></linearGradient></defs>
            {series.map(({ key, color }) => {
              const segments: { x: number; y: number }[][] = [[]];
              for (const point of points) {
                const value = point[key];
                const current = segments.at(-1)!;
                if (value !== null) current.push({ x: x(point.t), y: y(value) });
                else if (current.length) segments.push([]);
              }
              return segments.filter((items) => items.length).map((items) => {
                const line = items.map((item, index) => `${index === 0 ? "M" : "L"} ${item.x.toFixed(2)} ${item.y.toFixed(2)}`).join(" ");
                const from = items[0]!;
                return <g key={`${key}-${from.x}`}>
                  {key === "mem" ? <path d={`${line} V 100 H ${from.x} Z`} fill={`url(#${fill})`} /> : null}
                  {items.length > 1 ? <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" /> : <path d={`M ${from.x} ${from.y} h .01`} stroke={color} strokeWidth="4" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
                </g>;
              });
            })}
            {active ? <line x1={x(active.t)} x2={x(active.t)} y1="0" y2="100" stroke="#f1f8f8" strokeOpacity=".6" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" /> : null}
          </svg>
        </div>
        <div className="col-start-2 mt-1.5 flex justify-between font-mono text-[10px] text-[#bacbd3]" aria-hidden>{timeTicks.map((tick) => <span key={tick}>{formatTime(tick)}</span>)}</div>
      </div>
    </div>
  );
}
