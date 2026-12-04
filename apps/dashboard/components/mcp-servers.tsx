"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { McpServerEntry, McpServerStatus } from "@rootdeck/shared";
import { del, get, post } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { ProviderIcon } from "./provider-icon";
import { WizardForm } from "./wizard";
import { Button, Dialog, ErrorNote, Field, Input, Notice, Panel, Select, Textarea, cx, useAction } from "./ui";

type Agent = "claude-code" | "codex";
const AGENTS: [Agent, string][] = [["claude-code", "Claude Code"], ["codex", "Codex"]];

const STATUS: Record<McpServerStatus, [string, string]> = {
  connected: ["Connected", "text-ok"],
  configured: ["Configured", "text-ok"],
  failed: ["Failed", "text-fail"],
  "needs-auth": ["Needs sign-in", "text-signal"],
  pending: ["Pending approval", "text-signal"],
  disabled: ["Disabled", "text-muted"],
  unknown: ["Unknown", "text-muted"],
};

const GROUPS: [McpServerEntry["origin"], string, string][] = [
  ["custom", "Added servers", "Added here or by hand on the server. Available to every session of the selected agents."],
  ["catalog", "Catalog", "Enable or disable these under MCP integrations."],
  ["connector", "claude.ai connectors", "Come with the Claude account and reach Claude Code sessions only. Manage them in claude.ai under Settings → Connectors."],
];

/** Lines of `KEY=value` or `Header: value` into a record; blank lines are ignored. */
function pairs(text: string, sep: "=" | ":", what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(sep);
    if (i <= 0) throw new Error(`${what}: expected one "name${sep === "=" ? "=" : ": "}value" per line`);
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function ServerSetup({ onClose, onAdded }: { onClose: () => void; onAdded: () => Promise<void> }) {
  const [transport, setTransport] = useState<"stdio" | "http" | "sse">("stdio");
  const add = useAction(async (form: FormData) => {
    const text = (key: string) => String(form.get(key) ?? "").trim();
    const agents = AGENTS.map(([id]) => id).filter((id) => form.has(`agent-${id}`));
    if (!agents.length) throw new Error("Choose at least one agent.");
    const { result } = await post<{ result: Record<string, string> }>("/mcp/servers", {
      name: text("name"),
      transport,
      ...(transport === "stdio"
        ? { command: text("command"), args: text("args").split("\n").map((arg) => arg.trim()).filter(Boolean), env: pairs(text("env"), "=", "Environment") }
        : { url: text("url"), headers: pairs(text("headers"), ":", "Headers") }),
      agents,
    });
    await onAdded();
    return result;
  });

  if (add.result) {
    const result = add.result;
    const needsReview = Object.values(result).some((value) => value !== "configured");
    return (
      <div className="space-y-4">
        <Notice tone={needsReview ? "signal" : "ok"}>
          {AGENTS.filter(([id]) => result[id]).map(([id, label]) => <span key={id} className="block"><strong>{label}</strong> · {result[id]}</span>)}
        </Notice>
        <div className="flex justify-end"><Button onClick={onClose}>Close</Button></div>
      </div>
    );
  }

  return <WizardForm onClose={onClose} onSubmit={add.run} submitLabel="Add server" busy={add.busy} feedback={<ErrorNote error={add.error} />} steps={[
    { label: "Connection type", content: <>
      <Field label="Name" hint="Use letters, digits, hyphens and underscores.">
        <Input name="name" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,39}" autoComplete="off" />
      </Field>
      <Field label="Type">
        <Select value={transport} onChange={(event) => setTransport(event.target.value as typeof transport)}>
          <option value="stdio">Local command (stdio)</option>
          <option value="http">Remote URL (HTTP)</option>
          <option value="sse">Remote URL (SSE, Claude Code only)</option>
        </Select>
      </Field>
    </> },
    { label: "Connection details", content: transport === "stdio" ? <>
      <Field label="Command" hint="Runs as the workstation user, for example npx, uvx or an absolute path. Pin package versions."><Input name="command" required placeholder="npx" autoComplete="off" /></Field>
      <Field label="Arguments" hint="One per line."><Textarea name="args" className="min-h-20 font-mono text-[13px]" placeholder={"-y\n@scope/server@1.2.3"} /></Field>
      <Field label="Environment variables" hint="One KEY=value per line."><Textarea name="env" className="min-h-20 font-mono text-[13px]" placeholder="API_KEY=…" autoComplete="off" spellCheck={false} /></Field>
    </> : <>
      <Field label="URL"><Input name="url" type="url" required placeholder="https://example.com/mcp" autoComplete="off" /></Field>
      <Field label="Headers" hint={<>One <code>Name: value</code> per line. OAuth servers can also use Claude’s account connectors.</>}>
        <Textarea name="headers" className="min-h-20 font-mono text-[13px]" autoComplete="off" spellCheck={false} />
      </Field>
    </> },
    { label: "Choose agents", content: <>
      <div className="space-y-2">
        {AGENTS.map(([id, label]) => {
          const unsupported = transport === "sse" && id === "codex";
          return <label key={id} className="rd-option has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-70">
            <ProviderIcon id={id} />
            <span className="flex-1"><span className="block font-bold">{label}</span>{unsupported ? <span className="block text-xs text-muted">Supports stdio and HTTP</span> : null}</span>
            <input type="checkbox" name={`agent-${id}`} defaultChecked disabled={unsupported} />
          </label>;
        })}
      </div>
      <p className="text-[13px] text-muted">The selected agents save these settings in the workstation user’s configuration. Every session of those agents can use this server.</p>
    </> },
  ]} />;
}

