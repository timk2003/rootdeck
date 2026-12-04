"use client";

import Link from "next/link";
import { Activity, Archive, ArrowRight, ArrowUpRight, CircleCheck, CircleHelp, FolderGit2, Plus, RefreshCw, ShieldCheck, TerminalSquare, TriangleAlert, type LucideIcon } from "lucide-react";
import type { ActivityEvent, AgentSession, AgentUsageSummary, ComponentStatus, SystemSnapshot } from "@rootdeck/shared";
import { ago } from "@/lib/api";
import { useApi, useEvent } from "@/lib/hooks";
import { Button, ComponentBadge, cx, ErrorNote, PageHeader, Panel, SessionState } from "@/components/ui";
import { AGENT_LABEL, sessionHref } from "@/components/sessions";
import { LimitMeters, useLimitRefresh } from "@/components/limits";
import { ProviderIcon } from "@/components/provider-icon";
import { Telemetry } from "@/components/telemetry";

const AGENTS = ["claude-code", "codex"] as const;

interface Overview {
  system: SystemSnapshot | null;
  components: ComponentStatus[];
  agents: { id: string; installed: boolean; auth: string }[];
  sessions: { total: number; byState: Record<string, number>; recent: AgentSession[] };
  usage: Partial<Record<typeof AGENTS[number], AgentUsageSummary>>;
  projects: number;
  backups: { id: string; name: string; last: { finishedAt: string | null } | null; running: boolean }[];
  activity: ActivityEvent[];
  release: { version: string; channel: string };
}

function DetailLink({ href, children }: { href: string; children: string }) {
  return <Link href={href} className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1 py-1 font-semibold text-muted hover:text-ink">{children}<ArrowUpRight size={14} aria-hidden /></Link>;
}

function SectionTitle({ icon: Icon, children }: { icon: LucideIcon; children: string }) {
  return <span className="inline-flex items-center gap-2"><Icon size={17} className="shrink-0 text-muted" aria-hidden />{children}</span>;
}

function SummaryCard({ icon: Icon, href, label, value, detail, highlight }: { icon: LucideIcon; href: string; label: string; value: number; detail: string; highlight?: boolean }) {
  return (
    <Link href={href} className={cx("rd-panel group block p-3.5 transition-colors hover:border-ok/55 sm:p-4.5", highlight && "rd-summary-primary")}>
      <div className="flex items-start justify-between gap-2">
        <span className={cx("grid size-8 shrink-0 place-items-center rounded-lg text-ink", highlight ? "bg-accent text-accent-ink" : "bg-paper")}><Icon size={17} strokeWidth={1.8} aria-hidden /></span>
        <ArrowUpRight size={15} className="mt-1 shrink-0 text-faint group-hover:text-ink" aria-hidden />
      </div>
      <p className="mt-2 text-sm leading-tight font-semibold">{label}</p>
      <p className="mt-1 text-[32px] leading-none font-bold tracking-[-.055em] sm:text-[38px]">{value}</p>
      <p className="mt-1.5 text-[12px] leading-tight text-muted">{detail}</p>
    </Link>
  );
}

function HealthPanel({ components, release }: { components: ComponentStatus[]; release: Overview["release"] }) {
  const attention = components.filter(({ state }) => state !== "ok" && state !== "disabled");
  const passing = components.filter(({ state }) => state === "ok");
  const ready = passing.length;
  const disabled = components.length - ready - attention.length;
  const counts = [
    { label: "Passing", color: "bg-ok", count: ready },
    { label: "Needs review", color: "bg-signal", count: attention.length },
    { label: "Disabled", color: "bg-rule-strong", count: disabled },
  ];
  return (
    <Panel title={<SectionTitle icon={ShieldCheck}>System health</SectionTitle>} aside={<DetailLink href="/infrastructure/#diagnostics">Diagnostics</DetailLink>} pad={false}>
      <div className="px-5 py-3.5">
        <p><strong className="text-[30px] leading-none tracking-tight">{ready}</strong><span className="ml-1.5 text-sm text-muted">of {components.length} checks passing</span></p>
        <div className="mt-3 flex h-2.5 gap-1" aria-hidden>
          {counts.filter(({ count }) => count > 0).map(({ label, color, count }) => <span key={label} className={cx("rounded-[3px]", color)} style={{ flex: count }} />)}
        </div>
        <div className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1">
          {counts.map(({ label, color, count }) => <span key={label} className="inline-flex items-center gap-1.5 text-xs text-muted"><span className={cx("size-2 shrink-0 rounded-[2px]", color)} aria-hidden />{count} {label.toLowerCase()}</span>)}
        </div>
      </div>
      <ul className="mx-5 divide-y divide-rule border-t border-rule">
        {[...attention, ...passing].slice(0, 4).map((component) => (
          <li key={component.id} className="flex items-center justify-between gap-3 py-2">
            <span className="flex min-w-0 items-center gap-2 text-[13px] font-semibold">
              <ProviderIcon id={component.id} size={26} />
              <span className="truncate" title={[component.name, component.remedy].filter(Boolean).join(" · ")}>{component.name}</span>
            </span>
            <span className="shrink-0"><ComponentBadge state={component.state} /></span>
          </li>
        ))}
      </ul>
      <p className="px-5 pt-1.5 pb-3.5 text-xs text-muted">Rootdeck {release.version} · {release.channel}</p>
    </Panel>
  );
}

