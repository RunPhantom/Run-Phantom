import type { ReactNode } from "react";
import type { Rule, RuleResult } from "../../../../src/evaluations/protocol";
import { checkSentence, explainCheck } from "../evaluations/check-text";
import { StatusMark } from "./StatusMark";
import { providerName } from "./words";

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return <section aria-label={title} className="border-t border-rp-line-muted px-5 py-4 sm:px-6"><div className="mb-2 flex min-h-6 flex-wrap items-center justify-between gap-2"><h3 className="text-[13px] font-semibold text-rp-ink">{title}</h3>{aside}</div>{children}</section>;
}

type Graded = Pick<RuleResult, "status" | "reason" | "actual" | "expected">;
export const checkTitle = (rule: Rule) => rule.kind === "rubric" ? rule.rubric : checkSentence(rule);
export function CheckReason({ check, rule }: { check: Graded; rule: Rule }) {
  return <p className="line-clamp-4 min-w-0 break-words text-xs leading-5 text-rp-ink-muted">{explainCheck(rule, check)}</p>;
}

export function CheckRow({ rule, check, judgeWaiting }: { rule: Rule; check: Graded | null; judgeWaiting?: boolean }) {
  return <li className="flex items-start gap-2.5 py-2"><StatusMark status={judgeWaiting || !check ? "waiting" : check.status} word="hidden" className="mt-0.5" />
    <div className="min-w-0 flex-1"><p className="break-words text-[13px] leading-5 text-rp-ink"><span className="line-clamp-4">{checkTitle(rule)}</span></p>
      {rule.kind === "rubric" && <p className="break-words text-xs leading-5 text-rp-ink-muted">Decided by {providerName(rule.provider)}, {rule.model}. Passing score {rule.threshold}.</p>}
      {judgeWaiting ? <p className="text-xs leading-5 text-rp-ink-muted">The model judge reads the original run first.</p> : check && check.status !== "pass" && <CheckReason check={check} rule={rule} />}</div></li>;
}
