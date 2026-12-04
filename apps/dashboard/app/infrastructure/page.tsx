"use client";

import type { ComponentStatus, MetricPoint, SystemSnapshot } from "@rootdeck/shared";
import { Button, ComponentBadge, Empty, ErrorNote, KV, Meter, PageHeader, Panel, Sparkline, useAction } from "@/components/ui";
import { ago, bytes, get, post, rate } from "@/lib/api";
import { useApi, useEvent } from "@/lib/hooks";

import { ProviderIcon } from "@/components/provider-icon";
import { Telemetry, percentage } from "@/components/telemetry";

interface Preview {
  port: number;
  command: string | null;
  cwd: string | null;
  shared: boolean;
  url: string | null;
}

export default function InfrastructurePage() {
  const system = useApi<{ snapshot: SystemSnapshot | null }>("/system", { refreshMs: 30_000 });
  const history = useApi<{ points: MetricPoint[] }>("/system/history?hours=6", { refreshMs: 60_000 });
  const diagnostics = useApi<{ components: ComponentStatus[] }>("/doctor");
  const previews = useApi<{ previews: Preview[]; tailnetHost: string | null; serveAvailable: boolean }>("/previews", { refreshMs: 30_000 });
  useEvent("system", (snapshot: SystemSnapshot) => system.set({ snapshot }));
  const diagnose = useAction(async () => diagnostics.set(await get("/doctor?refresh=1")));
  const share = useAction(async (port: number, shared: boolean) => previews.set(await post(`/previews/${port}`, { shared })));
  const s = system.data?.snapshot;
  const points = history.data?.points ?? [];
  return (
    <div className="space-y-4">
      <PageHeader title="Infrastructure" description={s ? `${s.hostname} · ${s.os} · sampled ${ago(s.collectedAt)}` : undefined} />
      <ErrorNote error={system.error ?? history.error} />
      <Telemetry snapshot={s ?? null} />
      {s?.platformSupported ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Panel title="Storage">
            <div className="space-y-3">
              {s.disks.map((disk) => <Meter key={disk.mount} value={percentage(disk.usedBytes, disk.totalBytes)} label={disk.mount} sub={`${bytes(disk.availBytes)} available of ${bytes(disk.totalBytes)}`} />)}
              {!s.disks.length ? <p className="text-muted">Filesystem metrics unavailable on this host.</p> : null}
              {s.diskIo ? <KV items={[["Read", rate(s.diskIo.readBytesPerSec)], ["Write", rate(s.diskIo.writeBytesPerSec)]]} /> : null}
            </div>
          </Panel>
          <Panel title="Network">
            {s.network ? (
              <>
                <KV items={[["Received", rate(s.network.rxBytesPerSec)], ["Sent", rate(s.network.txBytesPerSec)]]} />
                <Sparkline values={points.map((point) => point.rx)} />
              </>
            ) : <p className="text-muted">Network counters are unavailable on this host.</p>}
          </Panel>
        </div>
      ) : null}
      <Panel title="Private project previews" aside={previews.data?.tailnetHost}>
        <ErrorNote error={previews.error ?? share.error} />
        {previews.data && !previews.data.previews.length ? <Empty title="No development servers detected">Start a development server in a workstation session to share it within your tailnet.</Empty> : null}
        <ul className="divide-y divide-rule">
          {previews.data?.previews.map((preview) => (
            <li key={preview.port} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="font-medium">Port {preview.port} {preview.command ? `· ${preview.command}` : ""}</p>
                <p className="break-all text-muted">{preview.cwd}</p>
                {preview.url ? <a href={preview.url} target="_blank" rel="noreferrer" className="break-all underline">{preview.url}</a> : null}
              </div>
              <Button busy={share.busy} disabled={!previews.data?.serveAvailable} onClick={() => void share.run(preview.port, !preview.shared)}>{preview.shared ? "Stop sharing" : "Share on tailnet"}</Button>
            </li>
          ))}
        </ul>
        {previews.data && !previews.data.serveAvailable ? <p className="mt-2 text-muted">Tailscale Serve is unavailable. Check the diagnostics below.</p> : null}
      </Panel>
      <div id="diagnostics" className="scroll-mt-24"><Panel title="System diagnostics" aside={<Button size="sm" busy={diagnose.busy} onClick={() => void diagnose.run()}>Run checks</Button>}>
        <ErrorNote error={diagnostics.error ?? diagnose.error} />
        <ul className="divide-y divide-rule">
          {diagnostics.data?.components.map((component) => (
            <li key={component.id} className="flex justify-between gap-3 py-2.5">
              <div className="flex min-w-0 gap-2.5 break-words"><ProviderIcon id={component.id} size={29} /><div className="min-w-0"><p className="font-bold">{component.name}</p><p className="text-muted">{component.detail}</p>{component.remedy ? <p className="text-muted">{component.remedy}</p> : null}</div></div>
              <ComponentBadge state={component.state} />
            </li>
          ))}
        </ul>
      </Panel></div>
    </div>
  );
}