function AttentionQueue({ queue, total }: { queue: AgentSession[]; total: number }) {
  return (
    <section aria-label="Session attention" className={cx("rounded-xl border px-4 py-3", total ? "border-signal/30 bg-signal-soft" : "border-rule bg-surface")}>
      <p className="flex items-center gap-2 text-sm font-bold">
        {total ? <TriangleAlert size={16} className="text-signal" aria-hidden /> : <CircleCheck size={16} className="text-ok" aria-hidden />}
        {total ? `${total} ${total === 1 ? "session needs" : "sessions need"} attention` : "No sessions need your attention"}
        {total > queue.length ? <span className="ml-auto"><DetailLink href="/sessions/">View all</DetailLink></span> : null}
      </p>
      {queue.length ? (
        <ul className="mt-2 divide-y divide-signal/15">
          {queue.map((session) => <li key={session.id}><SessionRow session={session} /></li>)}
        </ul>
      ) : null}
    </section>
  );
}

function SessionRow({ session }: { session: AgentSession }) {
  return (
    <Link href={sessionHref(session)} className="flex items-center gap-2.5 rounded-lg px-1 py-2.5 hover:bg-paper/65">
      <ProviderIcon id={session.agent} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-bold">{session.name}</span>
        <span className="block truncate text-xs text-muted">{[AGENT_LABEL[session.agent] ?? session.agent, session.branch].filter(Boolean).join(" · ")}</span>
      </span>
      <SessionState {...session.state} />
      <ArrowUpRight size={14} className="hidden shrink-0 text-faint sm:block" aria-hidden />
    </Link>
  );
}

