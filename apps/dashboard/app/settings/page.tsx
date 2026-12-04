"use client";

import { useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, Boxes, ChevronDown, ChevronRight, Cpu, Plug, ShieldCheck, TerminalSquare } from "lucide-react";
import type { AgentInfo, AgentSession, Config, McpIntegration } from "@rootdeck/shared";
import { Button, Code, ErrorNote, Field, Input, KV, Notice, PageHeader, Panel, Select, Textarea, useAction } from "@/components/ui";
import { get, patch, post, put } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { sessionHref } from "@/components/sessions";
import { ModelPicker } from "@/components/model-picker";
import { GitHubPanel } from "@/components/github";
import { McpServersPanel } from "@/components/mcp-servers";
import { ProviderIcon } from "@/components/provider-icon";

interface Settings {
  config: Config;
  release: { version: string; channel: string };
  paths: Record<string, string>;
}

interface UpdateStatus {
  state: "unconfigured" | "up-to-date" | "available" | "error";
  latest?: string;
  error?: string;
}

const sections = [
  { id: "agents", label: "Agents", icon: TerminalSquare, detail: "Accounts, default models and subscriptions" },
  { id: "integrations", label: "Integrations", icon: Plug, detail: "GitHub, MCP servers and catalog" },
  { id: "workstation", label: "Workstation", icon: Cpu, detail: "Workspace, telemetry and backup settings" },
  { id: "access", label: "Access & security", icon: ShieldCheck, detail: "Dashboard password and Tailnet access" },
  { id: "updates", label: "Updates", icon: Boxes, detail: "Installed version, channel and paths" },
] as const;

type SettingsChanges = {
  [K in "auth" | "backup" | "memory" | "metrics" | "updates"]?: Partial<Config[K]>;
} & Pick<Partial<Config>, "workspaceRoots">;

const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const lines = (form: FormData, key: string) => field(form, key).split("\n").map((line) => line.trim()).filter(Boolean);

function subscribeToSection(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

function getSection() {
  const hash = window.location.hash.slice(1);
  if (hash === "github") return "integrations";
  return sections.find(({ id }) => id === hash)?.id ?? "agents";
}

export default function SettingsPage() {
  const section = useSyncExternalStore(subscribeToSection, getSection, () => "agents" as const);
  const settings = useApi<Settings>("/settings");
  const config = settings.data?.config;
  const active = sections.find(({ id }) => id === section)!;
  const saveConfig = async (changes: SettingsChanges) => {
    const { config } = await patch<{ config: Config }>("/settings", changes);
    if (settings.data) settings.set({ ...settings.data, config });
  };

  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid items-start gap-4 lg:grid-cols-[210px_minmax(0,1fr)] xl:grid-cols-[225px_minmax(0,1fr)] xl:gap-6">
        <nav aria-label="Settings sections" className="rd-settings-nav rd-panel grid grid-cols-2 gap-1 p-2 sm:grid-cols-3 lg:sticky lg:top-23 lg:grid-cols-1">
          {sections.map(({ id, label, icon: Icon }) => (
            <a key={id} href={`#${id}`} aria-current={section === id ? "page" : undefined} className="flex min-h-11 items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] leading-tight font-semibold text-muted hover:bg-raised hover:text-ink sm:text-sm">
              <Icon size={16} className="shrink-0" strokeWidth={1.8} aria-hidden />
              <span className="min-w-0 flex-1">{label}</span>
              <ChevronRight size={14} className="hidden shrink-0 text-faint lg:block" aria-hidden />
            </a>
          ))}
        </nav>

        <section aria-labelledby="settings-section" className="min-w-0 space-y-4">
          <div className="flex items-center gap-3">
            <span className="rd-icon-tile size-10"><active.icon size={19} aria-hidden /></span>
            <div className="min-w-0">
              <h2 id="settings-section" className="text-[23px] leading-tight font-bold tracking-tight">{active.label}</h2>
              <p className="text-sm text-muted">{active.detail}</p>
            </div>
            {section === "agents" ? <Link href="/usage/" className="ml-auto inline-flex shrink-0 items-center gap-1 font-semibold text-ok">AI usage <ArrowUpRight size={15} aria-hidden /></Link> : null}
          </div>
          <ErrorNote error={settings.error} />
          {section === "integrations" ? <Integrations /> : null}
          {section === "agents" && config ? <AgentSettings config={config.agents} reload={settings.reload} /> : null}
          {section === "workstation" && config ? <WorkstationSettings config={config} save={saveConfig} /> : null}
          {section === "access" && config ? <AccessSettings auth={config.auth} save={saveConfig} /> : null}
          {section === "updates" && settings.data ? <ReleaseSettings settings={settings.data} save={saveConfig} /> : null}
          {section !== "integrations" && !settings.data && settings.loading ? <div className="rd-skeleton h-32 rounded-[var(--radius-panel)]" role="status" aria-label="Loading settings" /> : null}
        </section>
      </div>
    </>
  );
}

