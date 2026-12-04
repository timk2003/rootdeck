"use client";

import type { AgentUsageSummary, UsageDay } from "@rootdeck/shared";
import { Button, Empty, ErrorNote, KV, Meter, PageHeader, Panel, Provenance, useAction } from "@/components/ui";
import { AGENT_LABEL } from "@/components/sessions";
import { post, tokens, until, usd } from "@/lib/api";
import { useApi } from "@/lib/hooks";
import { LimitMeters, useLimitRefresh } from "@/components/limits";

import { ProviderIcon } from "@/components/provider-icon";
import { UsageChart } from "@/components/usage-chart";

interface Usage {
  summaries: Record<"claude-code" | "codex", AgentUsageSummary>;
  days: UsageDay[];
}

export default function UsagePage() {
  const usage = useApi<Usage>("/usage", { refreshMs: 60_000 });
  const rescan = useAction(async () => { await post("/usage/rescan"); await usage.reload(); });
  const limits = useLimitRefresh(["claude-code", "codex"], usage.reload);
  return (
    <div className="space-y-4">
      <PageHeader title="AI usage" description="Subscription limits and token usage from the agents running on this workstation." actions={<><Button busy={limits.busy} onClick={() => void limits.refresh(true)}>Refresh limits</Button><Button busy={rescan.busy} onClick={() => void rescan.run()}>Rescan agent logs</Button></>} />
      <ErrorNote error={usage.error ?? rescan.error} />
      <div className="grid gap-4 lg:grid-cols-2">
        {Object.entries(usage.data?.summaries ?? {}).map(([id, agent]) => (
          <Panel key={id} title={<span className="flex items-center gap-2.5"><ProviderIcon id={id} size={32} />{AGENT_LABEL[id]}</span>} aside={agent.plan.value ?? "Plan unavailable"}>
            <div className="space-y-4">
              <LimitMeters windows={agent.rateLimits} note={agent.rateLimitsNote} error={limits.errors[id as "claude-code" | "codex"]} />
              <KV items={[
                ["Today", `${tokens(agent.today.input)} input · ${tokens(agent.today.output)} output`],
                ["Past 30 days", `${tokens(agent.last30Days.input)} input · ${tokens(agent.last30Days.output)} output`],
                ["Estimated API equivalent", usd(agent.estimatedApiCost30dUsd)],
                ["Subscription per month", usd(agent.subscriptionCostMonthlyUsd)],
              ]} />
              {agent.unpricedModels.length ? <p className="break-words text-muted">Pricing unavailable for {agent.unpricedModels.join(", ")}.</p> : null}
            </div>
          </Panel>
        ))}
      </div>
      {usage.data?.days.length ? <UsageChart days={usage.data.days} /> : null}
      {usage.data?.days.length ? (
        <Panel title="Daily model usage" pad={false}>
          <div className="overflow-x-auto">
            <table className="w-full whitespace-nowrap text-left">
              <thead className="text-muted"><tr>{["Day", "Agent and model", "Input", "Output", "Estimated"].map((label) => <th key={label} className="px-4 py-2 font-medium">{label}</th>)}</tr></thead>
              <tbody className="divide-y divide-rule">
                {[...usage.data.days].reverse().map((day) => (
                  <tr key={`${day.date}-${day.agent}-${day.model}`}>
                    <td className="px-4 py-2 font-mono">{day.date}</td>
                    <td className="px-4 py-2"><span className="flex items-center gap-2"><ProviderIcon id={day.agent} size={24} />{AGENT_LABEL[day.agent] ?? day.agent} · {day.model}</span></td>
                    <td className="px-4 py-2 font-mono">{tokens(day.tokens.input)}</td>
                    <td className="px-4 py-2 font-mono">{tokens(day.tokens.output)}</td>
                    <td className="px-4 py-2 font-mono">{usd(day.estimatedCostUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : usage.data ? <Empty title="No usage has been indexed">Run an agent session to populate local token usage.</Empty> : null}
    </div>
  );
}
