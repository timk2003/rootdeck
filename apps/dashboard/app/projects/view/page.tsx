"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeft, GitBranch, Plus } from "lucide-react";
import type { AgentSession, Project, ProjectGitStatus } from "@rootdeck/shared";
import { Button, Empty, ErrorNote, KV, PageHeader, Panel, SessionState } from "@/components/ui";
import { AGENT_LABEL, NewSessionDialog, sessionHref } from "@/components/sessions";
import { ProviderIcon, repositoryProvider } from "@/components/provider-icon";
import { useApi, useQueryParam } from "@/lib/hooks";
import { ago } from "@/lib/api";

export default function ProjectPage() {
  const id = useQueryParam("id");
  const data = useApi<{ project: Project; git: ProjectGitStatus | { error: string }; sessions: AgentSession[] }>(id ? `/projects/${encodeURIComponent(id)}` : null, { refreshOn: ["sessions"] });
  const [creating, setCreating] = useState(false);
  const project = data.data?.project;
  const git = data.data?.git;
  const sessions = data.data?.sessions ?? [];
  return (
    <div className="space-y-4">
      <Link href="/projects/" className="inline-flex items-center gap-1.5 font-semibold text-muted hover:text-ink"><ArrowLeft size={15} aria-hidden /> Projects</Link>
      <PageHeader title={project?.name ?? "Project"} actions={project ? <Button variant="primary" onClick={() => setCreating(true)}><Plus size={16} aria-hidden /> New session</Button> : null} />
      <ErrorNote error={data.error} />
      {project ? <div className="grid items-start gap-4 xl:grid-cols-2">
        <Panel title={<span className="flex items-center gap-2.5"><ProviderIcon id={repositoryProvider(project.remote)} size={29} />Repository</span>}>
          <KV items={[["Folder", project.path], ["Remote", project.remote ?? "None"], ["Memory", project.memoryOptOut ? "Off" : "On"]]} />
        </Panel>
        {git ? <Panel title={<span className="flex items-center gap-2"><GitBranch size={16} aria-hidden />Git status</span>}>
          {"error" in git ? <p className="text-muted">{git.error}</p> : <KV items={[
            ["Branch", git.branch ?? "Detached"],
            ["Tracking", `${git.ahead} ahead · ${git.behind} behind`],
            ["Changes", `${git.staged} staged · ${git.modified} modified · ${git.untracked} untracked · ${git.conflicted} conflicted`],
          ]} />}
        </Panel> : null}
        <Panel title="Project sessions">
          {sessions.length ? <ul className="-my-2 divide-y divide-rule">
            {sessions.map((session) => <li key={session.id}><Link href={sessionHref(session)} className="flex items-center gap-2.5 rounded-lg py-2 hover:bg-raised">
              <ProviderIcon id={session.agent} size={29} />
              <span className="min-w-0 flex-1"><span className="block truncate font-bold">{session.name}</span><span className="block truncate text-xs text-muted">{AGENT_LABEL[session.agent] ?? session.agent}</span></span>
              <SessionState {...session.state} />
            </Link></li>)}
          </ul> : <Empty title="No sessions for this project" />}
        </Panel>
        {git && "recentCommits" in git ? <Panel title="Recent commits">
          {git.recentCommits.length ? <ul className="-my-2 divide-y divide-rule">
            {git.recentCommits.map((commit) => <li key={commit.sha} className="flex flex-wrap items-baseline justify-between gap-x-3 py-2">
              <span className="min-w-0 break-words font-semibold" title={commit.sha}>{commit.subject}</span><span className="text-xs text-muted">{commit.author} · {ago(commit.date)}</span>
            </li>)}
          </ul> : <p className="text-muted">This repository has no commits yet.</p>}
        </Panel> : null}
      </div> : data.loading && id ? <p className="text-muted" role="status">Loading project…</p> : null}
      <NewSessionDialog open={creating} onClose={() => setCreating(false)} projectId={project?.id} />
    </div>
  );
}
