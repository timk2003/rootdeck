"use client";

import { useState } from "react";
import type { ActivityEvent, ActivityKind } from "@rootdeck/shared";
import { Button, Empty, ErrorNote, Field, PageHeader, Panel, Select } from "@/components/ui";
import { ago } from "@/lib/api";
import { useApi } from "@/lib/hooks";

const kinds: ActivityKind[] = ["session", "project", "git", "service", "memory", "backup", "security", "usage", "system"];

export default function ActivityPage() {
  const [kind, setKind] = useState("");
  const [before, setBefore] = useState<number | null>(null);
  const query = new URLSearchParams({ limit: "50" });
  if (kind) query.set("kind", kind);
  if (before) query.set("before", String(before));
  const activity = useApi<{ events: ActivityEvent[] }>(`/activity?${query}`, { refreshOn: before ? [] : ["activity"] });
  const events = activity.data?.events ?? [];
  return (
    <div className="space-y-4">
      <PageHeader title="Activity" description="Events recorded by the workstation and its coding-agent hooks." actions={
        <Field label="Event type">
          <Select value={kind} onChange={(event) => { setKind(event.target.value); setBefore(null); }}>
            <option value="">All events</option>
            {kinds.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </Select>
        </Field>
      } />
      <ErrorNote error={activity.error} />
      {events.length ? (
        <Panel pad={false}>
          <ol className="divide-y divide-rule">
            {events.map((event) => (
              <li key={event.id} className="flex justify-between gap-4 px-4 py-3">
                <div className="min-w-0 break-words"><p className="font-medium">{event.title}</p>{event.detail ? <p className="text-muted">{event.detail}</p> : null}<p className="mt-1 text-xs text-muted">{event.kind} · {event.severity}</p></div>
                <time dateTime={event.at} className="shrink-0 text-right text-xs text-muted">{ago(event.at)}</time>
              </li>
            ))}
          </ol>
        </Panel>
      ) : activity.data ? <Empty title="No matching events" /> : null}
      <div className="flex gap-2">
        {before ? <Button onClick={() => setBefore(null)}>Latest events</Button> : null}
        {events.length === 50 ? <Button onClick={() => setBefore(events[events.length - 1]!.id)}>Older events</Button> : null}
      </div>
    </div>
  );
}
