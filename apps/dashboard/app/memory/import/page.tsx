"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import {
  claudeMemoryLocation,
  decodeClaudeFolder,
  isHomeFolder,
  looksSecret,
  matchClaudeFolder,
  parseClaudeMemory,
  type ClaudeMemoryFile,
  type Project,
} from "@rootdeck/shared";
import { Button, Code, ErrorNote, Notice, PageHeader, Panel, Select, cx } from "@/components/ui";
import { post } from "@/lib/api";
import { useApi } from "@/lib/hooks";

const MAX_FILE = 200_000;
const MAX_REQUEST_BYTES = 600_000;
const GLOBAL = "global";

interface MemoryFile {
  name: string;
  content: string;
  parsed: ClaudeMemoryFile;
  secret: boolean;
  selected: boolean;
}
interface Group {
  folder: string;
  files: MemoryFile[];
  /** "" = skip, "global" = global preferences, otherwise a project id. */
  target: string;
}
interface GroupResult {
  folder: string;
  target: string;
  imported: string[];
  skipped: { name: string; reason: string }[];
  error?: string;
}
interface MemoryStatus {
  provider: { provider: string | null; model: string | null };
  components: { id: string; state: string }[];
}

type Step = "choose" | "assign" | "review" | "import";
const STEPS: [Step, string][] = [["choose", "Choose folder"], ["assign", "Assign projects"], ["review", "Review"], ["import", "Import"]];

async function readFolder(list: FileList, projects: Project[]): Promise<{ groups: Group[]; ignored: number }> {
  const byFolder = new Map<string, MemoryFile[]>();
  let ignored = 0;
  for (const file of Array.from(list)) {
    const loc = claudeMemoryLocation(file.webkitRelativePath || file.name);
    if (!loc) continue;
    if (file.size === 0 || file.size > MAX_FILE) {
      ignored++;
      continue;
    }
    const content = await file.text();
    const parsed = parseClaudeMemory(loc.file, content);
    const secret = looksSecret(content);
    const files = byFolder.get(loc.folder) ?? [];
    files.push({ name: loc.file, content, parsed, secret, selected: !secret && Boolean(parsed.body) });
    byFolder.set(loc.folder, files);
  }
  const groups = [...byFolder.entries()]
    .map(([folder, files]): Group => {
      const match = matchClaudeFolder(folder, projects.filter((p) => !p.memoryOptOut));
      return { folder, files: files.sort((a, b) => a.name.localeCompare(b.name)), target: match?.id ?? (isHomeFolder(folder) ? GLOBAL : "") };
    })
    .sort((a, b) => Number(Boolean(b.target)) - Number(Boolean(a.target)) || a.folder.localeCompare(b.folder));
  return { groups, ignored };
}

