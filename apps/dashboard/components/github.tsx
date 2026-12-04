"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { GitHubRepo, GitHubStatus, Project } from "@rootdeck/shared";
import { ago, del, post, put } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { Button, Code, ErrorNote, Field, Input, Notice, Panel, useAction } from "./ui";

import { ProviderIcon } from "./provider-icon";
import { WizardProgress } from "./wizard";

const NEW_APP_URL = "https://github.com/settings/applications/new";
const NEW_TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo,read:org,workflow&description=Rootdeck";

const ext = { target: "_blank", rel: "noreferrer", className: "underline underline-offset-2 hover:text-ink" } as const;

/** Settings panel: connect a GitHub account by device flow or personal access token. */
export function GitHubPanel() {
  const [polling, setPolling] = useState(false);
  const res = useApi<{ status: GitHubStatus }>("/github", { refreshMs: polling ? 3000 : undefined });
  const status = res.data?.status;
  const pending = Boolean(status?.pending);
  useEffect(() => setPolling(pending), [pending]);

  const [clientId, setClientId] = useState("");
  const [token, setToken] = useState("");
  const [editingApp, setEditingApp] = useState(false);
  const apply = (r: { status: GitHubStatus }) => res.set(r);

  const saveClient = useAction(async () => {
    apply(await put<{ status: GitHubStatus }>("/github/client", { clientId: clientId.trim() || null }));
    setEditingApp(false);
  });
  const login = useAction(async () => apply(await post<{ status: GitHubStatus }>("/github/login")));
  const cancel = useAction(async () => apply(await post<{ status: GitHubStatus }>("/github/login/cancel")));
  const saveToken = useAction(async () => {
    apply(await post<{ status: GitHubStatus }>("/github/token", { token: token.trim() }));
    setToken("");
  });
  const disconnect = useAction(async () => apply(await del<{ status: GitHubStatus }>("/github")));
  const error = res.error ?? saveClient.error ?? login.error ?? cancel.error ?? saveToken.error ?? disconnect.error;

  return (
    <Panel title={<span className="flex items-center gap-2"><ProviderIcon id="github" size={29} />GitHub</span>} aside={status?.connected ? `@${status.login}` : undefined}>
      <div className="space-y-3">
        {!status ? <p className="text-muted">Loading…</p> : status.connected ? (
          <>
            <p>
              Connected as <span className="font-medium">@{status.login}</span>
              {status.method === "token" ? " with a personal access token" : ""}. Private repositories can be imported under Projects, and agent sessions can push to GitHub over HTTPS.
            </p>
            {status.scopes.length ? <p className="text-muted">Scopes: {status.scopes.join(", ")}</p> : null}
            <Button
              variant="danger"
              busy={disconnect.busy}
              onClick={() => {
                if (window.confirm("Disconnect GitHub? Git on this workstation stops using the stored token.")) void disconnect.run();
              }}
            >
              Disconnect
            </Button>
          </>
        ) : status.pending ? (
          <>
            <WizardProgress steps={["OAuth app", "Device code", "Approve access"]} step={2} />
            <p>Open <a href={status.pending.verificationUri} {...ext}>{status.pending.verificationUri}</a> on any device and enter this code:</p>
            <p className="font-mono text-2xl font-semibold tracking-[0.2em] select-all">{status.pending.userCode}</p>
            <p className="text-muted">Waiting for approval on GitHub. The code expires {ago(status.pending.expiresAt)}.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void navigator.clipboard?.writeText(status.pending!.userCode)}>Copy code</Button>
              <Button variant="ghost" busy={cancel.busy} onClick={() => void cancel.run()}>Cancel</Button>
            </div>
          </>
        ) : (
          <>
            <WizardProgress steps={["OAuth app", "Device code", "Approve access"]} step={status.clientId && !editingApp ? 1 : 0} />
            {status.clientId && !editingApp ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" busy={login.busy} onClick={() => void login.run()}>Sign in with GitHub</Button>
                <Button variant="ghost" onClick={() => { setClientId(status.clientId ?? ""); setEditingApp(true); }}>Change OAuth App</Button>
              </div>
            ) : (
              <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void saveClient.run(); }}>
                <p className="text-muted">
                  Sign-in uses your own GitHub OAuth App, so no third party sees your token. <a href={NEW_APP_URL} {...ext}>Register a new OAuth App</a> with any homepage and callback URL (for example <Code>http://localhost</Code>), tick <span className="font-medium text-ink">Enable Device Flow</span>, then paste its client id here.
                </p>
                <Field label="OAuth App client id">
                  <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="Ov23li…" pattern="[\w.\-]+" maxLength={100} required />
                </Field>
                <div className="flex gap-2">
                  <Button type="submit" busy={saveClient.busy}>Save client id</Button>
                  {editingApp ? <Button type="button" variant="ghost" onClick={() => setEditingApp(false)}>Cancel</Button> : null}
                </div>
              </form>
            )}
            <details className="rounded-[var(--radius-control)] border border-rule px-3 py-2">
              <summary className="cursor-pointer text-[13.5px] font-medium">Use a personal access token instead</summary>
              <form className="mt-3 space-y-3" onSubmit={(e) => { e.preventDefault(); void saveToken.run(); }}>
                <p className="text-muted">
                  <a href={NEW_TOKEN_URL} {...ext}>Create a classic token</a> with the <Code>repo</Code>, <Code>read:org</Code> and <Code>workflow</Code> scopes, or a fine-grained token with read and write access to repository contents.
                </p>
                <Field label="Token">
                  <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="ghp_… or github_pat_…" autoComplete="off" required />
                </Field>
                <Button type="submit" busy={saveToken.busy}>Connect with token</Button>
              </form>
            </details>
            {status.error ? <Notice tone="fail">{status.error}</Notice> : null}
          </>
        )}
        <ErrorNote error={error} />
      </div>
    </Panel>
  );
}

