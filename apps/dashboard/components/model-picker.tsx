"use client";

import { useEffect, useState } from "react";
import type { AgentModel } from "@rootdeck/shared";
import { useApi } from "@/lib/hooks";
import { Input, Select } from "./ui";

const CUSTOM = "__custom__";

/**
 * Dropdown of the models an agent offers, with "agent default" (empty value)
 * and a free-text fallback for ids the list does not know yet.
 */
export function ModelPicker({ agent, value, onChange, name, defaultLabel = "Agent default" }: { agent: string; value: string; onChange: (v: string) => void; name?: string; defaultLabel?: string }) {
  const models = useApi<{ models: AgentModel[] }>(`/agents/${agent}/models`);
  const list = models.data?.models ?? [];
  const known = value === "" || list.some((m) => m.id === value);
  const [custom, setCustom] = useState(false);
  // A saved value the catalog does not list stays editable as a custom id.
  useEffect(() => {
    if (models.data && !known) setCustom(true);
  }, [models.data, known]);

  const aliases = list.filter((m) => m.kind === "alias");
  const full = list.filter((m) => m.kind === "model");
  const selected = custom ? CUSTOM : value;
  const description = list.find((m) => m.id === value)?.description;

  return (
    <div className="space-y-2">
      {name ? <input type="hidden" name={name} value={value} /> : null}
      <Select
        value={selected}
        aria-label="Model"
        onChange={(e) => {
          if (e.target.value === CUSTOM) {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange(e.target.value);
        }}
      >
        <option value="">{defaultLabel}</option>
        {aliases.length ? (
          <optgroup label="Always the newest">
            {aliases.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </optgroup>
        ) : null}
        {full.length ? (
          <optgroup label="Specific model">
            {full.map((m) => <option key={m.id} value={m.id}>{m.label === m.id ? m.id : `${m.label} · ${m.id}`}</option>)}
          </optgroup>
        ) : null}
        <option value={CUSTOM}>Other model id…</option>
      </Select>
      {custom ? <Input value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="Model id, e.g. claude-opus-5-5" maxLength={100} pattern="[\w.:\-\[\]]+" /> : null}
      {models.loading ? <span className="block text-[12.5px] text-muted">Loading available models…</span> : null}
      {models.error ? <span className="block text-[12.5px] text-muted">Could not load the model list: {models.error.message}</span> : null}
      {description && !custom ? <span className="block text-[12.5px] text-muted">{description}</span> : null}
    </div>
  );
}
