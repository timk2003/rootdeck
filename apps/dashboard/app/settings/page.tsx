"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { AgentInfo, AgentSession, AgentUsageSummary, Config, McpIntegration } from "@rootdeck/shared";
import { Button, Code, ErrorNote, Field, Input, KV, Notice, PageHeader, Panel, Textarea, useAction } from "@/components/ui";
import { get, patch, post, put } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { sessionHref } from "@/components/sessions";
import { ModelPicker } from "@/components/model-picker";
import { GitHubPanel } from "@/components/github";
import { LimitMeters, useLimitRefresh } from "@/components/limits";
import { McpServersPanel } from "@/components/mcp-servers";

import { ProviderIcon } from "@/components/provider-icon";

interface Settings {
  config: Config;
  release: { version: string; channel: string };
  paths: Record<string, string>;
}
interface UpdateStatus {
  state: "unconfigured" | "up-to-date" | "available" | "error";
  current: string;
  latest?: string;
  url?: string;
  error?: string;
}
const splitLines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();

function AgentCard({ agent, settings, reload, usage, limitError }: { agent: AgentInfo; settings: Config["agents"][string] | undefined; reload: () => Promise<void>; usage?: AgentUsageSummary; limitError?: string }) {
  const router = useRouter();
  const [model, setModel] = useState(settings?.defaultModel ?? "");
  const action = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await put(`/agents/${agent.id}`, { enabled: form.has("enabled"), defaultModel: field(form, "model") || null });
    await put("/usage/settings", {
      agent: agent.id,
      planLabel: field(form, "plan") || null,
      subscriptionMonthlyUsd: field(form, "price") ? Number(field(form, "price")) : null,
    });
    await reload();
    return "Agent settings saved.";
  });
  const signIn = useAction(async () => {
    const { session } = await post<{ session: AgentSession }>(`/agents/${agent.id}/login`);
    router.push(sessionHref(session));
  });
  return (
    <Panel title={<span className="flex items-center gap-2"><ProviderIcon id={agent.id} size={29} />{agent.name}</span>} aside={agent.version}>
      <form className="space-y-3" onSubmit={(event) => void action.run(event)}>
        <KV items={[["Installation", agent.installed ? agent.binary : "Unavailable"], ["Sign-in", agent.auth], ["Memory hooks", agent.memoryIntegration]]} />
        {usage ? <LimitMeters windows={usage.rateLimits} note={usage.rateLimitsNote} error={limitError} /> : null}
        {agent.authDetail ? <p className="text-muted">{agent.authDetail}</p> : null}
        <Field label="Default model" hint="Used for new sessions unless a session picks its own model."><ModelPicker agent={agent.id} name="model" value={model} onChange={setModel} /></Field>
        <Field label="Subscription label"><Input name="plan" defaultValue={settings?.planLabel ?? ""} maxLength={60} /></Field>
        <Field label="Monthly subscription cost (USD)"><Input name="price" type="number" step="0.01" min={0} defaultValue={settings?.subscriptionMonthlyUsd ?? ""} /></Field>
        <label className="flex items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={settings?.enabled ?? true} /> Allow new agent sessions</label>
        <ErrorNote error={action.error ?? signIn.error} />
        {action.result ? <Notice tone="ok">{action.result}</Notice> : null}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" busy={action.busy}>Save agent settings</Button>
          {agent.installed ? <Button type="button" busy={signIn.busy} onClick={() => void signIn.run()}>Open account sign-in</Button> : null}
        </div>
      </form>
    </Panel>
  );
}

