"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { AgentSession, Project } from "@rootdeck/shared";
import { post } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { ModelPicker } from "./model-picker";
import { Button, Dialog, ErrorNote, Field, Input, Select, Toggle, useAction } from "./ui";

export const AGENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", shell: "Terminal" };

export const sessionHref = (s: Pick<AgentSession, "id">) => `/terminal/?session=${encodeURIComponent(s.id)}`;

export function NewSessionDialog({ open, onClose, projectId }: { open: boolean; onClose: () => void; projectId?: string }) {
  const router = useRouter();
  const projects = useApi<{ projects: Project[] }>(open ? "/projects" : null);
  const agents = useApi<{ agents: { id: string; name: string; installed: boolean; auth: string }[] }>(open ? "/agents" : null);
  const [agent, setAgent] = useState("claude-code");
  const [project, setProject] = useState(projectId ?? "");
  const [branch, setBranch] = useState("");
  const [worktree, setWorktree] = useState(false);
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  const create = useAction(async () =>
    post<{ session: AgentSession }>("/sessions", {
      agent,
      projectId: project || null,
      cwd: null,
      branch: worktree ? branch.trim() || null : null,
      worktree: Boolean(branch.trim()) && worktree,
      name: name.trim() || null,
      model: model.trim() || null,
    }),
  );
  useEffect(() => {
    if (projectId) setProject(projectId);
  }, [projectId]);
  const selectedAgent = agents.data?.agents.find((a) => a.id === agent);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Start a session"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={create.busy}
            disabled={Boolean(selectedAgent && !selectedAgent.installed)}
            onClick={async () => {
              const r = await create.run();
              if (r) {
                onClose();
                router.push(sessionHref(r.session));
              }
            }}
          >
            Start session
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Agent">
          <Select value={agent} onChange={(e) => { setAgent(e.target.value); setModel(""); }}>
            <option value="claude-code">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="shell">Terminal (shell)</option>
          </Select>
        </Field>
        <Field label="Project" hint={!projects.data?.projects.length ? "No projects registered: the session starts in your workspace." : undefined}>
          <Select value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">Workspace root</option>
            {projects.data?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {selectedAgent && agent !== "shell" && (!selectedAgent.installed || selectedAgent.auth !== "authenticated") ? (
        <p className="text-[13px] text-signal">
          {selectedAgent.name} {selectedAgent.installed ? "may need account sign-in. Open Settings to connect your account." : "is unavailable. Install it on the workstation before starting a session."}
        </p>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Branch" hint="Choose a branch when creating an isolated worktree.">
          <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="feature/login" disabled={!project} />
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Generated if empty" />
        </Field>
      </div>
      {agent !== "shell" ? (
        <Field label="Model">
          <ModelPicker key={agent} agent={agent} value={model} onChange={setModel} defaultLabel="Default from settings" />
        </Field>
      ) : null}
      <div className="flex items-start gap-3">
        <Toggle checked={worktree} onChange={setWorktree} label="Isolated worktree" disabled={!branch.trim() || !project} />
        <div className="text-[13.5px]">
          <p className="font-medium">Work in an isolated worktree</p>
          <p className="text-muted">Use a distinct branch for each concurrent checkout.</p>
        </div>
      </div>
      <ErrorNote error={create.error} />
    </Dialog>
  );
}
