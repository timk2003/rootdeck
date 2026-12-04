"use client";

import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { X } from "lucide-react";
import { ago } from "@/lib/api";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

// ---------- buttons & inputs ----------
type Variant = "primary" | "secondary" | "ghost" | "danger";
export function Button({ variant = "secondary", size = "md", busy, className, children, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; busy?: boolean }) {
  return (
    <button
      {...p}
      type={p.type ?? "button"}
      disabled={p.disabled || busy}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-control)] font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" ? "min-h-8 px-3 text-[13px]" : "min-h-10 px-4 text-sm",
        variant === "primary" && "bg-accent text-accent-ink hover:bg-accent/80",
        variant === "secondary" && "border border-rule-strong bg-surface text-ink hover:bg-paper",
        variant === "ghost" && "text-muted hover:bg-rule/50 hover:text-ink",
        variant === "danger" && "border border-fail/40 bg-raised text-fail hover:bg-fail-soft",
        className,
      )}
    >
      {busy ? <span className="lamp lamp-pulse bg-current" aria-hidden /> : null}
      {children}
    </button>
  );
}

const fieldCls = "w-full rounded-[var(--radius-control)] border border-rule-strong bg-raised px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-info focus:outline-none";
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cx(fieldCls, "h-10", p.className)} />;
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={cx(fieldCls, "min-h-28", p.className)} />;
export const Select = ({ children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...p} className={cx(fieldCls, "h-10 py-0", p.className)}>
    {children}
  </select>
);

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-[13px] font-medium text-ink">{label}</span>
      {children}
      {hint ? <span className="block text-[12.5px] text-muted">{hint}</span> : null}
    </label>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx("relative h-5 w-9 flex-none rounded-full border transition-colors disabled:opacity-50", checked ? "border-ok bg-ok" : "border-rule-strong bg-rule")}
    >
      <span className={cx("absolute top-0.5 h-3.5 w-3.5 rounded-full bg-raised transition-[left]", checked ? "left-[18px]" : "left-0.5")} />
    </button>
  );
}

// ---------- layout ----------
export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-[34px] leading-[1.05] font-bold tracking-[-0.05em] wrap-anywhere md:text-[46px]">{title}</h1>
        {description ? <p className="mt-2 max-w-[68ch] wrap-anywhere text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

export function Panel({ title, aside, children, className, pad = true }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={cx("rd-panel", className)}>
      {title || aside ? (
        <div className="flex items-center justify-between gap-3 border-b border-rule px-5 py-3.5">
          <h2 className="min-w-0 text-[16px] font-bold tracking-[-0.02em]">{title}</h2>
          {aside ? <div className="flex items-center gap-2 text-[13px] text-muted">{aside}</div> : null}
        </div>
      ) : null}
      <div className={pad ? "p-5" : ""}>{children}</div>
    </section>
  );
}

export function KV({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[minmax(110px,auto)_1fr] gap-x-4 gap-y-1.5 text-[13.5px]">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-[var(--radius-panel)] border border-dashed border-rule-strong bg-raised px-5 py-6">
      <p className="font-medium">{title}</p>
      {children ? <div className="max-w-[65ch] text-muted">{children}</div> : null}
      {action}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "signal" | "fail" | "ok"; children: ReactNode }) {
  const t = { info: "border-info/30 bg-info-soft", signal: "border-signal/40 bg-signal-soft", fail: "border-fail/40 bg-fail-soft", ok: "border-ok/40 bg-ok-soft" }[tone];
  return <div className={cx("rounded-[var(--radius-control)] border px-3.5 py-2.5 text-[13.5px]", t)}>{children}</div>;
}

export function ErrorNote({ error }: { error: Error | null | undefined }) {
  if (!error) return null;
  return <Notice tone="fail">{error.message}</Notice>;
}

export const Code = ({ children }: { children: ReactNode }) => <code className="rounded bg-rule/60 px-1 py-px font-mono text-[12.5px]">{children}</code>;

// ---------- state ----------
const SESSION_STATE: Record<string, { label: string; lamp: string; pulse?: boolean }> = {
  "waiting-for-input": { label: "Waiting for you", lamp: "bg-signal", pulse: true },
  running: { label: "Running", lamp: "bg-ok", pulse: true },
  idle: { label: "Idle", lamp: "bg-faint" },
  completed: { label: "Completed", lamp: "bg-rule-strong" },
  failed: { label: "Failed", lamp: "bg-fail" },
  disconnected: { label: "Disconnected", lamp: "bg-fail" },
  unknown: { label: "Unknown", lamp: "bg-rule-strong" },
};

export function SessionState({ state, confidence, reason }: { state: string; confidence: "confirmed" | "heuristic"; reason?: string }) {
  const s = SESSION_STATE[state] ?? SESSION_STATE.unknown!;
  return (
    <span className="inline-flex items-center gap-1.5 text-[13px]" title={`${reason ?? ""}${confidence === "heuristic" ? " — inferred from terminal activity, not reported by the agent" : ""}`}>
      <span className={cx("lamp", s.lamp, s.pulse && "lamp-pulse")} aria-hidden />
      <span className={cx(state === "waiting-for-input" && "font-semibold text-signal", confidence === "heuristic" && "prov-heuristic")}>{s.label}</span>
    </span>
  );
}