export default function OverviewPage() {
  const overview = useApi<Overview>("/overview", { refreshMs: 30_000, refreshOn: ["sessions", "notifications", "activity"] });
  useEvent("system", (system: SystemSnapshot) => { if (overview.data) overview.set({ ...overview.data, system }); });
  const limits = useLimitRefresh(["claude-code", "codex"], overview.reload);
  const data = overview.data;
  const actions = <Link href="/sessions/?new=1" className="inline-flex min-h-10 items-center gap-2 rounded-[var(--radius-control)] bg-accent px-4 font-bold text-accent-ink hover:bg-accent/80"><Plus size={17} aria-hidden /> New session</Link>;

  if (!data) return (
    <div>
      <PageHeader title="Overview" actions={actions} />
      {overview.error ? <><ErrorNote error={overview.error} /><Button className="mt-3" onClick={() => void overview.reload()}>Try again</Button></> : (
        <div aria-busy="true" aria-label="Loading overview" className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{[1, 2, 3, 4].map((id) => <div key={id} className="rd-skeleton h-32 rounded-[var(--radius-panel)]" />)}</div>
          <div className="rd-skeleton h-72 rounded-[var(--radius-panel)]" />
        </div>
      )}
    </div>
  );

  const counts = data.sessions.byState;
  const attentionStates = ["waiting-for-input", "failed", "disconnected"];
  const queue = data.sessions.recent.filter((session) => attentionStates.includes(session.state.state));
  const pending = attentionStates.reduce((total, state) => total + (counts[state] ?? 0), 0);
  const signedIn = data.agents.filter((agent) => agent.installed && agent.auth === "authenticated").length;
  const lastBackup = data.backups.flatMap(({ last }) => last?.finishedAt ? [last.finishedAt] : []).sort().at(-1);

  return (
    <div className="space-y-4">
      <PageHeader title="Overview" description={data.system?.hostname ? `Workstation · ${data.system.hostname}` : "Your workstation, agents and projects in one place."} actions={actions} />
      <ErrorNote error={overview.error} />
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <SummaryCard icon={TerminalSquare} href="/sessions/" label="Active sessions" value={data.sessions.total} detail={`${counts.running ?? 0} running · ${counts["waiting-for-input"] ?? 0} waiting`} highlight />
        <SummaryCard icon={FolderGit2} href="/projects/" label="Projects" value={data.projects} detail={data.projects ? "Registered repositories" : "Add a repository"} />
        <SummaryCard icon={Activity} href="/settings/" label="Connected agents" value={signedIn} detail={`${data.agents.filter((agent) => agent.installed).length} installed`} />
        <SummaryCard icon={Archive} href="/backups/" label="Backup destinations" value={data.backups.length} detail={lastBackup ? `Last success ${ago(lastBackup)}` : data.backups.length ? "No successful run yet" : "Add a destination"} />
      </div>

      <AttentionQueue queue={queue} total={pending} />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <Telemetry snapshot={data.system} />
        <HealthPanel components={data.components} release={data.release} />
        <Panel title={<SectionTitle icon={TerminalSquare}>Recent sessions</SectionTitle>} aside={<DetailLink href="/sessions/">All sessions</DetailLink>}>
          {data.sessions.recent.length ? (
            <ul className="-my-3 divide-y divide-rule">{data.sessions.recent.map((session) => <li key={session.id}><SessionRow session={session} /></li>)}</ul>
          ) : (
            <div className="flex min-h-[145px] items-center gap-4 rounded-xl bg-raised p-4 sm:p-5">
              <ProviderIcon id="shell" size={44} />
              <div><p className="font-bold">No active sessions</p><p className="text-muted">Launch Claude Code, Codex or a terminal in your workspace.</p><Link className="mt-2 inline-flex items-center gap-1.5 font-bold text-ok" href="/sessions/?new=1">Start a session <ArrowRight size={14} aria-hidden /></Link></div>
            </div>
          )}
        </Panel>
        <Panel title="Subscription limits" aside={
          <>
            <button type="button" className="grid size-8 place-items-center rounded-md hover:bg-paper hover:text-ink disabled:opacity-50" aria-label="Refresh subscription limits" title="Refresh subscription limits" disabled={limits.busy} onClick={() => void limits.refresh(true)}><RefreshCw size={15} className={cx(limits.busy && "animate-spin")} aria-hidden /></button>
            <DetailLink href="/usage/">AI usage</DetailLink>
          </>
        }>
          <div className="space-y-4">
            {AGENTS.map((agent) => {
              const usage = data.usage[agent];
              const agentInfo = data.agents.find((item) => item.id === agent);
              return (
                <div key={agent} className="space-y-2.5 rounded-xl border border-rule bg-raised p-3.5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <ProviderIcon id={agent} size={30} />
                    <span className="font-bold">{AGENT_LABEL[agent]}</span>
                    {usage?.plan.value ? <span className="ml-auto text-xs text-muted">{usage.plan.value}</span> : null}
                  </div>
                  {agentInfo?.installed === false && !usage?.rateLimits.length ? <p className="text-[13px] text-muted">Agent unavailable on this workstation.</p> : (
                    <LimitMeters windows={usage?.rateLimits ?? []} note={usage?.rateLimitsNote} error={limits.errors[agent]} />
                  )}
                </div>
              );
            })}
          </div>
        </Panel>
        <Panel title={<SectionTitle icon={Activity}>Recent activity</SectionTitle>} aside={<DetailLink href="/activity/">Activity log</DetailLink>} pad={false}>
          {data.activity.length ? (
            <ul className="divide-y divide-rule">
              {data.activity.slice(0, 5).map((event) => (
                <li key={event.id} className="flex items-baseline justify-between gap-3 px-5 py-2.5">
                  <span className={cx("min-w-0 break-words", event.severity === "error" && "text-fail", event.severity === "warning" && "text-signal")}>{event.title}</span>
                  <time className="shrink-0 text-xs text-muted" dateTime={event.at}>{ago(event.at)}</time>
                </li>
              ))}
            </ul>
          ) : <p className="p-5 text-muted">Workstation events will appear here.</p>}
        </Panel>
        <Panel title={<SectionTitle icon={CircleHelp}>Workspace setup</SectionTitle>} pad={false}>
          <ul className="divide-y divide-rule px-5">
            {[
              { label: "Connect an agent", provider: "codex", href: "/settings/#agents", done: signedIn > 0 },
              { label: "Add a project", provider: "git", href: "/projects/?new=1", done: data.projects > 0 },
              { label: "Set up a backup", provider: "backup", href: "/backups/?new=1", done: Boolean(lastBackup) },
            ].map(({ label, provider, href, done }) => (
              <li key={label}>
                <Link href={href} className="flex items-center gap-2.5 rounded-lg py-3 font-semibold hover:bg-raised">
                  <ProviderIcon id={provider} size={28} /> {label}
                  {done ? <CircleCheck size={16} className="ml-auto text-ok" aria-label="Complete" /> : <ArrowRight size={15} className="ml-auto text-faint" aria-hidden />}
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}