/** Repository list for the "Add project" dialog. */
export function GitHubRepoPicker({ onImported }: { onImported: (p: Project) => void }) {
  const status = useApi<{ status: GitHubStatus }>("/github");
  const connected = status.data?.status.connected;
  const repos = useApi<{ repos: GitHubRepo[] }>(connected ? "/github/repos" : null);
  const [query, setQuery] = useState("");
  const [importing, setImporting] = useState<string | null>(null);
  const clone = useAction(async (repo: GitHubRepo) => {
    setImporting(repo.fullName);
    try {
      const { project } = await post<{ project: Project }>("/projects/clone", { url: repo.cloneUrl });
      await repos.reload();
      onImported(project);
    } finally {
      setImporting(null);
    }
  });
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos.data?.repos ?? []).filter((r) => !q || r.fullName.toLowerCase().includes(q) || r.description?.toLowerCase().includes(q));
  }, [repos.data, query]);

  if (!status.data) return status.error ? <ErrorNote error={status.error} /> : <p className="text-muted" role="status">Checking GitHub connection…</p>;
  if (!connected) {
    return (
      <Notice>
        Connect your GitHub account in <Link href="/settings/#github" className="underline underline-offset-2">Settings</Link> to pick from your repositories, private ones included.
      </Notice>
    );
  }
  return (
    <div className="space-y-3">
      <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search repositories of @${status.data.status.login}`} aria-label="Search repositories" autoFocus />
      <ErrorNote error={repos.error ?? clone.error} />
      {repos.loading ? <p className="text-muted">Loading repositories…</p> : null}
      <ul className="max-h-[50vh] divide-y divide-rule overflow-y-auto rounded-[var(--radius-control)] border border-rule">
        {shown.map((r) => (
          <li key={r.fullName} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <p className="truncate font-medium">
                {r.fullName}
                {r.private ? <span className="ml-2 rounded border border-rule-strong px-1.5 py-px text-[11.5px] font-normal text-muted">private</span> : null}
              </p>
              <p className="truncate text-[12.5px] text-muted">{[r.description, r.pushedAt ? `updated ${ago(r.pushedAt)}` : null].filter(Boolean).join(" · ") || " "}</p>
            </div>
            {r.projectId ? (
              <Link href={`/projects/view/?id=${r.projectId}`} className="flex-none text-[13px] text-muted underline underline-offset-2 hover:text-ink">Imported</Link>
            ) : (
              <Button size="sm" busy={importing === r.fullName} disabled={Boolean(importing)} onClick={() => void clone.run(r)}>Import</Button>
            )}
          </li>
        ))}
        {repos.data && !shown.length ? <li className="px-3 py-3 text-muted">No matching repositories.</li> : null}
      </ul>
    </div>
  );
}
