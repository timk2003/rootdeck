"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { BackupDestination, BackupRun, BackupSnapshot } from "@rootdeck/shared";
import { Plus } from "lucide-react";
import { Button, Dialog, Empty, ErrorNote, Field, Input, Notice, PageHeader, Panel, Select, useAction } from "@/components/ui";
import { ago, del, post, put } from "@/lib/api";
import { useApi, useQueryParam } from "@/lib/hooks";

import { ProviderIcon } from "@/components/provider-icon";
import { WizardForm } from "@/components/wizard";

interface Destination extends BackupDestination { hasPassword: boolean; running: boolean; lastSuccess: BackupRun | null }
interface BackupStatus { destinations: Destination[]; runs: BackupRun[]; restic: string | null }
const kinds: [BackupDestination["kind"], string][] = [["local", "Local disk"], ["s3", "S3-compatible storage"], ["sftp", "SFTP"], ["hetzner-storagebox", "Hetzner Storage Box"]];

function DestinationForm({ destination, saved, close }: { destination: Destination | null; saved: (timer: string) => Promise<void>; close: () => void }) {
  const [kind, setKind] = useState<BackupDestination["kind"]>(destination?.kind ?? "local");
  const save = useAction(async (form: FormData) => {
    const value = (key: string) => String(form.get(key) ?? "").trim();
    const secrets = Object.fromEntries(["RESTIC_PASSWORD", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION", "SSH_KEY_FILE", "SSH_PORT"].map((key) => [key, value(key)]).filter(([, text]) => text));
    const result = await put<{ timer: string }>("/backups/destinations", {
      id: value("id"), name: value("name"), kind, repository: value("repository"),
      enabled: form.has("enabled"), schedule: value("schedule"),
      retention: { daily: Number(value("daily")), weekly: Number(value("weekly")), monthly: Number(value("monthly")) },
      secrets,
    });
    await saved(result.timer);
  });
  return (
    <WizardForm onClose={close} onSubmit={save.run} submitLabel="Save destination" busy={save.busy} feedback={<ErrorNote error={save.error} />} steps={[
      { label: "Choose storage", content: (
        <div className="space-y-2" role="radiogroup" aria-label="Storage">
          {kinds.map(([id, label]) => (
            <label key={id} className="rd-option">
              <ProviderIcon id={id} />
              <span className="flex-1 font-bold">{label}</span>
              <input type="radio" name="storage" checked={kind === id} onChange={() => { setKind(id); save.setError(null); }} />
            </label>
          ))}
        </div>
      ) },
      { label: "Repository access", content: <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><Input name="name" required maxLength={80} defaultValue={destination?.name} /></Field>
        <Field label="Identifier"><Input name="id" required readOnly={Boolean(destination)} pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]{0,63}" defaultValue={destination?.id} /></Field>
      </div>
      <Field label="Repository path" hint={kind === "local" ? "An absolute path writable by the workstation user." : kind === "s3" ? "s3:https://endpoint/bucket/prefix" : "sftp:user@host:/path"}><Input name="repository" defaultValue={destination?.repository} required maxLength={500} /></Field>
      <Field label="Encryption password" hint={destination?.hasPassword ? "Leave empty to keep the saved repository password." : "Keep a copy outside the workstation. Restores require this password."}><Input name="RESTIC_PASSWORD" type="password" autoComplete="new-password" minLength={12} required={!destination?.hasPassword} /></Field>
      {kind === "s3" ? <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Access key ID"><Input name="AWS_ACCESS_KEY_ID" autoComplete="off" /></Field>
        <Field label="Secret access key"><Input name="AWS_SECRET_ACCESS_KEY" type="password" autoComplete="new-password" /></Field>
        <Field label="Region"><Input name="AWS_DEFAULT_REGION" /></Field>
      </div> : null}
      {kind === "sftp" || kind === "hetzner-storagebox" ? <div className="grid gap-3 sm:grid-cols-2">
        <Field label="SSH key path" hint="Verify and add the destination host key to the workstation's known_hosts first."><Input name="SSH_KEY_FILE" /></Field>
        <Field label="SSH port"><Input name="SSH_PORT" type="number" min={1} max={65535} placeholder={kind === "hetzner-storagebox" ? "23" : "22"} /></Field>
      </div> : null}
      </> },
      { label: "Schedule and retention", content: <>
      <label className="flex items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={destination?.enabled ?? true} /> Run on a schedule</label>
      <Field label="Schedule" hint="A systemd OnCalendar expression in the server's time zone."><Input name="schedule" defaultValue={destination?.schedule ?? "*-*-* 03:30:00"} required /></Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Daily copies"><Input name="daily" type="number" min={0} max={365} defaultValue={destination?.retention.daily ?? 7} required /></Field>
        <Field label="Weekly copies"><Input name="weekly" type="number" min={0} max={260} defaultValue={destination?.retention.weekly ?? 4} required /></Field>
        <Field label="Monthly copies"><Input name="monthly" type="number" min={0} max={120} defaultValue={destination?.retention.monthly ?? 6} required /></Field>
      </div>
      </> },
    ]} />
  );
}

function Repository({ destination, reload }: { destination: Destination; reload: () => Promise<void> }) {
  const [showSnapshots, setShowSnapshots] = useState(false);
  const snapshots = useApi<{ snapshots: BackupSnapshot[] }>(showSnapshots ? `/backups/${destination.id}/snapshots` : null, { refreshMs: 20_000 });
  const action = useAction(async (name: "init" | "run" | "check") => {
    const result = await post<{ result?: string; run?: BackupRun }>(`/backups/${destination.id}/${name}`);
    await reload();
    if (result.run?.status === "failed") throw new Error(result.run.error ?? "Repository check failed.");
    return name === "init" ? `Repository ${result.result === "exists" ? "already initialized" : "initialized"}.` : name === "run" ? "Backup started." : "Repository sample passed verification.";
  });
  const restore = useAction(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const { run } = await post<{ run: BackupRun }>(`/backups/${destination.id}/restore`, { snapshot: form.get("snapshot"), target: form.get("target"), verify: true });
    await reload();
    if (run.status !== "succeeded") throw new Error(run.error ?? "Restore failed.");
    return `Snapshot restored to ${form.get("target")} and SQLite integrity verified.`;
  });
  return (
    <Panel title={<span className="flex items-center gap-2"><ProviderIcon id={destination.kind} size={29} />{destination.name}</span>} aside={destination.running ? "Running" : destination.enabled ? "Scheduled" : "Manual"}>
      <div className="space-y-3">
        <p className="break-all font-mono text-xs text-muted">{destination.repository}</p>
        <p className="text-muted">Last verified backup {destination.lastSuccess ? ago(destination.lastSuccess.finishedAt) : "not recorded"}.</p>
        <ErrorNote error={action.error ?? snapshots.error ?? restore.error} />
        {action.result ? <Notice>{action.result}</Notice> : null}
        {restore.result ? <Notice tone="ok">{restore.result}</Notice> : null}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" busy={action.busy} disabled={!destination.hasPassword} onClick={() => void action.run("init")}>Initialize</Button>
          <Button size="sm" busy={action.busy} disabled={!destination.hasPassword || destination.running} onClick={() => void action.run("run")}>Back up now</Button>
          <Button size="sm" busy={action.busy} disabled={!destination.hasPassword || destination.running} onClick={() => void action.run("check")}>Check repository</Button>
          <Button size="sm" disabled={!destination.hasPassword} onClick={() => setShowSnapshots(!showSnapshots)}>{showSnapshots ? "Hide snapshots" : "View snapshots"}</Button>
        </div>
        {showSnapshots && snapshots.data?.snapshots.length ? (
          <form className="space-y-3 border-t border-rule pt-3" onSubmit={(event) => void restore.run(event)}>
            <Field label="Snapshot"><Select name="snapshot">{snapshots.data.snapshots.map((snapshot) => <option key={snapshot.id} value={snapshot.id}>{snapshot.shortId} · {new Date(snapshot.time).toLocaleString()}</option>)}</Select></Field>
            <Field label="New restore directory" hint="Use an absolute path inside the workstation home. The restore is separate from the running data."><Input name="target" required pattern="/.*" /></Field>
            <Button busy={restore.busy} type="submit">Restore and verify</Button>
          </form>
        ) : showSnapshots && snapshots.data ? <p className="text-muted">No backup snapshots yet.</p> : null}
      </div>
    </Panel>
  );
}

