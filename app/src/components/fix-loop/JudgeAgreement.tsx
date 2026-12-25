import type { FixCheckPlan, JudgeLimit } from "../../../../src/evaluations/fix-loop-protocol";
import { ConsentFields, type JudgeAllowance } from "../evaluations/JudgeConsentPanel";
import { listed, PROVIDER_NAMES, sentText } from "../evaluations/judge-text";
import { plural } from "./words";

export type Agreement = Pick<JudgeAllowance, "maxCalls" | "maxCostUsd"> | "unlimited";
export const judgeCalls = ({ perRun, original }: FixCheckPlan["judge"], runs: number) => perRun * runs + original;
/** Everything that a permission covers. When any of it changes, the permission is asked for again. */
export const judgeQuestion = ({ judge, checks }: FixCheckPlan, runs: number) => JSON.stringify([judgeCalls(judge, runs), judge.limit, checks.filter(check => check.judge).map(check => check.rule)]);
/** A judge that only scores the answer. */
function scoringTargets(checks: FixCheckPlan["checks"]): JudgeLimit["targets"] {
  const targets = new Map(checks.flatMap(({ rule }) => rule.kind === "rubric" ? [[`${rule.provider}:${rule.model}`, { provider: rule.provider, model: rule.model, sends: ["request", "messages", "response", "requirements"] } satisfies JudgeLimit["targets"][number]] as const] : []));
  return [...targets.values()];
}

/** Says what a model judge would receive and cost, and asks for permission. */
export function JudgeAgreement({ plan: { judge, checks }, runs, agreed, onChange }: { plan: FixCheckPlan; runs: number; agreed: boolean; onChange: (value: Agreement | null) => void }) {
  const { limit } = judge, targets = limit?.targets ?? scoringTargets(checks), calls = judgeCalls(judge, runs);
  return <div className="mt-4 space-y-3 rounded-sm border border-rp-line p-4 text-[13px] leading-5 text-rp-ink">
    <p className="font-medium">Up to {plural(calls, "judge call")}</p>
    <ul className="space-y-2">{targets.map(({ provider, model, sends }) => <li key={`${provider}:${model}`} className="text-xs leading-5">
      <span className="font-medium [overflow-wrap:anywhere]">{provider === "local" ? "Local" : PROVIDER_NAMES[provider]}, {model}</span>
      <span className="block text-rp-ink-muted">{provider === "local" ? "Stays on this machine: " : "Receives "}{sentText(sends)}.</span></li>)}</ul>
    {limit?.withoutSystemPrompt && <p className="text-xs leading-5 text-rp-warning">The original run has no captured system prompt, so the judge does not see your agent&apos;s own rules there.</p>}
    {limit ? <ConsentFields calls={calls} maximumCostUsd={limit.perRunUsd === null ? null : limit.perRunUsd * (runs + (judge.original ? 1 : 0))} targets={targets} minimumUsd={limit.minimumUsd} onChange={value => onChange(value && { maxCalls: value.maxCalls, maxCostUsd: value.maxCostUsd })} />
      : <label className="flex min-h-11 items-start gap-2.5"><input type="checkbox" checked={agreed} onChange={event => onChange(event.target.checked ? "unlimited" : null)} className="mt-0.5 size-4 shrink-0 accent-[color:var(--rp-blue)]" />
        <span>Send this to {listed([...new Set(targets.map(target => PROVIDER_NAMES[target.provider]))])}. It uses your saved key, and there is no cost limit.</span></label>}
  </div>;
}