function AgentSettings({ config, reload }: { config: Config["agents"]; reload: () => Promise<void> }) {
  const agents = useApi<{ agents: AgentInfo[] }>("/agents");
  return (
    <>
      <ErrorNote error={agents.error} />
      {agents.loading && !agents.data ? <div className="rd-skeleton h-28 rounded-[var(--radius-panel)]" role="status" aria-label="Loading agents" /> : null}
      {agents.data?.agents.map((agent) => <AgentCard key={agent.id} agent={agent} settings={config[agent.id]} reload={reload} />)}
    </>
  );
}

function AgentCard({ agent, settings, reload }: { agent: AgentInfo; settings: Config["agents"][string] | undefined; reload: () => Promise<void> }) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const connected = agent.auth === "authenticated";
  const signIn = useAction(async () => {
    const { session } = await post<{ session: AgentSession }>(`/agents/${agent.id}/login`);
    router.push(sessionHref(session));
  });

  return (
    <Panel>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <ProviderIcon id={agent.id} size={43} />
          <div className="min-w-0">
            <h3 className="text-lg font-bold tracking-tight">{agent.name}</h3>
            <p className="text-[13px] text-muted">{agent.version ?? "No installed version"}{settings?.enabled === false ? " · New sessions disabled" : ""}</p>
          </div>
        </div>
        <span className={`rounded-md px-2.5 py-1 text-[12px] font-semibold ${connected ? "bg-ok-soft text-ok" : agent.installed ? "bg-signal-soft text-signal" : "bg-paper text-muted"}`}>{connected ? "Connected" : !agent.installed ? "Unavailable" : agent.auth === "unauthenticated" ? "Sign-in required" : "Account status unknown"}</span>
      </div>

      <div className="my-4 grid grid-cols-2 gap-3 rounded-xl border border-rule bg-raised px-3 py-2.5 text-[13px]">
        <div><p className="text-muted">Default model</p><p className="font-semibold wrap-anywhere">{settings?.defaultModel || "Agent default"}</p></div>
        <div><p className="text-muted">Memory hooks</p><p className="font-semibold">{agent.memoryIntegration === "ok" ? "Connected" : agent.memoryIntegration === "disabled" ? "Disabled" : "Needs setup"}</p></div>
      </div>

      <ErrorNote error={signIn.error} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>Configuration <ChevronDown size={14} className={expanded ? "rotate-180" : undefined} aria-hidden /></Button>
        {agent.installed ? <Button size="sm" variant="ghost" busy={signIn.busy} onClick={() => void signIn.run()}>Open account sign-in <ArrowUpRight size={14} aria-hidden /></Button> : null}
      </div>
      {expanded ? <AgentForm agent={agent} settings={settings} reload={reload} /> : null}
    </Panel>
  );
}

