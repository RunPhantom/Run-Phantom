import { useState } from "react";
import type { LiveJudging, Rule } from "../../../../src/evaluations/protocol";
import { EVALUATION_LIMITS as L } from "../../../../src/evaluations/protocol";
import { Input } from "../ui/input";
import { Field, Select } from "./field";
import { judgeConsentText, judgeTargets } from "./judge-text";

const SHARES = [100, 50, 25, 10, 5, 1];
export const shareText = (percent: number) => percent === 100 ? "every run" : `${percent}% of the runs`;

export interface JudgingDraft { share: string; cost: string; calls: string; /** The sentence that the person agreed to. Another judge makes another sentence. */ agreedTo: string }
export const judgingDraft = (saved: LiveJudging | undefined, rules: readonly Rule[]): JudgingDraft =>
  ({ share: String(saved?.samplePercent ?? 100), cost: String(saved?.maxCostUsdPerDay ?? "0.50"), calls: String(saved?.maxCallsPerDay ?? 200), agreedTo: saved ? judgeConsentText(judgeTargets(rules)) : "" });
/** Throws with what is missing. Undefined when no check asks a model. */
export function readJudging({ share, cost, calls, agreedTo }: JudgingDraft, rules: readonly Rule[]): LiveJudging | undefined {
  const targets = judgeTargets(rules);
  if (!targets.length) return undefined;
  const priced = targets.some(target => target.provider !== "local"), maxCostUsdPerDay = priced ? Number(cost) : 0, maxCallsPerDay = Number(calls);
  if (priced && (!cost.trim() || !(maxCostUsdPerDay > 0) || maxCostUsdPerDay > L.MAX_JUDGE_COST_USD)) throw new Error(`The cost for each day must be more than $0 and at most $${L.MAX_JUDGE_COST_USD}.`);
  if (!Number.isInteger(maxCallsPerDay) || maxCallsPerDay < 1 || maxCallsPerDay > L.MAX_JUDGE_CALLS) throw new Error(`The calls for each day must be a whole number from 1 to ${L.MAX_JUDGE_CALLS}.`);
  if (agreedTo !== judgeConsentText(targets)) throw new Error("Tick the box that says what the model gets to read.");
  return { samplePercent: Number(share), maxCallsPerDay, maxCostUsdPerDay };
}

/** Which runs a model reads, and the most that may cost. */
export function LiveJudgingFields({ rules, draft, onChange, disabled }: { rules: readonly Rule[]; draft: JudgingDraft; onChange: (draft: JudgingDraft) => void; disabled: boolean }) {
  const targets = judgeTargets(rules), text = judgeConsentText(targets), priced = targets.some(target => target.provider !== "local");
  const [shares] = useState(() => [...new Set([...SHARES, Number(draft.share)])].sort((a, b) => b - a));
  const set = (patch: Partial<JudgingDraft>) => onChange({ ...draft, ...patch });
  return <fieldset className="live-judging" disabled={disabled}><legend className="rp-field-label">What the model judge may do</legend>
    <div className="live-judging-row">
      <Field label="Runs to check"><Select value={draft.share} onChange={event => set({ share: event.target.value })}>{shares.map(share => <option key={share} value={share}>{share === 100 ? "Every run" : `${share}%, picked at random`}</option>)}</Select></Field>
      {priced && <Field label="Most it may cost per day (USD)"><Input type="number" inputMode="decimal" min={0.01} max={L.MAX_JUDGE_COST_USD} step="0.01" value={draft.cost} onChange={event => set({ cost: event.target.value })} /></Field>}
      <Field label="Most calls per day"><Input type="number" inputMode="numeric" min={1} max={L.MAX_JUDGE_CALLS} step="1" value={draft.calls} onChange={event => set({ calls: event.target.value })} /></Field>
    </div>
    <p className="evaluation-hint">{draft.share === "100" ? "" : "The share counts for the whole check. For rules that every run has to meet, make a second live check. "}The model is asked only when all other checks passed. At a limit it stops until the next day, and the runs in between count as missed.</p>
    <label className="flex items-start gap-2"><input type="checkbox" checked={draft.agreedTo === text} onChange={event => set({ agreedTo: event.target.checked ? text : "" })} /><span>{text}</span></label>
  </fieldset>;
}