export default function SettingsPage() {
  const settings = useApi<Settings>("/settings");
  const agents = useApi<{ agents: AgentInfo[] }>("/agents");
  const usage = useApi<{ summaries: Record<string, AgentUsageSummary> }>("/usage");
  const limits = useLimitRefresh(["claude-code", "codex"], usage.reload);
  const integrations = useApi<{ integrations: McpIntegration[] }>("/mcp");
  const [updates, setUpdates] = useState<UpdateStatus | null>(null);
  const check = useAction(async () => setUpdates(await get("/update")));
  const save = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await patch("/settings", {
      workspaceRoots: splitLines(field(form, "roots")),
      auth: { terminalEnabled: form.has("terminal"), allowedTailscaleLogins: splitLines(field(form, "tailnet")) },
      metrics: { intervalSeconds: Number(field(form, "interval")), retentionHours: Number(field(form, "history")) },
      memory: { enabled: form.has("memory") },
      updates: { channel: field(form, "channel") },
      backup: { includeProjects: form.has("projects"), includeAgentContexts: form.has("context") },
    });
    await settings.reload();
    return "Settings saved.";
  });
  const password = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const next = form.get("next");
    if (next !== form.get("repeat")) throw new Error("The new passwords differ.");
    await post("/auth/password", { current: form.get("current"), next });
    formElement.reset();
    window.location.reload();
  });
  const integration = useAction(async (id: string, enabled: boolean) => {
    await post(`/mcp/${id}/${enabled ? "enable" : "disable"}`);
    await integrations.reload();
  });
  const config = settings.data?.config;
  return (
    <div className="space-y-4">
      <PageHeader title="Settings" />
      <ErrorNote error={settings.error ?? agents.error} />
      {config ? <div id="agents" className="grid scroll-mt-24 gap-4 lg:grid-cols-2">{agents.data?.agents.map((agent) => <AgentCard key={agent.id} agent={agent} settings={config.agents[agent.id]} reload={settings.reload} usage={usage.data?.summaries[agent.id]} limitError={limits.errors[agent.id as "claude-code" | "codex"]} />)}</div> : null}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {config ? (
          <Panel title="Workstation">
            <form className="space-y-3" onSubmit={(event) => void save.run(event)}>
              <Field label="Workspace roots" hint="One absolute path per line."><Textarea name="roots" required defaultValue={config.workspaceRoots.join("\n")} /></Field>
              <Field label="Tailnet identity allowlist" hint="One Tailscale login per line. An empty list allows every tailnet identity with the dashboard password."><Textarea name="tailnet" defaultValue={config.auth.allowedTailscaleLogins.join("\n")} /></Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Metrics interval (seconds)"><Input name="interval" type="number" min={5} max={300} defaultValue={config.metrics.intervalSeconds} required /></Field>
                <Field label="Metrics retention (hours)"><Input name="history" type="number" min={1} max={2160} defaultValue={config.metrics.retentionHours} required /></Field>
              </div>
              <p className="text-muted">Restart the management daemon to apply changes to metrics collection.</p>
              <label className="flex items-center gap-2"><input type="checkbox" name="terminal" defaultChecked={config.auth.terminalEnabled} /> Browser terminal</label>
              <label className="flex items-center gap-2"><input type="checkbox" name="memory" defaultChecked={config.memory.enabled} /> Agent memory integration</label>
              <label className="flex items-center gap-2"><input type="checkbox" name="projects" defaultChecked={config.backup.includeProjects} /> Include project files in backups</label>
              <label className="flex items-start gap-2"><input type="checkbox" name="context" defaultChecked={config.backup.includeAgentContexts} /> Include agent transcripts in encrypted backups. Transcripts may contain credentials or private data entered in prompts.</label>
              <Field label="Update channel"><select name="channel" className="rounded border border-rule bg-raised px-3 py-2" defaultValue={config.updates.channel}><option value="stable">Stable</option><option value="experimental">Experimental</option></select></Field>
              <ErrorNote error={save.error} />
              {save.result ? <Notice tone="ok">{save.result}</Notice> : null}
              <Button type="submit" busy={save.busy}>Save workstation settings</Button>
            </form>
          </Panel>
        ) : null}
        <div className="space-y-4">
          <div id="github" className="scroll-mt-24"><GitHubPanel /></div>
          <Panel title="Dashboard password">
            <form className="space-y-3" onSubmit={(event) => void password.run(event)}>
              <Field label="Current password"><Input name="current" type="password" autoComplete="current-password" required /></Field>
              <Field label="New password"><Input name="next" type="password" autoComplete="new-password" minLength={12} required /></Field>
              <Field label="Repeat new password"><Input name="repeat" type="password" autoComplete="new-password" minLength={12} required /></Field>
              <ErrorNote error={password.error} />
              <Button busy={password.busy} type="submit">Change password and sign out</Button>
            </form>
          </Panel>
          <Panel title="Rootdeck release" aside={settings.data?.release.version}>
            <div className="space-y-3">
              {settings.data ? <KV items={Object.entries(settings.data.paths)} /> : null}
              <Button busy={check.busy} onClick={() => void check.run()}>Check for updates</Button>
              <ErrorNote error={check.error} />
              {updates ? <p className="text-muted" role="status">{updates.state === "available" ? `Version ${updates.latest} is available.` : updates.state === "up-to-date" ? "This release is up to date." : updates.state === "unconfigured" ? "This source installation has no release feed." : updates.error}</p> : null}
              <p>Install a release on the server with <Code>sudo rootdeck update</Code>.</p>
              <p>Update both coding agents with <Code>sudo rootdeck agents update</Code>.</p>
            </div>
          </Panel>
        </div>
      </div>
      <Panel title="MCP integrations">
        <ErrorNote error={integrations.error ?? integration.error} />
        <ul className="divide-y divide-rule">
          {integrations.data?.integrations.map((item) => (
            <li className="flex flex-wrap items-start justify-between gap-3 py-3" key={item.id}>
              <div className="flex items-start gap-2.5"><ProviderIcon id={item.id} size={30} /><div><p className="font-bold">{item.name}</p><p className="text-muted">{item.description}</p>{item.requiresCredentials.length ? <p className="text-muted">Requires {item.requiresCredentials.join(", ")}</p> : null}</div></div>
              <Button busy={integration.busy} onClick={() => { if (item.enabled || window.confirm(`Enable ${item.name} for the workstation's agents?`)) void integration.run(item.id, !item.enabled); }}>{item.enabled ? "Disable" : "Enable"}</Button>
            </li>
          ))}
        </ul>
      </Panel>
      <McpServersPanel onChange={integrations.reload} />
    </div>
  );
}
