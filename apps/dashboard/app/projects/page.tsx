"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowUpRight, Plus } from "lucide-react";
import type { Project } from "@rootdeck/shared";
import { post } from "@/lib/api";
import { useApi, useQueryParam } from "@/lib/hooks";
import { GitHubRepoPicker } from "@/components/github";
import { Button, Dialog, Empty, ErrorNote, Field, Input, Notice, PageHeader, useAction } from "@/components/ui";

import { ProviderIcon, repositoryProvider } from "@/components/provider-icon";
import { WizardForm } from "@/components/wizard";

type Mode = "github" | "clone" | "create" | "register";

export default function ProjectsPage() {
  const list = useApi<{ projects: Project[] }>("/projects");
  const settings = useApi<{ config: { workspaceRoots: string[] } }>("/settings");
  const [adding, setAdding] = useState(false);
  const openNew = useQueryParam("new");
  useEffect(() => { if (openNew === "1") setAdding(true); }, [openNew]);
  const discover = useAction(() => post<{ added: Project[]; missing: Project[] }>("/projects/discover"));
  const roots = settings.data?.config.workspaceRoots ?? [];

  return (
    <>
      <PageHeader
        title="Projects"
        description={roots.length ? <>Repositories in {roots.join(", ")}. Each project gets its own isolated memory, identified by a stable id that survives renames and moves.</> : undefined}
        actions={
          <>
            <Button
              variant="ghost"
              busy={discover.busy}
              onClick={async () => {
                await discover.run();
                await list.reload();
              }}
            >
              Find repositories
            </Button>
            <Button variant="primary" onClick={() => setAdding(true)}>
              <Plus size={16} aria-hidden /> Add project
            </Button>
          </>
        }
      />
      {discover.result ? (
        <div className="mb-4">
          <Notice tone="ok">
            Found {discover.result.added.length} new {discover.result.added.length === 1 ? "repository" : "repositories"}
            {discover.result.missing.length ? `; ${discover.result.missing.length} registered project(s) are no longer on disk` : ""}.
          </Notice>
        </div>
      ) : null}
      <ErrorNote error={list.error ?? discover.error} />
      {list.data && !list.data.projects.length ? (
        <Empty title="No projects yet" action={<Button onClick={() => setAdding(true)}>Add project</Button>}>
          Clone a repository, create a new one, or register a repository that is already in your workspace.
        </Empty>
      ) : null}
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {list.data?.projects.map((p) => (
          <li key={p.id} className="min-w-0">
            <Link href={`/projects/view/?id=${p.id}`} className="rd-panel group block h-full p-4 hover:border-ok/60">
              <div className="flex items-center gap-2.5">
                <ProviderIcon id={repositoryProvider(p.remote)} />
                <div className="min-w-0 flex-1"><span className="block truncate text-base font-bold">{p.name}</span><span className="block text-xs text-muted">{p.memoryOptOut ? "Memory off" : "Memory on"}</span></div>
                <ArrowUpRight size={16} className="shrink-0 text-muted" aria-hidden />
              </div>
              <div className="mt-1 truncate font-mono text-[12.5px] text-muted">{p.path}</div>
              {p.remote ? <div className="mt-0.5 truncate text-[12.5px] text-faint">{p.remote}</div> : null}
            </Link>
          </li>
        ))}
      </ul>

      <Dialog open={adding} onClose={() => setAdding(false)} title="Add project">
        {adding ? <ProjectSetup roots={roots} onClose={() => setAdding(false)} onAdded={async () => { setAdding(false); await list.reload(); }} /> : null}
      </Dialog>
    </>
  );
}

const sources: { id: Mode; label: string; detail: string; icon: string }[] = [
  { id: "github", label: "GitHub", detail: "Pick a repository from your connected account.", icon: "github" },
  { id: "clone", label: "Clone from a URL", detail: "Clone a remote Git repository into your workspace.", icon: "git" },
  { id: "create", label: "New repository", detail: "Create an empty Git repository.", icon: "git" },
  { id: "register", label: "Existing folder", detail: "Register a repository already on the workstation.", icon: "local" },
];

function ProjectSetup({ roots, onClose, onAdded }: { roots: string[]; onClose: () => void; onAdded: () => Promise<void> }) {
  const [mode, setMode] = useState<Mode>("github");
  const add = useAction(async (form: FormData) => {
    const value = (key: string) => String(form.get(key) ?? "").trim();
    if (mode === "clone") await post("/projects/clone", { url: value("url"), directory: value("directory") || undefined });
    else if (mode === "create") await post("/projects/create", { name: value("name") });
    else if (mode === "register") await post("/projects/register", { path: value("path") });
    await onAdded();
  });

  return <WizardForm onClose={onClose} onSubmit={add.run} submitLabel={{ github: null, clone: "Clone repository", create: "Create repository", register: "Register repository" }[mode]} busy={add.busy} feedback={<ErrorNote error={add.error} />} steps={[
    { label: "Choose a source", content: (
      <div className="space-y-2" role="radiogroup" aria-label="Project source">
        {sources.map(({ id, label, detail, icon }) => (
          <label key={id} className="rd-option">
            <ProviderIcon id={icon} />
            <span className="min-w-0 flex-1"><span className="block font-bold">{label}</span><span className="block text-xs text-muted">{detail}</span></span>
            <input type="radio" name="source" checked={mode === id} onChange={() => { setMode(id); add.setError(null); }} />
          </label>
        ))}
      </div>
    ) },
    { label: "Repository details", content: mode === "github" ? (
      <GitHubRepoPicker onImported={() => void onAdded()} />
    ) : mode === "clone" ? (
      <>
        <Field label="Repository URL" hint="Use an HTTPS or SSH Git URL. Private GitHub repositories can use the account connected in Settings."><Input name="url" required placeholder="git@github.com:you/app.git" /></Field>
        <Field label="Folder name" hint={`Optional. Cloned into ${roots[0] ?? "the workspace"}.`}><Input name="directory" placeholder="Derived from the URL" /></Field>
      </>
    ) : mode === "create" ? (
      <Field label="Name" hint={`A new Git repository in ${roots[0] ?? "the workspace"} on branch main.`}><Input name="name" required placeholder="my-app" /></Field>
    ) : (
      <Field label="Path" hint="Must be a Git repository inside a workspace root."><Input name="path" required placeholder={`${roots[0] ?? "/home/dev/workspace"}/app`} /></Field>
    ) },
  ]} />;
}
