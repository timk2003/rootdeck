"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ArrowLeft, ArrowRight, FileText, FolderOpen } from "lucide-react";
import {
  claudeMemoryLocation, decodeClaudeFolder, GENERAL_MEMORY_BANK, isHomeFolder, isNotePath, isNoteSourceName, looksSecret,
  matchClaudeFolder, MAX_IMPORT_BATCH_BYTES, MAX_IMPORT_BATCH_FILES, MAX_NOTE_BYTES, parseClaudeMemory,
  type ComponentStatus, type DocumentImportResult, type NoteSource, type Project,
} from "@rootdeck/shared";
import { Button, Empty, ErrorNote, Notice, PageHeader, Panel, Select } from "@/components/ui";
import { ProviderIcon } from "@/components/provider-icon";
import { WizardProgress } from "@/components/wizard";
import { post } from "@/lib/api";
import { useApi } from "@/lib/hooks";

type Source = "claude" | NoteSource;
type Step = "files" | "assign" | "review" | "results";
const GLOBAL = "global";
const GENERAL = "general";
const STEPS = ["Choose files", "Choose destinations", "Review notes", "Import"];
const SOURCES: { id: Source; icon: string; label: string; detail: string }[] = [
  { id: "claude", icon: "claude-code", label: "Claude Code", detail: "Select the ~/.claude/projects folder to find saved project memories." },
  { id: "obsidian", icon: "obsidian", label: "Obsidian vault", detail: "Select the vault folder. Rootdeck reads its Markdown notes and keeps their folder paths." },
  { id: "notion", icon: "notion", label: "Notion export", detail: "Unzip a Markdown & CSV export and select its folder. Rootdeck reads the Markdown pages." },
  { id: "documents", icon: "documents", label: "Markdown and text", detail: "Select a folder or individual .md, .mdx, .markdown or .txt files, including AGENTS.md or CLAUDE.md." },
];

interface Note {
  name: string;
  title: string;
  content: string;
  blocked: string | null;
  selected: boolean;
}
interface Group { id: string; source: string; label: string; target: string; notes: Note[] }
interface GroupResult extends DocumentImportResult { id: string; label: string; target: string }
interface MemoryStatus { provider: { provider: string | null; model: string | null; configured: boolean }; components: ComponentStatus[] }

function location(file: File, source: Source) {
  const relative = file.webkitRelativePath;
  if (source === "claude") {
    const found = claudeMemoryLocation(relative);
    if (!found || !/^[\w.\- ]{1,200}$/.test(found.folder) || !/^[\w.\- ]+\.md$/i.test(found.file) || found.file.length > 200) return null;
    return { id: found.folder, source: found.folder, label: decodeClaudeFolder(found.folder), name: found.file };
  }
  const [first, ...rest] = (relative || file.name).split("/");
  const root = relative ? first! : "Selected files";
  const name = relative ? rest.join("/") : file.name;
  if (!isNoteSourceName(root) || !isNotePath(source, name)) return null;
  const label = rest.length > 1 ? `${root}/${rest[0]}` : root;
  return { id: label, source: root, label, name };
}

async function readFiles(files: FileList, source: Source, projects: Project[]) {
  const groups = new Map<string, Group>();
  const seen = new Set<string>();
  let ignored = 0;
  let unreadable = 0;
  for (const file of Array.from(files)) {
    const loc = location(file, source);
    if (!loc) { ignored++; continue; }
    const key = JSON.stringify([loc.source, loc.name]);
    if (seen.has(key)) { ignored++; continue; }
    seen.add(key);
    let note: Note = { name: loc.name, title: loc.name, content: "", blocked: null, selected: false };
    if (!file.size || file.size > MAX_NOTE_BYTES) note.blocked = file.size ? "Exceeds the 200 KB note limit" : "Empty file";
    else {
      try {
        const content = await file.text();
        const parsed = source === "claude" ? parseClaudeMemory(loc.name, content) : null;
        const blocked = looksSecret(content) ? "Contains a likely secret" : !(parsed?.body ?? content.trim()) ? "Empty note" : /\u0000/.test(content) ? "Contains binary data" : null;
        note = { ...note, title: parsed?.name ?? loc.name, content: blocked ? "" : content, blocked, selected: !blocked };
      } catch {
        unreadable++;
        note.blocked = "Could not read the file";
      }
    }
    const group = groups.get(loc.id);
    if (group) group.notes.push(note);
    else {
      const match = source === "claude" ? matchClaudeFolder(loc.source, projects)?.id : null;
      const target = match ?? (source === "claude" && isHomeFolder(loc.source) ? GLOBAL : "");
      groups.set(loc.id, { id: loc.id, label: loc.label, source: loc.source, target, notes: [note] });
    }
  }
  return { groups: [...groups.values()].sort((a, b) => a.label.localeCompare(b.label)), ignored, unreadable };
}