/** Split a group's selected files into requests that stay under the API body limit. */
function batches(files: MemoryFile[]): MemoryFile[][] {
  const out: MemoryFile[][] = [];
  let cur: MemoryFile[] = [];
  let size = 0;
  for (const f of files) {
    if (cur.length && (cur.length >= 100 || size + f.content.length > MAX_REQUEST_BYTES)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(f);
    size += f.content.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

function Stepper({ step }: { step: Step }) {
  const at = STEPS.findIndex(([s]) => s === step);
  return (
    <ol className="mb-5 flex flex-wrap gap-x-5 gap-y-2 text-[13.5px]">
      {STEPS.map(([s, label], i) => (
        <li key={s} className={cx("flex items-center gap-2", i === at ? "font-semibold text-ink" : i < at ? "text-ink" : "text-faint")} aria-current={i === at ? "step" : undefined}>
          <span className={cx("flex h-5 w-5 items-center justify-center rounded-full border text-[11.5px]", i < at ? "border-ok bg-ok text-paper" : i === at ? "border-ink" : "border-rule-strong")}>{i < at ? "✓" : i + 1}</span>
          {label}
        </li>
      ))}
    </ol>
  );
}

export default function ClaudeMemoryImportPage() {
  const projects = useApi<{ projects: Project[] }>("/projects");
  const memory = useApi<MemoryStatus>("/memory/status");
  const input = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<Step>("choose");
  const [groups, setGroups] = useState<Group[]>([]);
  const [ignored, setIgnored] = useState(0);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<Error | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [results, setResults] = useState<GroupResult[] | null>(null);
  const [finished, setFinished] = useState(false);

  const projectList = projects.data?.projects ?? [];
  const projectName = (id: string) => (id === GLOBAL ? "Global preferences" : projectList.find((p) => p.id === id)?.name ?? "—");
  const active = groups.filter((g) => g.target);
  const selectedCount = active.reduce((n, g) => n + g.files.filter((f) => f.selected).length, 0);
  const totalFiles = groups.reduce((n, g) => n + g.files.length, 0);
  const provider = memory.data?.provider;
  const hindsightDown = memory.data?.components.some((c) => (c.id === "memory-server" || c.id === "memory") && c.state !== "ok");

  const update = (folder: string, fn: (g: Group) => Group) => setGroups((gs) => gs.map((g) => (g.folder === folder ? fn(g) : g)));

  async function onPick(list: FileList | null) {
    if (!list?.length) return;
    setReading(true);
    setReadError(null);
    try {
      const r = await readFolder(list, projectList);
      if (!r.groups.length) throw new Error("No Claude Code memories found in this folder. Choose ~/.claude/projects (or ~/.claude).");
      setGroups(r.groups);
      setIgnored(r.ignored);
      setStep("assign");
    } catch (e) {
      setReadError(e as Error);
    } finally {
      setReading(false);
      if (input.current) input.current.value = "";
    }
  }

  async function runImport() {
    setStep("import");
    const jobs = active.map((g) => ({ g, files: g.files.filter((f) => f.selected) })).filter((j) => j.files.length);
    setProgress({ done: 0, total: jobs.reduce((n, j) => n + j.files.length, 0) });
    const out: GroupResult[] = [];
    for (const { g, files } of jobs) {
      const res: GroupResult = { folder: g.folder, target: g.target, imported: [], skipped: [] };
      try {
        for (const batch of batches(files)) {
          const r = await post<{ imported: string[]; skipped: { name: string; reason: string }[] }>("/memory/import-claude", {
            target: g.target === GLOBAL ? { kind: "global" } : { kind: "project", projectId: g.target },
            source: g.folder,
            documents: batch.map((f) => ({ name: f.name, content: f.content })),
          });
          res.imported.push(...r.imported);
          res.skipped.push(...r.skipped);
          setProgress((p) => ({ ...p, done: p.done + batch.length }));
        }
      } catch (e) {
        res.error = (e as Error).message;
      }
      out.push(res);
      setResults([...out]);
    }
    setResults(out);
    setFinished(true);
  }

  const reset = () => {
    setFinished(false);
    setGroups([]);
    setResults(null);
    setProgress({ done: 0, total: 0 });
    setStep("choose");
  };

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Import Claude Code memories" description="Bring the memories Claude Code saved on your computer into this workstation, so both agents can recall them here." />
      <Stepper step={step} />
      <ErrorNote error={projects.error ?? memory.error} />

      {step === "choose" ? (
        <Panel title="1 · Choose the memory folder">
          <div className="space-y-4">
            <p>
              Claude Code stores memories per project in <Code>~/.claude/projects/&lt;project&gt;/memory/</Code> on the computer where you use it. Select the folder <Code>~/.claude/projects</Code>. Only the memory files are read, in your browser; nothing else is uploaded.
            </p>
            <ul className="list-disc space-y-1 pl-5 text-muted">
              <li>
                <span className="text-ink">macOS:</span> in the dialog press <Code>⌘ ⇧ G</Code>, type <Code>~/.claude/projects</Code> and press Return, then click <span className="text-ink">Upload</span>.
              </li>
              <li>
                <span className="text-ink">Linux and Windows:</span> show hidden folders in the dialog (<Code>Ctrl H</Code> on Linux) and open <Code>.claude/projects</Code> in your home folder.
              </li>
              <li>The browser may ask to confirm uploading many files. It only reads the memory files you review in the next steps.</li>
            </ul>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              {...{ webkitdirectory: "", directory: "" }}
              onChange={(e) => void onPick(e.target.files)}
            />
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" busy={reading} disabled={!projects.data} onClick={() => input.current?.click()}>
                Choose folder…
              </Button>
              {reading ? <span className="text-muted">Reading memory files…</span> : null}
            </div>
            {projects.data && !projectList.length ? (
              <Notice tone="signal">
                No projects are registered yet. Memories can only go to a project (or the global preferences): <Link href="/projects/" className="underline underline-offset-2">add your projects</Link> first.
              </Notice>
            ) : null}
            <ErrorNote error={readError} />
          </div>
        </Panel>
      ) : null}

      {step === "assign" ? (
        <Panel title="2 · Assign each folder" aside={`${totalFiles} memories in ${groups.length} folders`}>
          <div className="space-y-4">
            <p className="text-muted">
              Each folder belongs to one directory you worked in. Pick the project its memories go to. Folders of your home directory hold general preferences: they can go to the global preferences, which every agent session reads.
              {ignored ? ` ${ignored} empty or oversized files were left out.` : ""}
            </p>
            <ul className="divide-y divide-rule rounded-[var(--radius-control)] border border-rule">
              {groups.map((g) => (
                <li key={g.folder} className="grid gap-2 px-3 py-2.5 sm:grid-cols-[1fr_minmax(200px,260px)] sm:items-center">
                  <div className="min-w-0">
                    <p className="truncate font-mono text-[13px]" title={g.folder}>{decodeClaudeFolder(g.folder)}</p>
                    <p className="text-[12.5px] text-muted">{g.files.length} {g.files.length === 1 ? "memory" : "memories"}{g.target && g.target !== GLOBAL ? " · matched by name" : ""}</p>
                  </div>
                  <Select value={g.target} aria-label={`Target for ${decodeClaudeFolder(g.folder)}`} onChange={(e) => update(g.folder, (x) => ({ ...x, target: e.target.value }))}>
                    <option value="">Skip</option>
                    <option value={GLOBAL}>Global preferences</option>
                    <optgroup label="Projects">
                      {projectList.map((p) => (
                        <option key={p.id} value={p.id} disabled={p.memoryOptOut}>
                          {p.name}{p.memoryOptOut ? " (memory off)" : ""}
                        </option>
                      ))}
                    </optgroup>
                  </Select>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap justify-between gap-2">
              <Button variant="ghost" onClick={reset}>Back</Button>
              <Button variant="primary" disabled={!active.length} onClick={() => setStep("review")}>
                Review {active.length} {active.length === 1 ? "folder" : "folders"}
              </Button>
            </div>
          </div>
        </Panel>
      ) : null}

      {step === "review" ? (
        <div className="space-y-4">
          <Notice tone={hindsightDown || !provider?.provider ? "fail" : "info"}>
            {hindsightDown ? (
              "Hindsight memory is not available. Check its status on the Memory page before importing."
            ) : provider?.provider ? (
              <>Hindsight extracts facts from imported text with your memory provider <span className="font-medium">{provider.provider}{provider.model ? ` · ${provider.model}` : ""}</span>, so the selected memories are sent there. Leave out anything you do not want to share with that provider.</>
            ) : (
              <>No memory provider is configured. <Link href="/memory/" className="underline underline-offset-2">Choose one</Link> before importing into projects.</>
            )}
          </Notice>
          {active.map((g) => (
            <Panel
              key={g.folder}
              title={<>{decodeClaudeFolder(g.folder)} <span className="font-normal text-muted">→ {projectName(g.target)}</span></>}
              aside={
                <button type="button" className="underline underline-offset-2 hover:text-ink" onClick={() => update(g.folder, (x) => { const all = x.files.every((f) => f.selected || f.secret || !f.parsed.body); return { ...x, files: x.files.map((f) => ({ ...f, selected: !all && !f.secret && Boolean(f.parsed.body) })) }; })}>
                  Toggle all
                </button>
              }
              pad={false}
            >
              <ul className="divide-y divide-rule">
                {g.files.map((f) => (
                  <li key={f.name} className="px-4 py-2.5">
                    <div className="flex items-start gap-3">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={f.selected}
                        disabled={f.secret || !f.parsed.body}
                        aria-label={`Import ${f.parsed.name}`}
                        onChange={(e) => update(g.folder, (x) => ({ ...x, files: x.files.map((y) => (y.name === f.name ? { ...y, selected: e.target.checked } : y)) }))}
                      />
                      <details className="min-w-0 flex-1">
                        <summary className="cursor-pointer list-none">
                          <span className="font-medium">{f.parsed.name}</span>
                          {f.parsed.type ? <span className="ml-2 rounded border border-rule-strong px-1.5 py-px text-[11.5px] text-muted">{f.parsed.type}</span> : null}
                          {f.secret ? <span className="ml-2 text-[12.5px] text-fail">contains a likely secret: not imported</span> : null}
                          {!f.parsed.body ? <span className="ml-2 text-[12.5px] text-muted">empty</span> : null}
                          {f.parsed.description ? <span className="block text-[12.5px] text-muted">{f.parsed.description}</span> : null}
                        </summary>
                        <pre className="mt-2 max-h-64 overflow-auto rounded-[var(--radius-control)] bg-paper p-3 font-mono text-[12px] whitespace-pre-wrap">{f.parsed.body}</pre>
                      </details>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          ))}
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="ghost" onClick={() => setStep("assign")}>Back</Button>
            <Button variant="primary" disabled={!selectedCount || hindsightDown} onClick={() => void runImport()}>
              Import {selectedCount} {selectedCount === 1 ? "memory" : "memories"}
            </Button>
          </div>
        </div>
      ) : null}

      {step === "import" ? (
        <Panel title={finished ? "4 · Done" : "4 · Importing…"}>
          <div className="space-y-4">
            <div>
              <div className="h-2 overflow-hidden rounded-full bg-rule" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
                <div className="h-full bg-ok transition-[width]" style={{ width: `${progress.total ? (100 * progress.done) / progress.total : 0}%` }} />
              </div>
              <p className="mt-1.5 text-[12.5px] text-muted">{progress.done} of {progress.total} sent</p>
            </div>
            {results?.length ? (
              <ul className="divide-y divide-rule rounded-[var(--radius-control)] border border-rule">
                {results.map((r) => (
                  <li key={r.folder} className="px-3 py-2.5">
                    <p className="font-medium">
                      {projectName(r.target)} <span className="font-normal text-muted">from {decodeClaudeFolder(r.folder)}</span>
                    </p>
                    {r.error ? <p className="text-[13px] text-fail">{r.error}</p> : <p className="text-[13px] text-muted">{r.imported.length} imported{r.skipped.length ? `, ${r.skipped.length} skipped` : ""}</p>}
                    {r.skipped.map((s) => (
                      <p key={s.name} className="text-[12.5px] text-muted">· {s.name}: {s.reason}</p>
                    ))}
                  </li>
                ))}
              </ul>
            ) : null}
            {finished ? (
              <>
                <p className="text-muted">Hindsight processes the memories in the background; facts appear in the project banks within a few minutes. Importing the same files again replaces them instead of adding duplicates.</p>
                <div className="flex flex-wrap gap-2">
                  <Link href="/memory/" className="inline-flex h-9 items-center rounded-[var(--radius-control)] bg-ink px-3.5 text-sm font-medium text-paper hover:bg-ink/85">Open Memory</Link>
                  <Button variant="ghost" onClick={reset}>Import more</Button>
                </div>
              </>
            ) : null}
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
