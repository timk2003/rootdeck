"use client";

import { useEffect, useRef, useState } from "react";
import type { RateLimitWindow } from "@rootdeck/shared";
import { post, until } from "@/lib/api";
import { Meter, Provenance } from "./ui";

type Agent = "claude-code" | "codex";

/**
 * Ask the daemon to refresh subscription windows when the page opens. The
 * daemon skips agents whose data is recent (Codex: 5 min, Claude Code: 15 min),
 * so opening pages often does not add probes. `refresh(true)` forces one.
 */
export function useLimitRefresh(agents: Agent[], onDone: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<Agent, string>>>({});
  const done = useRef(onDone);
  done.current = onDone;
  const key = agents.join(",");

  const refresh = async (force = false) => {
    setBusy(true);
    try {
      const r = await post<{ results: Record<Agent, { refreshed: boolean; error: string | null }> }>("/usage/limits/refresh", { agents, force });
      setErrors(Object.fromEntries(Object.entries(r.results).filter(([, v]) => v.error).map(([k, v]) => [k, v.error!])));
      await done.current();
    } catch (e) {
      setErrors({ [agents[0]!]: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (document.visibilityState === "visible") void refresh(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return { refresh, busy, errors };
}

/** 5-hour and weekly meters for one agent. */
export function LimitMeters({ windows, note, error }: { windows: RateLimitWindow[]; note?: string; error?: string }) {
  return (
    <div className="space-y-3">
      {windows.length ? (
        windows.map((w) => (
          <Meter
            key={w.id}
            value={w.usedPercent}
            label={w.label}
            sub={
              <span className="flex flex-wrap justify-between gap-2 text-[12.5px] text-muted">
                <Provenance source="provider-reported" observedAt={w.observedAt} stale={w.stale} />
                {w.resetsAt ? <span>resets {until(w.resetsAt)}</span> : null}
              </span>
            }
          />
        ))
      ) : (
        <p className="text-[13px] text-muted">{note ?? "No limit data yet."}</p>
      )}
      {error ? <p className="text-[12.5px] text-fail">Could not refresh: {error}</p> : null}
    </div>
  );
}
