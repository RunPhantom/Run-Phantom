import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { experimentsApi } from "../../api/evaluations-c";
import { EVALUATION_LIMITS as L, type Experiment, type JudgeConsent, type RegradePlan, type RegradeRequest } from "../../../../src/evaluations/protocol";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog";
import { Input } from "../ui/input";
import { useReturnFocus } from "../ui/confirm-dialog";
import { Field } from "./field";
import { CannotPass } from "./JudgeConsentPanel";
import { ceilUsd, judgeConsentText, promptJudgeText, tooManyCalls, usd } from "./judge-text";
import { message } from "./outcome";

const isPriced = (targets: RegradePlan["judge"]["targets"]) => targets.some(target => target.provider !== "local");
/** A limit that covers every call, or the usual one when no price is known. */
export const startingLimit = (maximum: number | null | undefined): string => maximum ? String(Math.min(L.MAX_JUDGE_COST_USD, ceilUsd(maximum))) : "0.50";

/** What leaves the machine and the most it may cost. Nothing is sent before the box is ticked. */
export function JudgeLimit({ calls, targets, promptRun = false, estimate, maximum, cost, onCost, agreed, onAgreed }: { calls: number; promptRun?: boolean; targets: RegradePlan["judge"]["targets"]; estimate: number | null; /** Left out when the runs to judge are not chosen yet. */ maximum?: number | null; cost: string; onCost: (value: string) => void; agreed: boolean; onAgreed: (value: boolean) => void }) {
  return <fieldset className="regrade-judge space-y-3"><legend className="sr-only">Model judge</legend>
    {calls > L.MAX_JUDGE_CALLS && <p role="alert" className="text-rp-danger">{tooManyCalls(calls)}</p>}
    <p>{plural(calls, "model judge call")}. {!isPriced(targets) ? "The local model is not priced." : `${maximum === undefined ? "The cost depends on the runs you choose." : maximum === null ? "No price is known for this model." : `${calls === 1 ? "It costs" : "They cost"} at most ${usd(ceilUsd(maximum))}.`}${estimate === null ? "" : ` The same ${calls === 1 ? "question" : "questions"} cost ${usd(estimate)} before.`}`}</p>
    {isPriced(targets) && <Field label="Most it may cost (USD)"><Input type="number" inputMode="decimal" min={0} max={5} step="0.01" value={cost} onChange={event => onCost(event.target.value)} /></Field>}
    <label className="flex items-start gap-2"><input type="checkbox" checked={agreed} onChange={event => onAgreed(event.target.checked)} /><span>{promptRun ? promptJudgeText(targets) : judgeConsentText(targets)}</span></label>
  </fieldset>;
}
export function consentOf(calls: number, cost: string, agreed: boolean): JudgeConsent | null {
  const maxCostUsd = Number(cost);
  return agreed && calls <= L.MAX_JUDGE_CALLS && cost.trim() !== "" && Number.isFinite(maxCostUsd) && maxCostUsd >= 0 && maxCostUsd <= 5 ? { maxCalls: calls, maxCostUsd } : null;
}

const names = (list: string[]) => list.length > 5 ? `${list.slice(0, 5).join(", ")} and ${list.length - 5} more` : list.join(", ");

export function RegradeDialog({ experiment, mode, onClose, onStarted }: { experiment: Pick<Experiment, "id" | "name" | "datasetVersion" | "origin">; mode: RegradeRequest["mode"]; onClose: () => void; onStarted: (next: Experiment) => void }) {
  const reasonId = useId(), focus = useReturnFocus();
  const plan = useQuery({ queryKey: ["evaluations", "regrade-plan", experiment.id, mode], queryFn: ({ signal }) => experimentsApi.regradePlan(experiment.id, mode === "unfinished" ? { version: experiment.datasetVersion, mode } : {}, signal), retry: false, gcTime: 0, staleTime: 0 });
  const [typedCost, setCost] = useState<string | null>(null), [agreed, setAgreed] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const data = plan.data, cost = typedCost ?? startingLimit(data?.judge.maximumCostUsd), calls = data?.judge.calls ?? 0, consent = calls ? consentOf(calls, cost, agreed) : null;
  const pick = (evidence: string) => data?.cases.filter(item => item.evidence === evidence) ?? [];
  const waiting = pick("needsRun"), inputs = pick("inputChanged"), added = pick("newCase"), changed = data?.cases.filter(item => item.rulesChanged) ?? [], reasons = [...new Set(waiting.map(item => item.reason))];
  async function start() {
    if (!data) return;
    setBusy(true); setError("");
    try {
      onStarted(await experimentsApi.regrade(experiment.id, { name: `${experiment.name} · ${mode === "unfinished" ? "retried" : `regraded r${data.toVersion}`}`.slice(0, 128), version: data.toVersion, mode, ...(added.length || waiting.length ? { allowMissing: true } : {}), ...(consent ? { judgeConsent: consent } : {}) }));
    } catch (cause) { setError(message(cause)); setBusy(false); }
  }
  const line = (label: string, items: Array<{ caseName: string }>) => !!items.length && <li><strong>{label}:</strong> {names(items.map(item => item.caseName))}</li>;
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogContent title={mode === "unfinished" ? "Retry unfinished checks" : data ? `Regrade with revision ${data.toVersion}` : "Regrade"} className="evaluation-dialog-body"
      description={mode === "unfinished" ? "Asks again only what never got an answer. Finished answers are kept." : "Uses the saved evidence and makes no agent calls. The original experiment stays as it is."}
      onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}>
      <div className="mt-4 space-y-3">
        {plan.isLoading && <p role="status">Checking the saved evidence…</p>}
        {plan.error && <div role="alert" className="evaluation-alert"><span>{plan.error.message}</span><Button size="sm" variant="outline" onClick={() => void plan.refetch()}>Try again</Button></div>}
        {data && <><ul className="space-y-2 [overflow-wrap:anywhere]">
          {line("Checks changed", changed)}{line("New, no run yet", added)}{!!data.removedCases.length && <li><strong>Removed:</strong> {names(data.removedCases)}</li>}
          {line("Input changed, will show as could not check", inputs)}{line("Needs a new run, will show as could not check", waiting)}
          {!changed.length && !added.length && !data.removedCases.length && !inputs.length && !waiting.length && <li>{plural(data.cases.length, "case")}, all with usable saved evidence.</li>}</ul>
          {reasons.map(reason => reason && <p key={reason} className="evaluation-meta">{reason}</p>)}
          {!!calls && <JudgeLimit calls={calls} targets={data.judge.targets} promptRun={experiment.origin === "promptRun"} estimate={data.judge.estimatedCostUsd} maximum={data.judge.maximumCostUsd} cost={cost} onCost={setCost} agreed={agreed} onAgreed={setAgreed} />}
          <CannotPass checks={data.judge.cannotPass} /></>}
        {error && <p role="alert" className="text-rp-danger">{error}</p>}
        {!!calls && !consent && <p id={reasonId} className="evaluation-hint">{isPriced(data!.judge.targets) ? "Set a limit up to $5 and tick the box to continue." : "Tick the box to continue."}</p>}
      </div>
      <DialogFooter><DialogClose asChild><Button variant="secondary" disabled={busy}>Cancel</Button></DialogClose>
        <Button loading={busy} disabled={!data || !!calls && !consent} aria-describedby={calls && !consent ? reasonId : undefined} onClick={() => void start()}>{mode === "unfinished" ? "Retry checks" : `Regrade ${plural(data?.cases.length ?? 0, "case")}`}</Button></DialogFooter>
    </DialogContent></Dialog>;
}
