"use client";

import { useState } from "react";
import type { UsageDay } from "@rootdeck/shared";
import { tokens } from "@/lib/api";
import { Button, Panel } from "./ui";

const ranges = [7, 14, 30];

export function UsageChart({ days }: { days: UsageDay[] }) {
  const [range, setRange] = useState(14);
  const lastDate = days.reduce((latest, { date }) => date > latest ? date : latest, "");
  const end = Date.parse(`${lastDate}T00:00:00Z`);
  if (!Number.isFinite(end)) return null;

  const values = new Map<string, { input: number; output: number }>();
  for (const { date, tokens: usage } of days) {
    const current = values.get(date) ?? { input: 0, output: 0 };
    current.input += usage.input;
    current.output += usage.output;
    values.set(date, current);
  }
  const visible = Array.from({ length: range }, (_, index) => {
    const date = new Date(end - (range - index - 1) * 86_400_000).toISOString().slice(0, 10);
    return { date, ...values.get(date) };
  });
  const max = Math.max(1, ...visible.map(({ input, output }) => (input ?? 0) + (output ?? 0)));
  const total = visible.reduce((count, { input, output }) => count + (input ?? 0) + (output ?? 0), 0);
  return (
    <Panel title="Token activity" aside={<div className="flex gap-0.5" role="group" aria-label="Token history range">
      {ranges.map((days) => <Button key={days} size="sm" variant={days === range ? "primary" : "ghost"} aria-pressed={days === range} onClick={() => setRange(days)}>{days}d</Button>)}
    </div>}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p><strong className="text-3xl tracking-tight">{tokens(total)}</strong><span className="ml-1.5 text-muted">tokens across both agents</span></p>
        <div className="flex gap-3 text-xs text-muted"><span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px] bg-ok rd-chart-hatch" />Input</span><span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[2px] bg-accent" />Output</span></div>
      </div>
      <ol aria-label="Daily token counts" className="mt-4 grid h-36 items-end gap-[2px] border-b border-rule bg-[repeating-linear-gradient(to_top,var(--color-rule)_0_1px,transparent_1px_33.33%)] sm:gap-1" style={{ gridTemplateColumns: `repeat(${range}, minmax(0, 1fr))` }}>
        {visible.map(({ date, input, output }) => {
          const label = input === undefined || output === undefined ? `${date} · No indexed usage` : `${date} · ${tokens(input)} input · ${tokens(output)} output`;
          return (
            <li key={date} title={label} aria-label={label} className="flex h-full flex-col justify-end px-px sm:px-1">
              {output ? <span className="rounded-t-[3px] bg-accent" style={{ height: Math.max(1, output / max * 100) + "%" }} /> : null}
              {input ? <span className="rounded-t-[3px] bg-ok rd-chart-hatch" style={{ height: Math.max(1, input / max * 100) + "%" }} /> : null}
            </li>
          );
        })}
      </ol>
      <div className="mt-2 flex justify-between text-xs text-muted"><time>{visible[0]?.date}</time><time>{lastDate}</time></div>
    </Panel>
  );
}
