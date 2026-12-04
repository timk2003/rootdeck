"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { Button, cx } from "./ui";

export function WizardProgress({ steps, step }: { steps: readonly string[]; step: number }) {
  return (
    <ol aria-label="Setup progress" className="grid gap-2 text-[12px] leading-tight" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((label, index) => (
        <li key={label} aria-current={index === step ? "step" : undefined} className={cx("flex min-w-0 flex-col gap-2 rounded-md border-t-[3px] pt-2 sm:flex-row sm:items-center", index <= step ? "border-ok font-bold text-ink" : "border-rule text-muted")}>
          <span className={cx("grid size-5 shrink-0 place-items-center rounded-full text-[11px]", index <= step ? "bg-accent text-accent-ink" : "bg-paper")}>
            {index < step ? <Check size={12} aria-label="Completed" /> : index + 1}
          </span>
          {label}
        </li>
      ))}
    </ol>
  );
}

export function WizardForm({ steps, onSubmit, onClose, submitLabel, busy, blocked, nextBlocked, feedback }: {
  steps: { label: string; content: ReactNode }[];
  onSubmit: (data: FormData) => void | Promise<unknown>;
  onClose: () => void;
  submitLabel: string | null;
  busy?: boolean;
  blocked?: boolean;
  nextBlocked?: boolean;
  feedback?: ReactNode;
}) {
  const [step, setStep] = useState(0);
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const last = step === steps.length - 1;
  const shouldFocus = useRef(false);
  useEffect(() => {
    if (shouldFocus.current) heading.current?.focus();
  }, [step]);
  const move = (next: number) => {
    shouldFocus.current = true;
    setStep(next);
  };
  return (
    <form className="space-y-5" noValidate onSubmit={(event) => {
      event.preventDefault();
      if (busy || (last ? blocked : nextBlocked)) return;
      const form = event.currentTarget;
      const invalid = form.querySelector<HTMLInputElement>("fieldset:not([hidden]) :invalid:is(input,select,textarea)");
      if (invalid) {
        invalid.reportValidity();
        return;
      }
      if (!last) move(step + 1);
      else if (submitLabel) void onSubmit(new FormData(form));
    }}>
      <WizardProgress steps={steps.map(({ label }) => label)} step={step} />
      <h3 ref={heading} id={titleId} tabIndex={-1} className="text-lg font-bold tracking-tight">{steps[step]?.label}</h3>
      {steps.map(({ label, content }, index) => (
        <fieldset key={label} hidden={index !== step} aria-labelledby={index === step ? titleId : undefined} className="min-w-0 space-y-3">
          {content}
        </fieldset>
      ))}
      {feedback}
      <div className="flex flex-wrap justify-between gap-2 border-t border-rule pt-4">
        <Button type="button" variant="ghost" disabled={busy} onClick={step ? () => move(step - 1) : onClose}>
          {step ? <><ArrowLeft size={15} />Back</> : "Cancel"}
        </Button>
        {!last || submitLabel ? <Button type="submit" variant="primary" busy={busy} disabled={last ? blocked : nextBlocked}>
          {last ? submitLabel : <>Continue <ArrowRight size={15} /></>}
        </Button> : null}
      </div>
    </form>
  );
}