function ServerRow({ server, onRemove, onSignIn, busy }: { server: McpServerEntry; onRemove: () => void; onSignIn: () => void; busy: boolean }) {
  const details = [server.envKeys.length ? `env: ${server.envKeys.join(", ")}` : "", server.headerKeys.length ? `headers: ${server.headerKeys.join(", ")}` : ""].filter(Boolean).join(" · ");
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 space-y-0.5">
        <p className="font-medium">{server.origin === "connector" ? server.name.replace(/^claude\.ai /, "") : server.name}</p>
        {server.target ? <p className="break-all font-mono text-xs text-muted">{server.target}</p> : null}
        {details ? <p className="text-[12.5px] text-muted">{details}</p> : null}
        <p className="flex flex-wrap gap-x-4 text-[12.5px]">
          {AGENTS.filter(([id]) => server.agents[id]).map(([id, label]) => {
            const s = server.agents[id]!;
            const [text, tone] = STATUS[s.status];
            return <span key={id} className="inline-flex items-center gap-1.5" title={s.detail}><ProviderIcon id={id} size={20} />{label} <span className={cx("font-medium", tone)}>{text}</span></span>;
          })}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {server.agents.codex?.status === "needs-auth" ? <Button size="sm" onClick={onSignIn}>Sign in for Codex</Button> : null}
        {server.removable ? <Button size="sm" variant="danger" busy={busy} onClick={onRemove}>Remove</Button> : null}
      </div>
    </li>
  );
}

