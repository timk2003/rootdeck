"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { AgentSession, Project } from "@rootdeck/shared";
import { post } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { ModelPicker } from "./model-picker";
import { Dialog, ErrorNote, Field, Input, Select, Toggle, useAction } from "./ui";
import { ProviderIcon } from "./provider-icon";
import { WizardForm } from "./wizard";

export const AGENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", shell: "Terminal" };
const AGENTS = [
  { id: "claude-code", description: "Anthropic’s coding agent" },
  { id: "codex", description: "OpenAI’s coding agent" },
  { id: "shell", description: "A persistent shell on your workstation" },
];

export const sessionHref = (s: Pick<AgentSession, "id">) => `/terminal/?session=${encodeURIComponent(s.id)}`;

export function NewSessionDialog({ open, onClose, projectId }: { open: boolean; onClose: () => void; projectId?: string }) {
  return (
    <Dialog open={open} onClose={onClose} title="Start a session">
      {open ? <SessionSetup key={projectId ?? ""} projectId={projectId} onClose={onClose} /> : null}
    </Dialog>
  );
}

function SessionSetup({ projectId, onClose }: { projectId?: string; onClose: () => void }) {
  const router = useRouter();
  const projects = useApi<{ projects: Project[] }>("/projects");
  const agents = useApi<{ agents: { id: string; installed: boolean; auth: string }[] }>("/agents");
  const [agent, setAgent] = useState("claude-code");
  const [project, setProject] = useState(projectId ?? "");
  const [branch, setBranch] = useState("");
  const [worktree, setWorktree] = useState(false);
  const [model, setModel] = useState("");
  const create = useAction(async (form: FormData) => {
    const name = String(form.get("name") ?? "").trim();
    const isolated = Boolean(worktree && project && branch.trim());
    const result = await post<{ session: AgentSession }>("/sessions", {
      agent, projectId: project || null, cwd: null,
      branch: isolated ? branch.trim() : null, worktree: isolated,
      name: name || null, model: agent === "shell" ? null : model.trim() || null,
    });
    onClose();
    router.push(sessionHref(result.session));
  });
  const selected = agents.data?.agents.find(({ id }) => id === agent);
  const unavailable = agent !== "shell" && selected?.installed === false;

  return (
    <WizardForm onClose={onClose} onSubmit={create.run} submitLabel="Start session" busy={create.busy} blocked={unavailable} nextBlocked={unavailable} feedback={<ErrorNote error={create.error} />} steps={[
      { label: "Choose an agent", content: <>
        <div className="space-y-2" role="radiogroup" aria-label="Agent">
          {AGENTS.map(({ id, description }) => {
            const info = agents.data?.agents.find((item) => item.id === id);
            return (
              <label className="rd-option" key={id}>
                <ProviderIcon id={id} size={38} />
                <span className="min-w-0 flex-1"><span className="block font-bold">{AGENT_LABEL[id]}</span><span className="block text-xs text-muted">{info?.installed === false ? "Unavailable on this workstation" : description}</span></span>
                <input type="radio" name="agent" checked={agent === id} onChange={() => { setAgent(id); setModel(""); }} />
              </label>
            );
          })}
        </div>
        {selected?.installed && selected.auth !== "authenticated" && agent !== "shell" ? <p className="text-[13px] text-signal">This agent may need account sign-in. <Link className="underline" href="/settings/#agents" onClick={onClose}>Open agent settings</Link></p> : null}
        <ErrorNote error={agents.error} />
      </> },
      { label: "Configure session", content: <>
        <Field label="Project" hint={projects.data && !projects.data.projects.length ? "This session starts in your workspace root." : undefined}>
          <Select value={project} onChange={(event) => { setProject(event.target.value); setWorktree(false); }}>
            <option value="">Workspace root</option>
            {projects.data?.projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </Field>
        <ErrorNote error={projects.error} />
        <Field label="Name"><Input name="name" placeholder="Generated if empty" /></Field>
        {agent !== "shell" ? <Field label="Model"><ModelPicker key={agent} agent={agent} value={model} onChange={setModel} defaultLabel="Default from settings" /></Field> : null}
        {project ? <div className="space-y-3 rounded-xl border border-rule bg-raised p-3">
          <div className="flex items-start gap-3">
            <Toggle checked={worktree} onChange={setWorktree} label="Isolated worktree" />
            <div><p className="font-semibold">Work in an isolated worktree</p><p className="text-xs text-muted">Use a distinct branch for each concurrent checkout.</p></div>
          </div>
          {worktree ? <Field label="Branch"><Input value={branch} onChange={(event) => setBranch(event.target.value)} placeholder="feature/login" required pattern=".*\S.*" /></Field> : null}
        </div> : null}
      </> },
    ]} />
  );
}
