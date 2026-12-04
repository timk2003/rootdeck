"use client";

import { useState } from "react";
import type { ManagedService } from "@rootdeck/shared";
import { Button, Code, ComponentBadge, ErrorNote, PageHeader, Panel, useAction } from "@/components/ui";
import { bytes, post } from "@/lib/api";
import { useApi } from "@/lib/hooks";

import { ProviderIcon } from "@/components/provider-icon";

export default function ServicesPage() {
  const [selected, setSelected] = useState<string | null>(null);
  const services = useApi<{ services: ManagedService[]; helper: boolean }>("/services", { refreshMs: 30_000 });
  const logs = useApi<{ logs: string }>(selected ? `/services/${selected}/logs` : null, { refreshMs: 15_000 });
  const control = useAction(async (id: string, action: ManagedService["actions"][number]) => {
    await post(`/services/${id}`, { action });
    await services.reload();
  });
  return (
    <div className="space-y-4">
      <PageHeader title="Services" description="Systemd service status and the latest journal entries." />
      <ErrorNote error={services.error ?? control.error} />
      <Panel pad={false}>
        <ul className="divide-y divide-rule">
          {services.data?.services.map((service) => (
            <li key={service.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-2 font-semibold"><ProviderIcon id={service.id} size={28} />{service.name} <ComponentBadge state={service.state} /></p>
                <p className="break-words text-muted"><Code>{service.unit}</Code> {service.activeState} {service.memoryBytes !== null ? `· ${bytes(service.memoryBytes)}` : ""}</p>
                {service.detail ? <p className="text-muted">{service.detail}</p> : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {service.kind === "systemd" ? <Button size="sm" onClick={() => setSelected(service.id)}>View logs</Button> : null}
                {services.data?.helper ? service.actions.map((action) => (
                  <Button key={action} size="sm" busy={control.busy} onClick={() => {
                    if (action === "start" || window.confirm(`${action === "stop" ? "Stop" : "Restart"} ${service.name}?`)) void control.run(service.id, action);
                  }}>{action[0].toUpperCase() + action.slice(1)}</Button>
                )) : null}
              </div>
            </li>
          ))}
        </ul>
      </Panel>
      {selected ? (
        <Panel title={services.data?.services.find((service) => service.id === selected)?.name ?? "Logs"} aside={<Button onClick={() => setSelected(null)} size="sm">Close logs</Button>}>
          <ErrorNote error={logs.error} />
          <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-all font-mono text-xs">{logs.loading ? "Loading logs…" : logs.data?.logs || "No journal entries."}</pre>
        </Panel>
      ) : null}
    </div>
  );
}
