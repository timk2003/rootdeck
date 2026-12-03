"use client";

import Link from "next/link";
import { useState } from "react";
import type { Project } from "@rootdeck/shared";
import { post } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { GitHubRepoPicker } from "@/components/github";
import { Button, Dialog, Empty, ErrorNote, Field, Input, Notice, PageHeader, Tabs, useAction } from "@/components/ui";

type Mode = "github" | "clone" | "create" | "register";

export default function ProjectsPage() {
  const list = useApi<{ projects: Project[] }>("/projects");
  const settings = useApi<{ config: { workspaceRoots: string[] } }>("/settings");
  const [adding, setAdding] = useState(false);
  const [mode, setMode] = useState<Mode>("github");
  const [url, setUrl] = useState("");
  const [dir, setDir] = useState("");
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const discover = useAction(() => post<{ added: Project[]; missing: Project[] }>("/projects/discover"));
  const add = useAction(async () => {
    if (mode === "clone") return post("/projects/clone", { url: url.trim(), directory: dir.trim() || undefined });
    if (mode === "create") return post("/projects/create", { name: name.trim() });
    return post("/projects/register", { path: path.trim() });
  });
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
              Add project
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
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {list.data?.projects.map((p) => (
          <li key={p.id}>
            <Link href={`/projects/view/?id=${p.id}`} className="block h-full rounded-[var(--radius-panel)] border border-rule bg-surface px-4 py-3 hover:border-rule-strong hover:bg-raised">
              <div className="flex items-baseline justify-between gap-3">
                <span className="truncate font-semibold">{p.name}</span>
                <span className="flex-none text-[12.5px] text-muted">{p.memoryOptOut ? "memory off" : "memory on"}</span>
              </div>
              <div className="mt-1 truncate font-mono text-[12.5px] text-muted">{p.path}</div>
              {p.remote ? <div className="mt-0.5 truncate text-[12.5px] text-faint">{p.remote}</div> : null}
            </Link>
          </li>
        ))}
      </ul>

      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Add project"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            {mode === "github" ? null : (
              <Button
                variant="primary"
                busy={add.busy}
                onClick={async () => {
                  if (await add.run()) {
                    setAdding(false);
                    setUrl("");
                    setName("");
                    setPath("");
                    setDir("");
                    await list.reload();
                  }
                }}
              >
                {{ clone: "Clone repository", create: "Create repository", register: "Register repository" }[mode]}
              </Button>
            )}
          </>
        }
      >
        <Tabs<Mode> value={mode} onChange={setMode} tabs={[["github", "GitHub"], ["clone", "Clone URL"], ["create", "New"], ["register", "Existing folder"]]} />
        {mode === "github" ? (
          <GitHubRepoPicker
            onImported={async () => {
              setAdding(false);
              await list.reload();
            }}
          />
        ) : mode === "clone" ? (
          <>
            <Field label="Repository URL" hint="https://, ssh:// or git@host:path. Private GitHub repositories use the account connected in Settings; other hosts use the SSH key or credential helper of your workstation user.">
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="git@github.com:you/app.git" autoFocus />
            </Field>
            <Field label="Folder name" hint={`Optional. Cloned into ${roots[0] ?? "the workspace"}.`}>
              <Input value={dir} onChange={(e) => setDir(e.target.value)} placeholder="Derived from the URL" />
            </Field>
          </>
        ) : mode === "create" ? (
          <Field label="Name" hint={`A new git repository in ${roots[0] ?? "the workspace"} on branch main.`}>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-app" autoFocus />
          </Field>
        ) : (
          <Field label="Path" hint="Must be a git repository inside a workspace root.">
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder={`${roots[0] ?? "/home/dev/workspace"}/app`} autoFocus />
          </Field>
        )}
        <ErrorNote error={add.error} />
      </Dialog>
    </>
  );
}
