import type { FixCheckPlan } from "../../../../src/evaluations/fix-loop-protocol";
import { EVALUATION_LIMITS } from "../../../../src/evaluations/protocol";
import { ConsentFields, type JudgeAllowance } from "../evaluations/JudgeConsentPanel";
import { PROVIDER_NAMES, sentText } from "../evaluations/judge-text";
import { plural } from "./words";

/** New runs may be longer than the original, so the suggested limit leaves room for twice its cost. */
const ROOM = 2;
export type Agreement = Pick<JudgeAllowance, "maxCalls" | "maxCostUsd"> | "unlimited";
export const judgeCalls = ({ perRun, original }: FixCheckPlan["judge"], runs: number) => perRun * runs + original;
/** Everything that a permission covers. When any of it changes, the permission is asked for again. */
export const judgeQuestion = ({ judge, checks }: FixCheckPlan, runs: number) => JSON.stringify([judgeCalls(judge, runs), judge.cost, checks.filter(check => check.judge).map(check => check.rule)]);

/** Says what a model judge would receive and cost, and asks for permission. */
export function JudgeAgreement({ judge, runs, agreed, onChange }: { judge: FixCheckPlan["judge"]; runs: number; agreed: boolean; onChange: (value: Agreement | null) => void }) {
  const { cost: { perRunUsd, originalUsd, needsLimit, targets, withoutSystemPrompt } } = judge, calls = judgeCalls(judge, runs);
  const priced = perRunUsd !== null && originalUsd !== null;
  return <div className="mt-4 space-y-3 rounded-sm border border-rp-line p-4 text-[13px] leading-5 text-rp-ink">
    <p className="font-medium">Up to {plural(calls, "judge call")}</p>
    <ul className="space-y-2">{targets.map(({ provider, model, sends }) => <li key={`${provider}:${model}`} className="text-xs leading-5">
      <span className="font-medium [overflow-wrap:anywhere]">{provider === "local" ? "Local" : PROVIDER_NAMES[provider]}, {model}</span>
      <span className="block text-rp-ink-muted">{provider === "local" ? "Stays on this machine: " : "Receives "}{sentText(sends)}.</span></li>)}</ul>
    {withoutSystemPrompt && <p className="text-xs leading-5 text-rp-warning">The original run has no captured system prompt, so the judge does not see your agent&apos;s own rules there.</p>}
    {priced || needsLimit ? <ConsentFields calls={calls} maximumCostUsd={priced ? Math.min(EVALUATION_LIMITS.MAX_JUDGE_COST_USD, originalUsd + perRunUsd * runs * ROOM) : null} targets={targets}
      onChange={value => onChange(value && { maxCalls: value.maxCalls, maxCostUsd: value.maxCostUsd })} />
      : <label className="flex min-h-11 items-start gap-2.5"><input type="checkbox" checked={agreed} onChange={event => onChange(event.target.checked ? "unlimited" : null)} className="mt-0.5 size-4 shrink-0 accent-[color:var(--rp-blue)]" />
        <span>Send this without a cost limit. No price is known for this model.</span></label>}
  </div>;
}
