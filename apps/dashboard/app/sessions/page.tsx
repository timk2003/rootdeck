"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { AgentSession } from "@rootdeck/shared";
import { ago, del, post, shortPath } from "@/lib/api";
import { useApi, useEvent } from "@/lib/hooks";
import { Button, cx, Dialog, Empty, ErrorNote, Field, Input, PageHeader, SessionState, useAction } from "@/components/ui";
import { AGENT_LABEL, NewSessionDialog, sessionHref } from "@/components/sessions";

import { ProviderIcon } from "@/components/provider-icon";

const ORDER: Record<string, number> = { "waiting-for-input": 0, failed: 1, disconnected: 2, running: 3, idle: 4, unknown: 5, completed: 6 };

export default function SessionsPage() {
  const router = useRouter();
  const [showEnded, setShowEnded] = useState(false);
  const list = useApi<{ sessions: AgentSession[] }>(`/sessions${showEnded ? "?ended=1" : ""}`);
  useEvent("sessions", (s: AgentSession[]) => !showEnded && list.set({ sessions: s }));
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<AgentSession | null>(null);
  const [stopping, setStopping] = useState<AgentSession | null>(null);
  const [newName, setNewName] = useState("");
  const act = useAction(async (fn: () => Promise<unknown>) => {
    await fn();
    await list.reload();
    return true;
  });

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("new") === "1") setCreating(true);
  }, []);

  const sessions = [...(list.data?.sessions ?? [])].sort((a, b) => (ORDER[a.state.state] ?? 9) - (ORDER[b.state.state] ?? 9) || b.createdAt.localeCompare(a.createdAt));
  const heuristic = sessions.some((s) => s.state.confidence === "heuristic" && !s.endedAt);

  return (
    <>
      <PageHeader
        title="Sessions"
        description="Agents and terminals run in persistent tmux sessions on the workstation. Closing this page, losing Wi-Fi or switching devices never stops them."
        actions={
          <>
            <Button variant="ghost" onClick={() => setShowEnded((v) => !v)}>
              {showEnded ? "Hide ended" : "Show ended"}
            </Button>
            <Button variant="primary" onClick={() => setCreating(true)}>
              Start a session
            </Button>
          </>
        }
      />
      <ErrorNote error={list.error ?? act.error} />
      {list.data && !sessions.length ? (
        <Empty title="No sessions running" action={<Button onClick={() => setCreating(true)}>Start a session</Button>}>
          Start Claude Code, Codex or a plain terminal in one of your projects. Sessions started in tmux on the server directly also appear here.
        </Empty>
      ) : null}

      {sessions.length ? (
        <div className="overflow-x-auto rounded-[var(--radius-panel)] border border-rule bg-surface">
          <table className="session-table w-full md:min-w-[760px] text-left text-[13.5px]">
            <thead className="border-b border-rule text-[12.5px] text-muted">
              <tr>
                <th className="px-4 py-2 font-medium">Session</th>
                <th className="px-3 py-2 font-medium">State</th>
                <th className="px-3 py-2 font-medium">Directory</th>
                <th className="px-3 py-2 font-medium">Resources</th>
                <th className="px-3 py-2 font-medium">Started</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {sessions.map((s) => (
                <tr key={s.id} className={cx(s.endedAt && "text-muted")}>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-2.5">
                    <ProviderIcon id={s.agent} size={31} />
                    <div className="min-w-0 break-words">
                    <Link href={sessionHref(s)} className="font-semibold hover:underline">
                      {s.name}
                    </Link>
                    <div className="text-[12.5px] text-muted">
                      {AGENT_LABEL[s.agent] ?? s.agent}
                      {s.model ? ` · ${s.model}` : ""}
                      {s.origin === "discovered" ? " · found in tmux" : ""}
                    </div>
                    </div>
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <SessionState {...s.state} />
                    {s.attachedClients > 0 ? <div className="text-[12px] text-muted">{s.attachedClients} attached</div> : null}
                  </td>
                  <td className="max-w-[260px] px-3 py-2.5">
                    <div className="truncate font-mono text-[12.5px]" title={s.cwd}>
                      {shortPath(s.cwd, "/home/")}
                    </div>
                    {s.branch ? <div className="text-[12.5px] text-muted">{s.worktree ? "worktree " : ""}{s.branch}</div> : null}
                  </td>
                  <td className="px-3 py-2.5 text-[12.5px] text-muted tabular-nums">
                    {s.resources ? `${s.resources.cpuPercent?.toFixed(0) ?? "–"}% CPU · ${s.resources.rssBytes ? `${Math.round(s.resources.rssBytes / 1048576)} MB` : "–"}` : "–"}
                  </td>
                  <td className="px-3 py-2.5 text-[12.5px] text-muted">{ago(s.createdAt)}</td>
                  <td className="px-4 py-2.5">
                    <div className="flex justify-end gap-1">
                      {s.endedAt || !s.tmuxSession ? (
                        <>
                          {s.agent !== "shell" && s.agentSessionId ? (
                            <Button size="sm" onClick={() => void act.run(async () => { const { session } = await post<{ session: AgentSession }>(`/sessions/${s.id}/resume`); router.push(sessionHref(session)); })}>
                              Resume
                            </Button>
                          ) : null}
                          <Button size="sm" variant="ghost" onClick={() => { if (window.confirm("Remove this session from Rootdeck history?")) void act.run(() => del(`/sessions/${s.id}`)); }}>
                            Remove
                          </Button>
                        </>
                      ) : (
                        <>
                          <Link href={sessionHref(s)} className="inline-flex h-9 items-center rounded-[var(--radius-control)] border border-rule px-3 font-medium">Open</Link>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setNewName(s.name);
                              setRenaming(s);
                            }}
                          >
                            Rename
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setStopping(s)}>
                            Stop
                          </Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {heuristic ? (
        <p className="mt-3 text-[12.5px] text-muted">
          <span className="prov-heuristic">Dotted states</span> are inferred from terminal activity because the agent has not reported lifecycle events. Run <code className="font-mono">rootdeck agents setup</code> on the workstation to enable confirmed states.
        </p>
      ) : null}

      <NewSessionDialog open={creating} onClose={() => setCreating(false)} />
      <Dialog
        open={Boolean(renaming)}
        onClose={() => setRenaming(null)}
        title="Rename session"
        footer={
          <Button
            variant="primary"
            busy={act.busy}
            onClick={async () => {
              if (renaming && await act.run(() => post(`/sessions/${renaming.id}/rename`, { name: newName }))) setRenaming(null);
            }}
          >
            Rename
          </Button>
        }
      >
        <Field label="Name">
          <Input value={newName} onChange={(e) => setNewName(e.target.value)} autoFocus />
        </Field>
      </Dialog>
      <Dialog
        open={Boolean(stopping)}
        onClose={() => setStopping(null)}
        title={`Stop ${stopping?.name ?? ""}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setStopping(null)}>
              Keep running
            </Button>
            <Button
              variant="danger"
              busy={act.busy}
              onClick={async () => {
                if (stopping) await act.run(() => post(`/sessions/${stopping.id}/stop`));
                setStopping(null);
              }}
            >
              Stop session
            </Button>
          </>
        }
      >
        <p className="text-muted">The agent receives Ctrl-C, then the tmux session is closed. Work in progress that the agent has not written to disk is lost. {stopping?.agentSessionId ? "You can resume the conversation later." : ""}</p>
      </Dialog>
    </>
  );
}