/** Codex signs in to OAuth servers through a localhost callback, which a browser elsewhere cannot reach: the user pastes its address instead. */
function CodexSignIn({ name, onClose, onDone }: { name: string | null; onClose: () => void; onDone: () => Promise<void> }) {
  const [url, setUrl] = useState<string | null>(null);
  const start = useAction(async () => {
    setUrl(null);
    const r = await post<{ url: string }>(`/mcp/servers/${encodeURIComponent(name!)}/codex-login`);
    setUrl(r.url);
  });
  const finish = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const callbackUrl = String(new FormData(event.currentTarget).get("callback") ?? "").trim();
    const r = await post<{ ok: boolean; message: string }>(`/mcp/servers/${encodeURIComponent(name!)}/codex-login/complete`, { callbackUrl });
    if (!r.ok) throw new Error(r.message);
    await onDone();
    return r.message;
  });
  useEffect(() => {
    if (name) void start.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);
  const close = () => {
    if (name && !finish.result) void del(`/mcp/servers/${encodeURIComponent(name)}/codex-login`).catch(() => {});
    setUrl(null);
    start.setError(null);
    finish.setError(null);
    onClose();
  };
  return (
    <Dialog open={name !== null} onClose={close} title={`Sign in to ${name ?? ""} for Codex`}>
      {finish.result ? (
        <Notice tone="ok">{finish.result} Codex sessions can use {name} now.</Notice>
      ) : (
        <form className="space-y-3" onSubmit={(event) => void finish.run(event)}>
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              Open the sign-in page and allow access.{" "}
              {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="font-medium underline">Open sign-in page</a> : start.busy ? <span className="text-muted">Preparing link…</span> : null}
            </li>
            <li>The browser then opens an address starting with <code>http://127.0.0.1</code> that does not load. That is expected: the address points at the server.</li>
            <li>Copy that full address from the address bar and paste it here.</li>
          </ol>
          <Field label="Address after sign-in"><Input name="callback" required placeholder="http://127.0.0.1:…/callback?code=…" autoComplete="off" spellCheck={false} disabled={!url} /></Field>
          <ErrorNote error={start.error ?? finish.error} />
          {start.error || finish.error ? <Button type="button" onClick={() => { finish.setError(null); void start.run(); }}>Start again</Button> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={close}>Cancel</Button>
            <Button type="submit" variant="primary" busy={finish.busy} disabled={!url}>Finish sign-in</Button>
          </div>
        </form>
      )}
      {finish.result ? <div className="flex justify-end"><Button onClick={close}>Close</Button></div> : null}
    </Dialog>
  );
}

/** Every MCP server the agents load, with a form to add servers outside the catalog. */
export function McpServersPanel({ onChange }: { onChange?: () => Promise<void> }) {
  const servers = useApi<{ servers: McpServerEntry[] }>("/mcp/servers");
  const [adding, setAdding] = useState(false);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const refresh = useAction(async () => servers.set(await get<{ servers: McpServerEntry[] }>("/mcp/servers?refresh=1")));
  const remove = useAction(async (name: string) => {
    await del(`/mcp/servers/${encodeURIComponent(name)}`);
    await servers.reload();
    await onChange?.();
  });
  const list = servers.data?.servers ?? [];
  return (
    <Panel
      title="MCP servers"
      aside={
        <span className="flex gap-3">
          <button type="button" className="hover:text-ink disabled:opacity-50" disabled={refresh.busy || servers.loading} onClick={() => void refresh.run()}>{refresh.busy ? "Checking…" : "Check again"}</button>
          <button type="button" className="hover:text-ink" onClick={() => setAdding(true)}>Add server</button>
        </span>
      }
    >
      <ErrorNote error={servers.error ?? refresh.error ?? remove.error} />
      {!servers.data && servers.loading ? <p className="text-muted">Asking the agents for their servers. This takes a few seconds while Claude Code checks each connection.</p> : null}
      <div className="space-y-5">
        {GROUPS.map(([origin, title, hint]) => {
          const items = list.filter((s) => s.origin === origin);
          if (!items.length && origin !== "custom") return null;
          return (
            <section key={origin}>
              <h3 className="text-[13px] font-semibold">{title}</h3>
              <p className="text-[12.5px] text-muted">{hint}</p>
              {items.length ? (
                <ul className="divide-y divide-rule">
                  {items.map((s) => (
                    <ServerRow
                      key={s.name}
                      server={s}
                      busy={remove.busy}
                      onSignIn={() => setSigningIn(s.name)}
                      onRemove={() => { if (window.confirm(`Remove ${s.name} from ${AGENTS.filter(([id]) => s.agents[id]).map(([, l]) => l).join(" and ")}?`)) void remove.run(s.name); }}
                    />
                  ))}
                </ul>
              ) : servers.data ? <p className="py-3 text-muted">No servers added yet.</p> : null}
            </section>
          );
        })}
      </div>
      <CodexSignIn name={signingIn} onClose={() => setSigningIn(null)} onDone={async () => { await refresh.run(); }} />
      <Dialog open={adding} onClose={() => setAdding(false)} title="Add MCP server">
        {adding ? <ServerSetup onClose={() => setAdding(false)} onAdded={async () => { await servers.reload(); await onChange?.(); }} /> : null}
      </Dialog>
    </Panel>
  );
}