export default function BackupsPage() {
  const data = useApi<BackupStatus>("/backups", { refreshMs: 8_000, refreshOn: ["activity"] });
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);
  const [timer, setTimer] = useState<string | null>(null);
  const openNew = useQueryParam("new");
  useEffect(() => { if (openNew === "1") setEditing({ id: null }); }, [openNew]);
  const close = () => setEditing(null);
  const remove = useAction(async (id: string) => {
    await del(`/backups/destinations/${id}`);
    setEditing(null);
    await data.reload();
  });
  const destinations = data.data?.destinations ?? [];
  const selected = destinations.find((destination) => destination.id === editing?.id) ?? null;
  return (
    <div className="space-y-4">
      <PageHeader title="Backups" description={data.data?.restic ?? "Encrypted repositories and restore tests."} actions={<Button variant="primary" onClick={() => { setTimer(null); setEditing({ id: null }); }}><Plus size={16} aria-hidden /> Add destination</Button>} />
      <ErrorNote error={data.error ?? remove.error} />
      {data.data && !data.data.restic ? <Notice tone="signal">restic is unavailable on this host.</Notice> : null}
      <Dialog open={Boolean(editing)} title={selected ? `Edit ${selected.name}` : "Add destination"} onClose={close}>
        {editing ? <DestinationForm key={selected?.id ?? ""} destination={selected} close={close} saved={async (status) => {
          close();
          setTimer(status);
          await data.reload();
        }} /> : null}
      </Dialog>
      {timer ? <Notice tone={timer === "updated" ? "ok" : "signal"}>Destination saved. Timer {timer}.</Notice> : null}
      {data.data && !destinations.length ? <Empty title="No backup destinations">Add storage and initialize the repository before running the first backup.</Empty> : null}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {destinations.map((destination) => (
          <div className="space-y-2" key={destination.id}>
            <Repository destination={destination} reload={data.reload} />
            <div className="flex gap-2">
              <Button size="sm" onClick={() => { setTimer(null); setEditing({ id: destination.id }); }}>Edit destination</Button>
              <Button size="sm" variant="danger" busy={remove.busy} disabled={destination.running} onClick={() => { if (window.confirm(`Remove ${destination.name} from Rootdeck? Repository data will remain.`)) void remove.run(destination.id); }}>Remove destination</Button>
            </div>
          </div>
        ))}
      </div>
      {data.data?.runs.length ? <Panel title="Recent runs" pad={false}><ol className="divide-y divide-rule">
        {data.data.runs.map((run) => (
          <li className="flex flex-wrap items-start justify-between gap-3 px-4 py-3" key={run.id}>
            <div className="min-w-0 break-words"><p className="font-medium">{run.destinationId} · {run.kind}</p>{run.error ? <p className="text-fail">{run.error}</p> : null}</div>
            <span className="text-muted">{run.status} · {ago(run.startedAt)}</span>
          </li>
        ))}
      </ol></Panel> : null}
    </div>
  );
}
