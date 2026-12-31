import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { EVALUATION_LIMITS as L } from "../../../../src/evaluations/protocol";
import type { JudgeConsent, JudgeEstimate, JudgeInput, RubricRule } from "../../api/evaluations-b";
import { judgesApi } from "../../api/evaluations-b";
import type { Assignment } from "../../api/evaluations";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Field } from "./field";
import { ceilUsd, listed, PROVIDER_NAMES, sentText, usd } from "./judge-text";

/** The limit that covers every call, or null when no limit can be enforced. */
export const suggestedLimit = (maximumCostUsd: number | null): number | null => maximumCostUsd === null ? null : Math.min(L.MAX_JUDGE_COST_USD, ceilUsd(maximumCostUsd));
export interface JudgeAllowance extends JudgeConsent { reuse: boolean }
export const NO_PRICE = "No price is known for this model, so a limit cannot be enforced. Choose another model.";

/**
 * A permission belongs to the box on the screen. A new box is empty, so whatever the caller still holds for the same
 * calls is taken back before the box can be seen.
 */
function useEmptyStart(onChange: (value: JudgeAllowance | null) => void) {
  const clear = useRef(() => onChange(null));
  useLayoutEffect(() => { clear.current(); }, []);
}

/**
 * A limit and a permission for one set of calls. The caller gives this a new key whenever the calls change, so that a
 * permission never carries over to something the person has not seen.
 */
export function ConsentFields({ calls, maximumCostUsd, targets, onChange, allowReuse = false, minimumUsd = 0 }: {
  /** The lowest limit that is of use. A lower one is refused. */ minimumUsd?: number;
  calls: number; maximumCostUsd: number | null; targets: ReadonlyArray<{ provider: RubricRule["provider"]; model: string; sends: readonly JudgeInput[] }>;
  onChange: (value: JudgeAllowance | null) => void; allowReuse?: boolean;
}) {
  useEmptyStart(onChange);
  const minimum = ceilUsd(minimumUsd), suggested = suggestedLimit(maximumCostUsd), note = useId();
  const [text, setText] = useState(suggested === null ? "" : String(suggested)), [allowed, setAllowed] = useState(false), [reuse, setReuse] = useState(false);
  const limit = Number(text), valid = text.trim() !== "" && Number.isFinite(limit) && limit >= minimum && limit <= L.MAX_JUDGE_COST_USD;
  const priced = targets.some(target => target.provider !== "local"), destinations = listed([...new Set(targets.map(target => PROVIDER_NAMES[target.provider]))]);
  if (suggested === null) return <p role="alert" className="text-13 text-rp-danger">{NO_PRICE}</p>;
  const update = (next: { text?: string; allowed?: boolean; reuse?: boolean }) => {
    const value = next.text ?? text, amount = Number(value), usable = value.trim() !== "" && Number.isFinite(amount) && amount >= minimum && amount <= L.MAX_JUDGE_COST_USD;
    const permitted = (next.allowed ?? allowed) && usable;
    setText(value); setAllowed(permitted); setReuse(next.reuse ?? reuse);
    onChange(permitted ? { maxCalls: Math.min(L.MAX_JUDGE_CALLS, Math.max(1, calls)), maxCostUsd: priced ? amount : 0, reuse: next.reuse ?? reuse } : null);
  };
  return <div className="space-y-3">
    {priced && <Field label="Cost limit (USD)" hint={limit < (maximumCostUsd ?? 0) && valid ? "This may not cover every call. Checks after the limit will show as could not check." : "The highest possible price of each call is held before it is sent, so the limit cannot be passed."}>
      <Input className="max-w-40" type="number" min={minimum} max={L.MAX_JUDGE_COST_USD} step="any" value={text} aria-invalid={!valid} onChange={event => update({ text: event.target.value, allowed: false })} /></Field>}
    {!valid && priced && <p role="alert" className="text-13 text-rp-danger">Enter a limit from {minimum} to {L.MAX_JUDGE_COST_USD} USD.</p>}
    {allowReuse && priced && <label className="judge-option"><input type="checkbox" checked={reuse} onChange={event => update({ reuse: event.target.checked, allowed: false })} />Reuse results for identical evidence from the last 30 days</label>}
    <label className="judge-option"><input type="checkbox" checked={allowed} disabled={!valid} aria-describedby={note} onChange={event => update({ allowed: event.target.checked })} />
      <span>{priced ? `Send this to ${destinations}, for at most ${valid ? usd(limit) : "the limit above"}` : "Use the local model. Not priced."}</span></label>
    <p id={note} className="rp-field-hint">{priced ? "Uses your saved key, and you pay for these calls. " : ""}This permission covers only what is listed here.</p>
  </div>;
}

