"use client";

import Link from "next/link";
import type { ActivityEvent, AgentSession, AgentUsageSummary, ComponentStatus, SystemSnapshot } from "@rootdeck/shared";
import { ago, until } from "@/lib/api";
import { useApi, useEvent } from "@/lib/hooks";
import { Button, ComponentBadge, cx, Empty, ErrorNote, Meter, Panel, Provenance, SessionState, Sparkline } from "@/components/ui";
import { AGENT_LABEL, sessionHref } from "@/components/sessions";

interface Overview {
  system: SystemSnapshot | null;
  components: ComponentStatus[];
  agents: { id: string; name: string; installed: boolean; version: string | null; auth: string }[];
  sessions: { total: number; byState: Record<string, number>; recent: AgentSession[] };
  usage: Record<string, AgentUsageSummary>;
  projects: number;
  backups: { id: string; name: string; last: { finishedAt: string | null } | null; running: boolean }[];
  activity: ActivityEvent[];
  release: { version: string; channel: string };
}

const pct = (used: number, total: number) => (total > 0 ? (100 * used) / total : null);

export default function OverviewPage() {
  const o = useApi<Overview>("/overview", { refreshMs: 30_000, refreshOn: ["sessions", "notifications"] });
  const hist = useApi<{ points: { cpu: number | null; mem: number }[] }>("/system/history?hours=6", { refreshMs: 60_000 });
  useEvent("system", (s: SystemSnapshot) => o.data && o.set({ ...o.data, system: s }));
  const d = o.data;

  if (o.error && !d) return <ErrorNote error={o.error} />;
  if (!d) return <div aria-busy className="h-64" />;

  const waiting = d.sessions.recent.filter((s) => s.state.state === "waiting-for-input");
  const broken = d.sessions.recent.filter((s) => s.state.state === "failed" || s.state.state === "disconnected");
  const setup = d.components.filter((c) => c.state !== "ok" && c.state !== "disabled");
  const s = d.system;
  const root = s?.disks.find((x) => x.mount === "/") ?? s?.disks[0];

  return (
    <div className="space-y-6">
      {/* attention queue: the first question is always "does anything need me?" */}
      <section aria-labelledby="attention">
        <h1 id="attention" className="mb-3 text-[22px] font-semibold tracking-[-0.01em]">
          {waiting.length ? `${waiting.length} ${waiting.length === 1 ? "session is" : "sessions are"} waiting for you` : broken.length ? "Some sessions stopped unexpectedly" : "Nothing is waiting for you"}
        </h1>
        <div className="space-y-2">
          {[...waiting, ...broken].map((x) => (
            <div key={x.id} className={cx("flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[var(--radius-panel)] border px-4 py-3", x.state.state === "waiting-for-input" ? "border-signal/50 bg-signal-soft" : "border-fail/40 bg-fail-soft")}>
              <SessionState {...x.state} />
              <div className="min-w-0 flex-1">
                <span className="font-semibold">{x.name}</span>
                <span className="ml-2 text-muted">{AGENT_LABEL[x.agent] ?? x.agent}</span>
                <p className="truncate text-[13px] text-muted">{x.state.reason}</p>
              </div>
              <Link href={sessionHref(x)}>
                <Button variant="primary" size="sm">
                  {x.state.state === "waiting-for-input" ? "Answer" : "Open"}
                </Button>
              </Link>
            </div>
          ))}
          {!waiting.length && !broken.length ? (
            <p className="text-muted">
              {d.sessions.byState.running ? `${d.sessions.byState.running} running. ` : ""}
              You will get a notification when an agent asks for input or permission.
            </p>
          ) : null}
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
        <Panel
          title="Sessions"
          aside={
            <Link href="/sessions/" className="hover:text-ink">
              All {d.sessions.total}
            </Link>
          }
          pad={false}
        >
          {d.sessions.recent.length ? (
            <ul className="divide-y divide-rule">
              {d.sessions.recent.map((x) => (
                <li key={x.id}>
                  <Link href={sessionHref(x)} className="grid grid-cols-[1fr_auto] items-center gap-x-3 px-4 py-2.5 hover:bg-raised">
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{x.name}</span>
                      <span className="block truncate text-[12.5px] text-muted">
                        {AGENT_LABEL[x.agent] ?? x.agent}
                        {x.branch ? ` on ${x.branch}` : ""}
                      </span>
                    </span>
                    <SessionState {...x.state} />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <div className="p-4">
              <Empty title="No sessions yet" action={<Link href="/sessions/?new=1"><Button size="sm">Start a session</Button></Link>}>
                Sessions keep running on the workstation when you close the browser or lose your connection.
              </Empty>
            </div>
          )}
        </Panel>

        <Panel title="Subscription limits" aside={<Link href="/usage/" className="hover:text-ink">Details</Link>}>
          <div className="space-y-5">
            {(["claude-code", "codex"] as const).map((agent) => {
              const u = d.usage[agent];
              if (!u) return null;
              return (
                <div key={agent} className="space-y-2.5">
                  <div className="flex items-baseline justify-between">
                    <span className="font-semibold">{AGENT_LABEL[agent]}</span>
                    <span className="text-[12.5px] text-muted">{u.plan.value ?? "plan unknown"}</span>
                  </div>
                  {u.rateLimits.length ? (
                    u.rateLimits.map((w) => (
                      <Meter
                        key={w.id}
                        value={w.usedPercent}
                        label={w.label}
                        sub={
                          <span className="flex flex-wrap justify-between gap-2">
                            <Provenance source="provider-reported" observedAt={w.observedAt} stale={w.stale} />
                            {w.resetsAt ? <span className="text-[12.5px] text-muted">resets {until(w.resetsAt)}</span> : null}
                          </span>
                        }
                      />
                    ))
                  ) : (
                    <p className="text-[13px] text-muted">{u.rateLimitsNote}</p>
                  )}
                </div>
              );
            })}
          </div>
        </Panel>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Panel title="Machine" aside={s ? <span>{s.hostname}</span> : null} className="lg:col-span-2">
          {s && s.platformSupported ? (
            <div className="grid gap-5 sm:grid-cols-3">
              <div className="space-y-2">
                <Meter value={s.cpu.usagePercent} label="CPU" thresholds={[85, 95]} />
                <Sparkline values={(hist.data?.points ?? []).map((p) => p.cpu)} max={100} className="text-muted" />
                <p className="text-[12.5px] text-muted">
                  load {s.cpu.load.map((l) => l.toFixed(2)).join(" ")} on {s.cpu.cores} cores
                </p>
              </div>
              <div className="space-y-2">
                <Meter value={pct(s.memory.usedBytes, s.memory.totalBytes)} label="Memory" thresholds={[85, 95]} />
                <Sparkline values={(hist.data?.points ?? []).map((p) => p.mem)} max={100} className="text-muted" />
                <p className="text-[12.5px] text-muted">swap {s.memory.swapTotalBytes ? `${Math.round(pct(s.memory.swapUsedBytes, s.memory.swapTotalBytes) ?? 0)}%` : "none"}</p>
              </div>
              <div className="space-y-2">
                <Meter value={root ? pct(root.usedBytes, root.totalBytes) : null} label={`Disk ${root?.mount ?? ""}`} thresholds={[80, 90]} />
                <p className="text-[12.5px] text-muted">up {Math.floor(s.uptimeSeconds / 86400)} d · {s.os}</p>
                <Provenance source="measured" observedAt={s.collectedAt} />
              </div>
            </div>
          ) : (
            <p className="text-muted">System metrics are collected on Linux hosts. This daemon runs on a platform without /proc.</p>
          )}
        </Panel>

        <Panel title="Health" aside={<Link href="/infrastructure/" className="hover:text-ink">Checks</Link>} pad={false}>
          <ul className="divide-y divide-rule">
            {(setup.length ? setup : d.components.slice(0, 6)).slice(0, 8).map((c) => (
              <li key={c.id} className="flex items-start justify-between gap-3 px-4 py-2">
                <span className="min-w-0">
                  <span className="block">{c.name}</span>
                  {c.remedy && c.state !== "ok" ? <span className="block truncate text-[12.5px] text-muted">{c.remedy}</span> : null}
                </span>
                <ComponentBadge state={c.state} />
              </li>
            ))}
          </ul>
          <div className="border-t border-rule px-4 py-2 text-[12.5px] text-muted">
            {setup.length ? `${setup.length} of ${d.components.length} checks need attention` : `All ${d.components.length} checks pass`} · version {d.release.version}
          </div>
        </Panel>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_1.35fr]">
        <Panel title="Backups" aside={<Link href="/backups/" className="hover:text-ink">Manage</Link>}>
          {d.backups.length ? (
            <ul className="space-y-2">
              {d.backups.map((b) => {
                const age = b.last?.finishedAt ? Date.now() - Date.parse(b.last.finishedAt) : Infinity;
                return (
                  <li key={b.id} className="flex justify-between gap-3">
                    <span>{b.name}</span>
                    <span className={cx("text-[13px]", b.running ? "text-info" : age > 36 * 3600_000 ? "text-signal" : "text-muted")}>{b.running ? "running now" : b.last ? `last ${ago(b.last.finishedAt)}` : "never ran"}</span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-muted">
              No backup destination yet. <Link className="underline" href="/backups/">Add one</Link> to protect repositories, memory and configuration.
            </p>
          )}
        </Panel>
        <Panel title="Recent activity" aside={<Link href="/activity/" className="hover:text-ink">All</Link>} pad={false}>
          <ul className="divide-y divide-rule">
            {d.activity.slice(0, 7).map((a) => (
              <li key={a.id} className="flex items-baseline justify-between gap-3 px-4 py-2">
                <span className={cx("min-w-0 truncate", a.severity === "error" && "text-fail", a.severity === "warning" && "text-signal")}>{a.title}</span>
                <time className="flex-none text-[12.5px] text-faint">{ago(a.at)}</time>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}