function batches(notes: Note[]) {
  const textEncoder = new TextEncoder();
  const result: Pick<Note, "name" | "content">[][] = [];
  let size = 0;
  for (const { name, content } of notes) {
    const doc = { name, content };
    const bytes = textEncoder.encode(JSON.stringify(doc)).length + 1;
    let batch = result.at(-1);
    if (!batch || batch.length >= MAX_IMPORT_BATCH_FILES || size + bytes > MAX_IMPORT_BATCH_BYTES) {
      batch = [];
      result.push(batch);
      size = 0;
    }
    batch.push(doc);
    size += bytes;
  }
  return result;
}

export default function MemoryImportPage() {
  const projects = useApi<{ projects: Project[] }>("/projects");
  const memory = useApi<MemoryStatus>("/memory/status");
  const folderInput = useRef<HTMLInputElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<Source>("claude");
  const [step, setStep] = useState<Step>("files");
  const [groups, setGroups] = useState<Group[]>([]);
  const [fileStats, setFileStats] = useState({ ignored: 0, unreadable: 0 });
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ resolved: 0, total: 0 });
  const [results, setResults] = useState<GroupResult[]>([]);
  const eligible = (projects.data?.projects ?? []).filter(({ memoryOptOut }) => !memoryOptOut);
  const targetName = (id: string) => id === GLOBAL ? "Global preferences" : id === GENERAL ? "General memories" : eligible.find((project) => project.id === id)?.name ?? "Unavailable project";
  const assigned = groups.filter((group) => group.target === GLOBAL || group.target === GENERAL || eligible.some(({ id }) => id === group.target));
  const jobs = assigned.map((group) => ({ group, notes: group.notes.filter(({ selected }) => selected) })).filter(({ notes }) => notes.length);
  const count = jobs.reduce((total, { notes }) => total + notes.length, 0);
  const usesHindsight = jobs.some(({ group }) => group.target !== GLOBAL);
  const provider = memory.data?.provider;
  const memoryDown = memory.data?.components.some(({ id, state }) => (id === "memory-server" || id === "memory") && state !== "ok");
  const canImport = count > 0 && (!usesHindsight || (provider?.configured && !memoryDown));
  const processed = results.reduce((total, result) => total + result.imported.length, 0);
  const skipped = results.reduce((total, result) => total + result.skipped.length, 0);
  const update = (id: string, change: (group: Group) => Group) => setGroups((previous) => previous.map((group) => group.id === id ? change(group) : group));

  async function pick(files: FileList | null) {
    if (!files?.length) return;
    setReading(true);
    setReadError(null);
    try {
      const result = await readFiles(files, source, eligible);
      if (!result.groups.length) throw new Error(source === "claude" ? "No Claude Code memories found. Select ~/.claude/projects or ~/.claude." : "No supported notes found. Select the folder that contains your Markdown or text files.");
      setGroups(result.groups);
      setFileStats({ ignored: result.ignored, unreadable: result.unreadable });
      setResults([]);
      setStep("assign");
    } catch (error) {
      setReadError(error as Error);
    } finally {
      setReading(false);
      if (folderInput.current) folderInput.current.value = "";
      if (filesInput.current) filesInput.current.value = "";
    }
  }

  async function runImport() {
    if (!canImport || busy) return;
    setBusy(true);
    setStep("results");
    setResults([]);
    setProgress({ resolved: 0, total: count });
    const output: GroupResult[] = [];
    try {
      for (const { group, notes } of jobs) {
        const result: GroupResult = { id: group.id, label: group.label, target: group.target, imported: [], skipped: [] };
        for (const documents of batches(notes)) {
          try {
            const response = source === "claude"
              ? await post<DocumentImportResult>("/memory/import-claude", {
                source: group.source, documents,
                target: group.target === GLOBAL || group.target === GENERAL ? { kind: group.target } : { kind: "project", projectId: group.target },
              })
              : await post<DocumentImportResult>("/memory/import-documents", { format: source, source: group.source, projectId: group.target === GENERAL ? null : group.target, documents });
            result.imported.push(...response.imported);
            result.skipped.push(...response.skipped);
            const resolved = new Set([...response.imported, ...response.skipped.map(({ name }) => name)]);
            update(group.id, (current) => ({ ...current, notes: current.notes.map((note) => resolved.has(note.name) ? { ...note, selected: false } : note) }));
            setProgress((previous) => ({ ...previous, resolved: previous.resolved + resolved.size }));
            if (response.error) {
              result.error = response.error;
              break;
            }
          } catch (error) {
            result.error = (error as Error).message;
            break;
          }
        }
        output.push(result);
        setResults([...output]);
      }
    } finally {
      setBusy(false);
    }
  }

  const destinations = <>
    <option value={GENERAL}>General memories</option>
    {source === "claude" ? <option value={GLOBAL}>Global preferences</option> : null}
    {eligible.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
  </>;

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Link href="/memory/" className="inline-flex items-center gap-1.5 font-semibold text-muted hover:text-ink"><ArrowLeft size={15} aria-hidden /> Memory</Link>
      <PageHeader title="Import memories" description="Select local notes, choose a memory destination and review what Rootdeck sends to Hindsight." />
      <WizardProgress steps={STEPS} step={["files", "assign", "review", "results"].indexOf(step)} />
      <ErrorNote error={projects.error ?? memory.error} />

      {step === "files" ? <Panel title="Choose a source">
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Memory source">
          {SOURCES.map(({ id, icon, label, detail }) => <label className="rd-option" key={id}>
            <ProviderIcon id={icon} />
            <span className="min-w-0 flex-1"><span className="block font-bold">{label}</span><span className="block text-xs text-muted">{detail}</span></span>
            <input type="radio" name="source" disabled={reading} checked={source === id} onChange={() => { setSource(id); setReadError(null); }} />
          </label>)}
        </div>
        <input ref={folderInput} type="file" multiple hidden {...{ webkitdirectory: "", directory: "" }} onChange={(event) => void pick(event.target.files)} />
        <input ref={filesInput} type="file" multiple hidden accept=".md,.mdx,.markdown,.txt" onChange={(event) => void pick(event.target.files)} />
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" busy={reading} disabled={!projects.data} onClick={() => folderInput.current?.click()}><FolderOpen size={16} aria-hidden /> Choose folder</Button>
          {source === "documents" ? <Button busy={reading} disabled={!projects.data} onClick={() => filesInput.current?.click()}><FileText size={16} aria-hidden /> Choose files</Button> : null}
        </div>
        <p className="mt-3 text-xs text-muted">Files stay in this browser until you start the import. Attachments, hidden folders and app settings are skipped.</p>
        <div className="mt-3"><ErrorNote error={readError} /></div>
      </Panel> : null}

      {step === "assign" ? <Panel title="Assign each folder">
        <div className="space-y-4">
          {(fileStats.ignored || fileStats.unreadable) ? <p className="text-sm text-muted">{fileStats.ignored} unsupported, hidden or duplicate files skipped. {fileStats.unreadable ? `${fileStats.unreadable} files could not be read.` : ""}</p> : null}
          <p className="text-sm text-muted">Choose General memories for notes that apply across projects.</p>
          {groups.length > 1 ? <div className="flex flex-wrap items-center gap-3">
            <label htmlFor="bulk-bank" className="font-semibold">Set destination for all folders</label>
            <Select id="bulk-bank" className="w-full sm:w-56" value="" onChange={(event) => {
              const target = event.target.value;
              setGroups((items) => items.map((item) => ({ ...item, target: target === "skip-all" ? "" : target })));
            }}><option value="" disabled>Choose destination</option><option value="skip-all">Skip all</option>{destinations}</Select>
          </div> : null}
          <ul className="divide-y divide-rule rounded-xl border border-rule bg-raised">
            {groups.map((group) => <li key={group.id} className="grid gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_220px] sm:items-center">
              <div className="min-w-0"><p className="break-words font-bold">{group.label}</p><p className="text-xs text-muted">{group.notes.length} notes · {group.notes.filter(({ blocked }) => blocked).length} skipped</p></div>
              <Select value={group.target} aria-label={`Destination for ${group.label}`} onChange={(event) => update(group.id, (item) => ({ ...item, target: event.target.value }))}><option value="">Skip</option>{destinations}</Select>
            </li>)}
          </ul>
          <div className="flex justify-between gap-2"><Button variant="ghost" onClick={() => setStep("files")}><ArrowLeft size={15} aria-hidden /> Back</Button><Button variant="primary" disabled={!assigned.length} onClick={() => setStep("review")}>Review notes <ArrowRight size={15} aria-hidden /></Button></div>
        </div>
      </Panel> : null}

      {step === "review" ? <>
        {usesHindsight ? <Notice tone={canImport ? "info" : "signal"}>
          {provider?.configured && !memoryDown ? <>Hindsight sends selected notes to <strong>{provider.provider}{provider.model ? ` · ${provider.model}` : ""}</strong> for fact extraction. Review private or sensitive content before importing.</> : <>Hindsight and an inference provider must be ready to import memories. <Link href="/memory/" className="underline">Check Memory settings</Link>.</>}
        </Notice> : null}
        {jobs.some(({ group }) => group.target === GLOBAL) ? <Notice>Global preferences are added to the personal instruction files read by both agents.</Notice> : null}
        {assigned.map((group) => <NoteGroup key={group.id} group={group} destination={targetName(group.target)} change={(notes) => update(group.id, (item) => ({ ...item, notes }))} />)}
        {assigned.length ? null : <Empty title="No folders have a destination" />}
        <div className="flex justify-between gap-2"><Button variant="ghost" onClick={() => setStep("assign")}><ArrowLeft size={15} aria-hidden /> Back</Button><Button variant="primary" disabled={!canImport} onClick={() => void runImport()}>Import {count} {count === 1 ? "note" : "notes"}</Button></div>
      </> : null}

      {step === "results" ? <Panel title={busy ? "Importing notes…" : "Import results"}>
        <div className="space-y-4">
          <progress aria-label="Notes processed" className="h-2 w-full accent-ok" value={progress.resolved} max={progress.total || 1} />
          <p role="status" className="text-sm text-muted">{busy ? `${progress.resolved} of ${progress.total} notes processed` : `${processed} accepted · ${skipped} skipped · ${progress.total - progress.resolved} remaining`}</p>
          <ul className="space-y-2">
            {results.map((result) => <li className="rounded-xl border border-rule p-3" key={result.id}>
              <p className="break-words font-bold">{result.label} → {targetName(result.target)}</p>
              <p className="text-sm text-muted">{result.imported.length} {result.target === GLOBAL ? "saved" : "queued for extraction"} · {result.skipped.length} skipped</p>
              {result.error ? <p className="text-sm text-fail">{result.error}</p> : null}
              {result.skipped.length ? <details className="mt-1 text-sm text-muted"><summary>Skipped files</summary><ul className="space-y-1 pt-1">{result.skipped.map(({ name, reason }) => <li key={name}>{name} · {reason}</li>)}</ul></details> : null}
            </li>)}
          </ul>
          {busy ? null : <div className="flex flex-wrap gap-2">
            <Link href={results.some((result) => result.target === GENERAL && result.imported.length) ? `/memory/?bank=${encodeURIComponent(GENERAL_MEMORY_BANK)}` : "/memory/"} className="inline-flex min-h-10 items-center rounded-[var(--radius-control)] bg-accent px-4 font-bold text-accent-ink">Open Memory</Link>
            {count ? <Button onClick={() => setStep("review")}>Review remaining notes</Button> : null}
            <Button variant="ghost" onClick={() => setStep("files")}>Import more</Button>
          </div>}
        </div>
      </Panel> : null}
    </div>
  );
}