const COMPONENT_STATE: Record<string, { label: string; cls: string }> = {
  ok: { label: "OK", cls: "text-ok" },
  degraded: { label: "Degraded", cls: "text-signal" },
  failed: { label: "Failed", cls: "text-fail" },
  disabled: { label: "Off", cls: "text-faint" },
  "awaiting-authentication": { label: "Needs login", cls: "text-signal" },
  "awaiting-configuration": { label: "Needs setup", cls: "text-signal" },
  unknown: { label: "Unknown", cls: "text-faint" },
};
export function ComponentBadge({ state }: { state: string }) {
  const s = COMPONENT_STATE[state] ?? COMPONENT_STATE.unknown!;
  return <span className={cx("text-[13px] font-medium", s.cls)}>{s.label}</span>;
}

// ---------- provenance ----------
export type Source = "provider-reported" | "measured" | "estimated" | "heuristic" | "unavailable";
const SOURCE_LABEL: Record<Source, string> = {
  "provider-reported": "Reported by provider",
  measured: "Measured locally",
  estimated: "Estimated",
  heuristic: "Inferred",
  unavailable: "Not available",
};
/** Visible origin of a number: never let an estimate look like a measurement. */
export function Provenance({ source, observedAt, stale, note }: { source: Source; observedAt?: string | null; stale?: boolean; note?: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 text-[12.5px] text-muted" title={note}>
      <span className={cx(source === "estimated" ? "prov-estimated" : source === "measured" || source === "provider-reported" ? "prov-measured" : source === "heuristic" ? "prov-heuristic" : "")}>{SOURCE_LABEL[source]}</span>
      {observedAt ? <span>{ago(observedAt)}</span> : null}
      {stale ? <span className="font-medium text-signal">stale</span> : null}
    </span>
  );
}

export function Meter({ value, label, sub, thresholds = [80, 95], estimated, height = 8 }: { value: number | null; label?: ReactNode; sub?: ReactNode; thresholds?: number[]; estimated?: boolean; height?: number }) {
  const v = value === null ? null : Math.min(100, Math.max(0, value));
  const tone = v === null ? "bg-rule-strong" : v >= (thresholds[1] ?? 95) ? "bg-fail" : v >= (thresholds[0] ?? 80) ? "bg-signal" : "bg-ok rd-chart-hatch";
  return (
    <div className="space-y-1">
      {label ? (
        <div className="flex items-baseline justify-between gap-2 text-[13px]">
          <span>{label}</span>
          <span className="font-semibold tabular-nums">{v === null ? "–" : `${Math.round(v)}%`}</span>
        </div>
      ) : null}
      <div className={cx("w-full overflow-hidden rounded-full bg-rule", estimated && "outline-1 outline-dashed outline-rule-strong")} style={{ height }}>
        {v !== null ? <div className={cx("h-full rounded-full", tone, estimated && "opacity-60")} style={{ width: `${v}%` }} /> : null}
      </div>
      {sub ? <div>{sub}</div> : null}
    </div>
  );
}

export function Sparkline({ values, max, height = 36, className }: { values: (number | null)[]; max?: number; height?: number; className?: string }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return <div style={{ height }} className={className} />;
  const m = max ?? Math.max(...pts.map((p) => p[1]), 1);
  const w = 100;
  const step = w / Math.max(1, values.length - 1);
  const d = pts.map(([i, v], k) => `${k ? "L" : "M"}${(i * step).toFixed(2)},${(height - (v / m) * (height - 2) - 1).toFixed(2)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className={cx("w-full", className)} style={{ height }} aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// ---------- dialog ----------
export function Dialog({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="m-auto max-h-[calc(100dvh-24px)] w-[min(580px,calc(100vw-24px))] rounded-[var(--radius-panel)] border border-rule-strong bg-surface p-0 text-ink shadow-2xl backdrop:bg-[#0b171f]/65"
    >
      {open ? (
        <div>
          <div className="flex items-center justify-between gap-3 border-b border-rule px-5 py-3">
            <h2 id={headingId} className="min-w-0 wrap-anywhere text-[21px] font-bold tracking-tight">{title}</h2>
            <button type="button" aria-label="Close dialog" onClick={onClose} className="rd-icon-button">
              <X size={17} aria-hidden />
            </button>
          </div>
          <div className="space-y-4 px-5 py-4">{children}</div>
          {footer ? <div className="flex flex-wrap justify-end gap-2 border-t border-rule px-5 py-3">{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}

// ---------- actions ----------
export function useAction<A extends unknown[], R>(fn: (...a: A) => Promise<R>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [result, setResult] = useState<R | null>(null);
  const run = async (...a: A): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn(...a);
      setResult(r);
      return r;
    } catch (e) {
      setError(e as Error);
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, result, setError };
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: [T, ReactNode][] }) {
  return (
    <div role="tablist" className="mb-4 flex gap-1 overflow-x-auto border-b border-rule">
      {tabs.map(([id, label]) => (
        <button
          key={id}
          role="tab"
          aria-selected={value === id}
          onClick={() => onChange(id)}
          className={cx("-mb-px border-b-2 px-3 py-2 text-[13.5px] whitespace-nowrap", value === id ? "border-ink font-semibold text-ink" : "border-transparent text-muted hover:text-ink")}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
