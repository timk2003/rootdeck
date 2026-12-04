"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { GENERAL_MEMORY_BANK, type ComponentStatus, type Project } from "@rootdeck/shared";
import { Button, ComponentBadge, Dialog, Empty, ErrorNote, Field, Input, KV, Notice, PageHeader, Panel, Select, Textarea, useAction } from "@/components/ui";
import { ago, del, patch, post, put } from "@/lib/api";
import { useApi, useQueryParam } from "@/lib/hooks";

import { ProviderIcon } from "@/components/provider-icon";
import { WizardForm } from "@/components/wizard";

interface Provider {
  id: string;
  label: string;
  needsBaseUrl: boolean;
  needsKey: boolean;
  defaultModel: string | null;
}
interface MemoryStatus {
  components: ComponentStatus[];
  provider: { provider: string | null; model: string | null; baseUrl: string | null; hasKey: boolean; configured: boolean };
  providers: Provider[];
}
interface MemoryFact { id: string; text: string; context?: string; document_id?: string; fact_type?: string }
interface Bank { bank_id: string; name: string | null; fact_count: number; project: Project | null }
interface Operation { id: string; status: string; operation_type?: string; error_message?: string }

function ProviderPanel({ status, reload }: { status: MemoryStatus; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const current = status.provider;
  const label = status.providers.find(({ id }) => id === current.provider)?.label ?? current.provider;
  return (
    <Panel title="Inference provider" aside={<Button size="sm" onClick={() => { setOpen(true); setSaved(false); }}>{label ? "Configure" : "Choose provider"}</Button>}>
      <div className="flex items-center gap-3">
        <ProviderIcon id={current.provider ?? "hindsight"} size={40} />
        <div><p className="font-bold">{label ?? "No provider configured"}</p><p className="text-[13px] text-muted">{current.model ?? "Choose the model that processes project memory."}</p></div>
      </div>
      {saved ? <div className="mt-3"><Notice tone="ok">Memory provider saved.</Notice></div> : null}
      <Dialog open={open} onClose={() => setOpen(false)} title="Configure memory provider">
        {open ? <ProviderSetup status={status} onClose={() => setOpen(false)} onSaved={async () => { setOpen(false); setSaved(true); await reload(); }} /> : null}
      </Dialog>
    </Panel>
  );
}

function ProviderSetup({ status, onClose, onSaved }: { status: MemoryStatus; onClose: () => void; onSaved: () => Promise<void> }) {
  const [id, setId] = useState(status.provider.provider ?? status.providers[0]?.id ?? "");
  const provider = status.providers.find((option) => option.id === id);
  const same = id === status.provider.provider;
  const save = useAction(async (form: FormData) => {
    const text = (name: string) => String(form.get(name) ?? "").trim() || null;
    await put("/memory/provider", { provider: id, model: text("model"), baseUrl: text("base"), apiKey: text("key") });
    await onSaved();
  });
  return (
    <WizardForm onClose={onClose} onSubmit={save.run} submitLabel="Save and start Hindsight" busy={save.busy} nextBlocked={!provider} feedback={<ErrorNote error={save.error} />} steps={[
      { label: "Choose a provider", content: (
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Inference provider">
          {status.providers.map((option) => <label key={option.id} className="rd-option">
            <ProviderIcon id={option.id} size={29} />
            <span className="min-w-0 flex-1 text-[13px] font-bold">{option.label}</span>
            <input type="radio" name="provider" checked={id === option.id} onChange={() => { setId(option.id); save.setError(null); }} />
          </label>)}
        </div>
      ) },
      { label: "Model and access", content: <div key={id} className="space-y-3">
        <div className="flex items-center gap-2 font-bold"><ProviderIcon id={id} size={30} />{provider?.label}</div>
        <Field label="Model" hint={id === "openrouter" ? <>Use a model ID from <a href="https://openrouter.ai/models" target="_blank" rel="noreferrer" className="underline underline-offset-2">OpenRouter</a>. Create the API key under <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer" className="underline underline-offset-2">Settings → Keys</a>.</> : undefined}>
          <Input name="model" defaultValue={same ? status.provider.model ?? "" : ""} placeholder={provider?.defaultModel ?? undefined} maxLength={100} />
        </Field>
        {provider?.needsBaseUrl ? <Field label="Base URL" hint="Use an address reachable from the Hindsight container."><Input name="base" type="url" required defaultValue={same ? status.provider.baseUrl ?? "" : ""} /></Field> : null}
        {provider?.needsKey || provider?.needsBaseUrl ? <Field label="API key" hint={same && status.provider.hasKey ? "A key is saved. Leave empty to keep it." : undefined}><Input name="key" type="password" autoComplete="new-password" maxLength={500} required={provider?.needsKey && !(same && status.provider.hasKey)} /></Field> : null}
      </div> },
    ]} />
  );
}

function BankPanel({ bank }: { bank: string }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [results, setResults] = useState<MemoryFact[] | null>(null);
  const [offset, setOffset] = useState(0);
  const [operationsOpen, setOperationsOpen] = useState(false);
  const url = `/memory/banks/${encodeURIComponent(bank)}`;
  const facts = useApi<{ items: MemoryFact[]; total: number }>(`${url}/memories?limit=30&offset=${offset}`, { refreshMs: 30_000 });
  const operations = useApi<{ operations: Operation[] }>(operationsOpen ? `${url}/operations` : null, { refreshMs: 20_000 });
  const action = useAction(async (request: () => Promise<unknown>) => { await request(); await Promise.all([facts.reload(), operations.reload()]); });
  const search = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const query = new FormData(event.currentTarget).get("query");
    const result = await post<{ results: MemoryFact[] }>("/memory/search", { bank, query });
    setResults(result.results);
  });
  const retain = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const content = new FormData(form).get("content");
    await post("/memory/retain", { bank, content });
    form.reset();
    await facts.reload();
    return "Decision queued for extraction.";
  });
  const rows = results ?? facts.data?.items;
  return (
    <Panel title="Bank contents" aside={<a className="underline" href={`/api/v1${url}/export`} download>Export bank</a>}>
      <div className="space-y-4">
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void search.run(event)}>
          <div className="min-w-[220px] flex-1"><Field label="Recall from this bank"><Input name="query" type="search" maxLength={2000} required /></Field></div>
          <Button type="submit" busy={search.busy}>Search</Button>
          {results ? <Button type="button" onClick={() => setResults(null)}>Clear results</Button> : null}
        </form>
        <ErrorNote error={facts.error ?? search.error ?? action.error} />
        {rows?.length ? <ul className="divide-y divide-rule">
          {rows.map((fact) => (
            <li className="space-y-2 py-3" key={fact.id}>
              {edit === fact.id ? (
                <form className="space-y-2" onSubmit={(event) => {
                  event.preventDefault();
                  const text = new FormData(event.currentTarget).get("text");
                  void action.run(async () => { const updated = await patch<MemoryFact>(`${url}/memories/${encodeURIComponent(fact.id)}`, { text }); setResults((previous) => previous?.map((row) => row.id === fact.id ? { ...row, ...updated, text: String(text) } : row) ?? null); setEdit(null); });
                }}>
                  <Field label="Memory text"><Textarea name="text" defaultValue={fact.text} maxLength={20000} required /></Field>
                  <Button type="submit" busy={action.busy}>Save correction</Button> <Button type="button" onClick={() => setEdit(null)}>Cancel</Button>
                </form>
              ) : (
                <>
                  <p className="whitespace-pre-wrap break-words">{fact.text}</p>
                  <p className="text-muted">{fact.fact_type} {fact.context}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => setEdit(fact.id)}>Edit</Button>
                    {fact.document_id ? <Button size="sm" variant="danger" busy={action.busy} onClick={() => {
                      if (window.confirm("Remove the source document and every fact extracted from it?")) {
                        void action.run(async () => {
                          await del(`${url}/documents/${encodeURIComponent(fact.document_id!)}`);
                          setResults(null);
                        });
                      }
                    }}>Remove source document</Button> : null}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul> : rows ? <Empty title={results ? "No matching memories" : "No extracted memories"} /> : null}
        {!results && facts.data && facts.data.total > 30 ? <div className="flex gap-2"><Button disabled={offset === 0} onClick={() => setOffset(offset - 30)}>Previous</Button><Button disabled={offset + 30 >= facts.data.total} onClick={() => setOffset(offset + 30)}>Next</Button></div> : null}
        <form className="space-y-3 border-t border-rule pt-4" onSubmit={(event) => void retain.run(event)}>
          <Field label="Record a project decision"><Textarea name="content" maxLength={20000} required /></Field>
          <ErrorNote error={retain.error} />
          {retain.result ? <Notice tone="ok">{retain.result}</Notice> : null}
          <Button type="submit" busy={retain.busy}>Add to memory</Button>
        </form>
        <div className="space-y-2 border-t border-rule pt-4">
          <Button onClick={() => setOperationsOpen(!operationsOpen)}>{operationsOpen ? "Hide processing jobs" : "View processing jobs"}</Button>
          {operationsOpen ? <ErrorNote error={operations.error} /> : null}
          {operationsOpen && operations.data ? (
            <ul className="divide-y divide-rule">
              {!operations.data.operations.length ? <li className="py-2 text-muted">No processing jobs.</li> : null}
              {operations.data.operations.map((job) => (
                <li className="flex flex-wrap items-center justify-between gap-2 py-2" key={job.id}>
                  <span>{job.operation_type ?? "Memory job"} · {job.status} {job.error_message}</span>
                  {job.status === "failed" ? <Button size="sm" busy={action.busy} onClick={() => void action.run(() => post(`${url}/operations/${encodeURIComponent(job.id)}/retry`))}>Retry</Button> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

export default function MemoryPage() {
  const memory = useApi<MemoryStatus>("/memory/status", { refreshMs: 30_000 });
  const ready = memory.data?.components.some((component) => component.id === "memory-server" && component.state === "ok");
  const banks = useApi<{ banks: Bank[] }>(ready ? "/memory/banks" : null, { refreshMs: 30_000 });
  const projects = useApi<{ projects: Project[] }>("/projects");
  const preferences = useApi<{ text: string }>("/memory/preferences");
  const [bank, setBank] = useState("");
  const initialBank = useQueryParam("bank");
  const active = bank || (initialBank === GENERAL_MEMORY_BANK ? initialBank : "") || banks.data?.banks[0]?.bank_id || projects.data?.projects.find((project) => !project.memoryOptOut)?.memoryBank || "";
  const sync = useAction(async (install: boolean) => {
    const result = await post<{ defenseErrors?: string[] }>(install ? "/memory/install-hooks" : "/memory/sync");
    await memory.reload();
    if (result.defenseErrors?.length) throw new Error(result.defenseErrors.join("\n"));
    return install ? "Memory hooks installed. Review Codex hooks in the agent before trusting them." : "Project memory configuration synchronized.";
  });
  const savePreferences = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await put("/memory/preferences", { text: new FormData(event.currentTarget).get("preferences") });
    await preferences.reload();
    return "Shared agent preferences saved.";
  });
  return (
    <div className="space-y-4">
      <PageHeader
        title="Memory"
        description="Project knowledge shared by Claude Code and Codex through Hindsight."
        actions={<Link href="/memory/import/" className="inline-flex h-9 items-center rounded-[var(--radius-control)] border border-rule-strong bg-raised px-3.5 text-sm font-medium text-ink hover:bg-paper">Import memories</Link>}
      />
      <ErrorNote error={memory.error ?? banks.error ?? projects.error} />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Panel title="Hindsight status">
          <div className="space-y-3">
            <KV items={(memory.data?.components ?? []).map((component) => [component.name, <div key={component.id}><ComponentBadge state={component.state} /><p className="text-muted">{component.detail}</p></div>])} />
            <ErrorNote error={sync.error} />
            {sync.result ? <Notice tone="ok">{sync.result}</Notice> : null}
            {ready ? <div className="flex flex-wrap gap-2"><Button busy={sync.busy} onClick={() => void sync.run(true)}>Install agent hooks</Button><Button busy={sync.busy} onClick={() => void sync.run(false)}>Sync project banks</Button></div> : null}
          </div>
        </Panel>
        {memory.data ? <ProviderPanel status={memory.data} reload={memory.reload} /> : null}
      </div>
      {ready ? (
        <div className="space-y-3">
          <Field label="Memory bank">
            <Select value={active} onChange={(event) => setBank(event.target.value)}>
              {!active ? <option value="">Select a bank</option> : null}
              {initialBank === GENERAL_MEMORY_BANK && !banks.data?.banks.some((item) => item.bank_id === GENERAL_MEMORY_BANK) ? <option value={GENERAL_MEMORY_BANK}>General memories</option> : null}
              {banks.data?.banks.map((item) => <option key={item.bank_id} value={item.bank_id}>{item.bank_id === GENERAL_MEMORY_BANK ? "General memories" : item.project?.name ?? item.name ?? item.bank_id} · {item.fact_count} facts {item.project ? `· ${ago(item.project.createdAt)}` : ""}</option>)}
              {projects.data?.projects.filter((project) => !project.memoryOptOut && !banks.data?.banks.some((item) => item.bank_id === project.memoryBank)).map((project) => <option key={project.id} value={project.memoryBank}>{project.name}</option>)}
            </Select>
          </Field>
          {active ? <BankPanel key={active} bank={active} /> : <Empty title="No memory banks yet">Register a project to give its agents a shared bank.</Empty>}
        </div>
      ) : null}
      {preferences.data ? <Panel title="Shared engineering preferences">
        <form className="space-y-3" onSubmit={(event) => void savePreferences.run(event)}>
          <Field label="Instructions applied to both agents"><Textarea name="preferences" defaultValue={preferences.data.text} maxLength={20000} /></Field>
          <ErrorNote error={savePreferences.error} />
          {savePreferences.result ? <Notice tone="ok">{savePreferences.result}</Notice> : null}
          <Button busy={savePreferences.busy} type="submit">Save preferences</Button>
        </form>
      </Panel> : <ErrorNote error={preferences.error} />}
    </div>
  );
}