function AgentForm({ agent, settings, reload }: { agent: AgentInfo; settings: Config["agents"][string] | undefined; reload: () => Promise<void> }) {
  const [model, setModel] = useState(settings?.defaultModel ?? "");
  const save = useAction(async (form: FormData) => {
    await put(`/agents/${agent.id}`, { enabled: form.has("enabled"), defaultModel: field(form, "model") || null });
    await put("/usage/settings", {
      agent: agent.id,
      planLabel: field(form, "plan") || null,
      subscriptionMonthlyUsd: field(form, "price") ? Number(field(form, "price")) : null,
    });
    await reload();
    return "Agent settings saved.";
  });
  return (
    <form className="mt-4 space-y-4 border-t border-rule pt-4" onSubmit={(event) => { event.preventDefault(); void save.run(new FormData(event.currentTarget)); }}>
      <KV items={[["Executable", agent.binary ?? "Unavailable"], ["Account", agent.authDetail ?? agent.auth]]} />
      <Field label="Default model" hint="Applies to new sessions unless a session chooses its own model."><ModelPicker agent={agent.id} name="model" value={model} onChange={setModel} /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Subscription label"><Input name="plan" defaultValue={settings?.planLabel ?? ""} maxLength={60} /></Field>
        <Field label="Monthly subscription cost (USD)"><Input name="price" type="number" step="0.01" min={0} defaultValue={settings?.subscriptionMonthlyUsd ?? ""} /></Field>
      </div>
      <CheckRow name="enabled" title="Allow new agent sessions" checked={settings?.enabled ?? true} />
      <ErrorNote error={save.error} />
      {save.result && !save.error ? <Notice tone="ok">{save.result}</Notice> : null}
      <Button variant="primary" type="submit" busy={save.busy}>Save agent settings</Button>
    </form>
  );
}

function ConfigForm({ title, action, changes, children }: { title: string; action: (changes: SettingsChanges) => Promise<void>; changes: (data: FormData) => SettingsChanges; children: ReactNode }) {
  const save = useAction(async (form: FormData) => {
    await action(changes(form));
    return true;
  });
  return (
    <Panel title={title}>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save.run(new FormData(event.currentTarget)); }}>
        {children}
        <ErrorNote error={save.error} />
        {save.result && !save.error ? <Notice tone="ok">Settings saved.</Notice> : null}
        <div className="flex justify-end border-t border-rule pt-4"><Button type="submit" variant="primary" busy={save.busy}>Save changes</Button></div>
      </form>
    </Panel>
  );
}

function CheckRow({ name, title, checked, hint }: { name: string; title: string; checked: boolean; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4 rounded-lg border border-rule bg-raised px-3 py-2.5">
      <span className="min-w-0"><span className="block font-semibold">{title}</span>{hint ? <span className="block text-[13px] text-muted">{hint}</span> : null}</span>
      <input className="mt-1 size-4 shrink-0 accent-ok" type="checkbox" name={name} defaultChecked={checked} />
    </label>
  );
}

type SaveConfig = (changes: SettingsChanges) => Promise<void>;

function WorkstationSettings({ config, save }: { config: Config; save: SaveConfig }) {
  return (
    <>
      <ConfigForm title="Workspace directories" action={save} changes={(form) => ({ workspaceRoots: lines(form, "roots") })}>
        <Field label="Workspace roots" hint="Enter one absolute path per line."><Textarea className="min-h-20 font-mono" name="roots" required defaultValue={config.workspaceRoots.join("\n")} /></Field>
      </ConfigForm>
      <ConfigForm title="Metrics collection" action={save} changes={(form) => ({ metrics: { intervalSeconds: Number(field(form, "interval")), retentionHours: Number(field(form, "history")) } })}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Sampling interval (seconds)"><Input name="interval" type="number" min={5} max={300} defaultValue={config.metrics.intervalSeconds} required /></Field>
          <Field label="History retention (hours)"><Input name="history" type="number" min={1} max={2160} defaultValue={config.metrics.retentionHours} required /></Field>
        </div>
        <p className="text-sm text-muted">Changes take effect after the Rootdeck daemon restarts.</p>
      </ConfigForm>
      <ConfigForm title="Memory and backup contents" action={save} changes={(form) => ({
        memory: { enabled: form.has("memory") },
        backup: { includeProjects: form.has("projects"), includeAgentContexts: form.has("context") },
      })}>
        <CheckRow name="memory" title="Agent memory integration" checked={config.memory.enabled} />
        <CheckRow name="projects" title="Include project files in backups" checked={config.backup.includeProjects} />
        <CheckRow name="context" title="Include agent transcripts in encrypted backups" hint="Transcripts may contain credentials or private data entered in prompts." checked={config.backup.includeAgentContexts} />
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm font-semibold text-ok"><Link href="/memory/">Manage memory</Link><Link href="/backups/">Manage backup destinations</Link></div>
      </ConfigForm>
    </>
  );
}