function NoteGroup({ group, destination, change }: { group: Group; destination: string; change: (notes: Note[]) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const available = group.notes.filter(({ blocked }) => !blocked);
  const selected = available.filter(({ selected }) => selected).length;
  const visible = expanded ? group.notes.filter((note) => note.name.toLowerCase().includes(query.trim().toLowerCase())) : [];
  return <Panel title={<span className="break-words">{group.label} <span className="font-normal text-muted">→ {destination}</span></span>} aside={<Button size="sm" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>{expanded ? "Hide notes" : "Review"}</Button>}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted">{selected} of {available.length} selected{group.notes.length > available.length ? ` · ${group.notes.length - available.length} skipped` : ""}</p>
      {available.length ? <Button size="sm" variant="ghost" onClick={() => change(group.notes.map((note) => ({ ...note, selected: !note.blocked && selected < available.length })))}>{selected === available.length ? "Clear selection" : "Select all"}</Button> : null}
    </div>
    {expanded ? <div className="mt-3 space-y-2">
      {group.notes.length > 10 ? <input className="w-full rounded-[var(--radius-control)] border border-rule-strong bg-raised px-3 py-2" type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={`Filter notes in ${group.label}`} placeholder="Filter by file path" /> : null}
      <ul className="max-h-96 divide-y divide-rule overflow-auto">
        {visible.map((note) => <li className="flex items-start gap-3 py-2" key={note.name}>
          <input className="mt-1.5" type="checkbox" aria-label={`Import ${note.name}`} checked={note.selected} disabled={Boolean(note.blocked)} onChange={(event) => change(group.notes.map((entry) => entry === note ? { ...entry, selected: event.target.checked } : entry))} />
          {note.blocked ? <p className="min-w-0 break-words">{note.name} <span className="text-muted">· {note.blocked}</span></p> : <NotePreview note={note} />}
        </li>)}
      </ul>
      {!visible.length ? <p className="text-sm text-muted">No matching notes.</p> : null}
    </div> : null}
  </Panel>;
}


function NotePreview({ note }: { note: Note }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="min-w-0 flex-1 break-words" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-semibold">
        {note.title}{note.title !== note.name ? <span className="ml-1.5 text-xs font-normal text-muted">{note.name}</span> : null}
      </summary>
      {open ? <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-paper p-3 font-mono text-xs whitespace-pre-wrap">{note.content}</pre> : null}
    </details>
  );
}
