import { useEffect, useState } from "react";
import { Check, Circle, CircleHelp, Copy, X } from "lucide-react";
import type { Status } from "../../../../src/evaluations/protocol";
import { Button } from "../ui/button";

export const OUTCOME_WORDS: Readonly<Record<Status, string>> = { pass: "Passed", fail: "Failed", inconclusive: "Could not check" };
const icons = { pass: Check, fail: X, inconclusive: CircleHelp };

/** Icon and words, so a result never depends on colour. `quiet` keeps the words for assistive technology only. */
export function Outcome({ status, text, quiet = false }: { status: Status | null; text?: string; quiet?: boolean }) {
  const Icon = status ? icons[status] : Circle, words = text ?? (status ? OUTCOME_WORDS[status] : "Waiting");
  return <span className="results-outcome" data-outcome={status ?? "waiting"}><Icon aria-hidden="true" /><span className={quiet ? "sr-only" : undefined}>{words}</span></span>;
}

export function CopyText({ text, label, variant = "outline", disabled = false }: { text: string; label: string; variant?: "outline" | "ghost"; disabled?: boolean }) {
  const [state, setState] = useState<"" | "copied" | "blocked">("");
  useEffect(() => { if (state !== "copied") return; const timer = setTimeout(() => setState(""), 2000); return () => clearTimeout(timer); }, [state]);
  return <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
    <Button type="button" size="sm" variant={variant} disabled={disabled} onClick={() => { void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => setState("copied"), () => setState("blocked")); }}>
      {state === "copied" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}{state === "copied" ? "Copied" : label}</Button>
    <span role="status" className={state === "blocked" ? "evaluation-meta select-all [overflow-wrap:anywhere]" : "sr-only"}>{state === "copied" ? `${label}: copied` : state === "blocked" ? text : ""}</span>
  </span>;
}

export const day = (time: number) => new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short" });
export const moment = (time: number) => new Date(time).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
export const message = (cause: unknown) => cause instanceof Error && cause.message ? cause.message : "That did not work. Try again.";