function AccessSettings({ auth, save }: { auth: Config["auth"]; save: SaveConfig }) {
  const password = useAction(async (form: FormData) => {
    if (form.get("next") !== form.get("repeat")) throw new Error("The new passwords differ.");
    await post("/auth/password", { current: form.get("current"), next: form.get("next") });
    window.location.reload();
  });
  return (
    <>
      <ConfigForm title="Workstation access" action={save} changes={(form) => ({ auth: { allowedTailscaleLogins: lines(form, "tailnet"), terminalEnabled: form.has("terminal") } })}>
        <Field label="Tailnet identity allowlist" hint="Enter one Tailscale login per line. An empty list allows every tailnet identity with the dashboard password."><Textarea name="tailnet" defaultValue={auth.allowedTailscaleLogins.join("\n")} /></Field>
        <CheckRow name="terminal" title="Browser terminal" hint="Allow signed-in users to attach to sessions through the dashboard." checked={auth.terminalEnabled} />
      </ConfigForm>
      <Panel title="Dashboard password">
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void password.run(new FormData(event.currentTarget)); }}>
          <Field label="Current password"><Input name="current" type="password" autoComplete="current-password" required /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="New password"><Input name="next" type="password" autoComplete="new-password" minLength={12} required /></Field>
            <Field label="Repeat new password"><Input name="repeat" type="password" autoComplete="new-password" minLength={12} required /></Field>
          </div>
          <ErrorNote error={password.error} />
          <Button busy={password.busy} type="submit">Change password and sign out</Button>
        </form>
      </Panel>
    </>
  );
}

function ReleaseSettings({ settings, save }: { settings: Settings; save: SaveConfig }) {
  const check = useAction(() => get<UpdateStatus>("/update"));
  const status = check.result;
  return (
    <>
      <Panel title="Installed release" aside={settings.release.channel}>
        <div className="space-y-3">
          <p className="text-2xl font-bold tracking-tight">Rootdeck {settings.release.version}</p>
          <ErrorNote error={check.error} />
          {status && !check.error ? <p className="text-muted" role="status">{status.state === "available" ? `Version ${status.latest} is available.` : status.state === "up-to-date" ? "This release is up to date." : status.state === "unconfigured" ? "This source installation has no release feed." : status.error}</p> : null}
          <Button busy={check.busy} onClick={() => void check.run()}>Check for updates</Button>
          <p className="text-sm text-muted">Update Rootdeck with <Code>sudo rootdeck update</Code> and the coding agents with <Code>sudo rootdeck agents update</Code>.</p>
        </div>
      </Panel>
      <ConfigForm title="Release channel" action={save} changes={(form) => ({ updates: { channel: field(form, "channel") === "experimental" ? "experimental" : "stable" } })}>
        <Field label="Update channel"><Select name="channel" defaultValue={settings.config.updates.channel}><option value="stable">Stable</option><option value="experimental">Experimental</option></Select></Field>
      </ConfigForm>
      <Panel title="Installation paths"><KV items={Object.entries(settings.paths)} /></Panel>
    </>
  );
}

function Integrations() {
  const integrations = useApi<{ integrations: McpIntegration[] }>("/mcp");
  const change = useAction(async (item: McpIntegration) => {
    await post(`/mcp/${item.id}/${item.enabled ? "disable" : "enable"}`);
    await integrations.reload();
  });
  return (
    <>
      <div id="github" className="scroll-mt-24"><GitHubPanel /></div>
      <McpServersPanel onChange={integrations.reload} />
      <Panel title="MCP catalog">
        <ErrorNote error={integrations.error ?? change.error} />
        <ul className="-my-2 divide-y divide-rule">
          {integrations.data?.integrations.map((item) => (
            <li className="flex flex-wrap items-start justify-between gap-3 py-3" key={item.id}>
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <ProviderIcon id={item.id} size={32} />
                <div className="min-w-0"><p className="font-bold">{item.name}</p><p className="text-sm text-muted wrap-anywhere">{item.description}</p>{item.requiresCredentials.length ? <p className="text-xs text-muted">Requires {item.requiresCredentials.join(", ")}</p> : null}</div>
              </div>
              <Button size="sm" busy={change.busy} onClick={() => { if (item.enabled || window.confirm(`Enable ${item.name} for the workstation's agents?`)) void change.run(item); }}>{item.enabled ? "Disable" : "Enable"}</Button>
            </li>
          ))}
        </ul>
      </Panel>
    </>
  );
}