export function JudgePlan({ estimate }: { estimate: Pick<JudgeEstimate, "calls" | "maximumCostUsd" | "targets"> }) {
  return <>
    <div className="flex flex-wrap justify-between gap-1 font-medium"><p>{plural(estimate.calls, "judge call")}</p>
      <span className="rp-num">{estimate.targets.every(target => target.provider === "local") ? "Not priced" : estimate.maximumCostUsd === null ? "Price unknown" : `At most ${usd(ceilUsd(estimate.maximumCostUsd))}`}</span></div>
    <ul className="space-y-2">{estimate.targets.map(target => <li key={`${target.provider}:${target.model}`} className="text-xs leading-relaxed">
      <span className="font-medium [overflow-wrap:anywhere]">{target.provider === "local" ? "Local" : PROVIDER_NAMES[target.provider]} · {target.model} · {plural(target.calls, "call")}</span>
      <span className="block text-rp-ink-muted">{target.provider === "local" ? "Stays on this machine: " : "Sends "}{sentText(target.sends)}.</span></li>)}</ul>
  </>;
}

export function CannotPass({ checks }: { checks: JudgeEstimate["cannotPass"] }) {
  if (!checks.length) return null;
  return <details><summary>{plural(checks.length, "check")} can fail but not pass, because a part of the run was not recorded</summary>
    <ul className="mt-2 space-y-1 text-xs">{checks.map((item, index) => <li key={index}><span className="font-medium">{item.caseName}</span>: {item.reason}</li>)}</ul></details>;
}

export function MissingPrompts({ names }: { names: readonly string[] }) {
  if (!names.length) return null;
  return <p role="status" className="judge-warning">{plural(names.length, "case")} without a captured system prompt: {names.join(", ")}. The judge will not see your agent&apos;s own rules there.</p>;
}

/** Shows what the chosen runs would send before anything leaves this machine, and asks for permission. */
export function JudgeConsentPanel({ selection, onChange }: { selection: { datasetId: string; version: number; assignments: Assignment[] }; onChange: (value: JudgeAllowance | null) => void }) {
  useEmptyStart(onChange);
  const estimate = useQuery({ queryKey: ["evaluations", "judge-estimate", selection], queryFn: ({ signal }) => judgesApi.estimate(selection, signal), retry: false, gcTime: 0, staleTime: Infinity });
  const { data } = estimate, nothing = data?.calls === 0;
  // The service asks for a limit whenever a case has a judge check, also when none of them will call a model.
  useEffect(() => { if (nothing) onChange({ maxCalls: 1, maxCostUsd: 0, reuse: false }); }, [nothing, onChange]);
  return <section aria-label="Model judge" className="judge-consent">
    {estimate.isLoading ? <p role="status">Working out what the judge would receive…</p>
      : estimate.isError ? <div role="alert" className="space-y-2"><p className="text-rp-danger">The judge calls could not be worked out. {estimate.error.message}</p><Button type="button" size="sm" variant="outline" onClick={() => void estimate.refetch()}>Try again</Button></div>
        : data && <>
          {nothing ? <p className="font-medium">No judge call will be made</p> : <JudgePlan estimate={data} />}
          {data.notSent.length > 0 && <details open={nothing}><summary>{plural(data.notSent.length, "check")} cannot be judged and {data.notSent.length === 1 ? "sends" : "send"} nothing</summary>
            <ul className="mt-2 space-y-1 text-xs">{data.notSent.map(item => <li key={`${item.caseId}:${item.check}`}><span className="font-medium">{item.caseName}</span>: {item.reason}</li>)}</ul></details>}
          <CannotPass checks={data.cannotPass} />
          <MissingPrompts names={data.withoutSystemPrompt} />
          {!nothing && <ConsentFields calls={data.calls} maximumCostUsd={data.maximumCostUsd} targets={data.targets} onChange={onChange} allowReuse />}
        </>}
  </section>;
}
