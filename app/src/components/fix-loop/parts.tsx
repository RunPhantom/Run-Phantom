import type { ReactNode } from "react";
import { Check, CircleHelp, Circle, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Rule, RuleResult, Status } from "../../../../src/evaluations/protocol";
import { checkSentence } from "../evaluations/check-text";
import { providerName, shownValue, STATUS_WORD } from "./words";

const LOOK = { pass: [Check, "text-rp-success"], fail: [X, "text-rp-danger"], inconclusive: [CircleHelp, "text-rp-warning"], waiting: [Circle, "text-rp-ink-subtle"] } as const;

/** `word="none"` is for a mark whose own line already says the status, so a screen reader does not hear it twice. */
export function StatusMark({ status, word = "shown", className }: { status: Status | "running" | "waiting"; word?: "shown" | "hidden" | "none"; className?: string }) {
  const text = status === "running" ? "Running" : status === "waiting" ? "Waiting" : STATUS_WORD[status];
  const label = word === "none" ? null : <span className={word === "shown" ? undefined : "sr-only"}>{text}</span>;
  if (status === "running") return <span className={cn("inline-flex items-center gap-1.5 font-medium text-rp-blue", className)}><span aria-hidden="true" className="pulse-dot mx-1 size-2 shrink-0 rounded-full bg-current" />{label}</span>;
  const [Icon, tone] = LOOK[status];
  return <span className={cn("inline-flex items-center gap-1.5 font-medium", tone, className)}><Icon aria-hidden="true" className="size-4 shrink-0" />{label}</span>;
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return <section aria-label={title} className="border-t border-rp-line-muted px-5 py-4 sm:px-6"><div className="mb-2 flex min-h-6 flex-wrap items-center justify-between gap-2"><h3 className="text-[13px] font-semibold text-rp-ink">{title}</h3>{aside}</div>{children}</section>;
}

/** The sentence of a failed check never holds the value. The app adds it here, where reports cannot copy it from. */
export function CheckReason({ check, rule }: { check: Pick<RuleResult, "status" | "reason" | "actual" | "expected">; rule?: Rule }) {
  const found = shownValue(check.actual), wanted = shownValue(check.expected);
  // For a text check the label and the two values say everything.
  const plain = rule?.kind === "output" && check.status === "fail" && !!found && !!wanted;
  return <div className="min-w-0 text-xs leading-5 text-rp-ink-muted">{!plain && <p className="line-clamp-4 break-words">{check.reason}</p>}
    {check.status === "fail" && (found || wanted) && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
      {wanted && <><dt>Expected</dt><dd className="break-words text-rp-ink-soft">{wanted}</dd></>}
      {found && <><dt>Found</dt><dd className="break-words text-rp-ink-soft">{found}</dd></>}</dl>}</div>;
}

export function CheckRow({ rule, check, judgeWaiting }: { rule: Rule; check: Pick<RuleResult, "status" | "reason" | "actual" | "expected"> | null; judgeWaiting?: boolean }) {
  return <li className="flex items-start gap-2.5 py-2"><StatusMark status={judgeWaiting || !check ? "waiting" : check.status} word="hidden" className="mt-0.5" />
    <div className="min-w-0 flex-1"><p className="break-words text-[13px] leading-5 text-rp-ink">{rule.kind === "rubric" ? <span className="line-clamp-4">{rule.rubric}</span> : checkSentence(rule)}</p>
      {rule.kind === "rubric" && <p className="break-words text-xs leading-5 text-rp-ink-muted">Decided by {providerName(rule.provider)}, {rule.model}. Passing score {rule.threshold}.</p>}
      {judgeWaiting ? <p className="text-xs leading-5 text-rp-ink-muted">The model judge reads the original run first.</p> : check && check.status !== "pass" && <CheckReason check={check} rule={rule} />}</div></li>;
}
