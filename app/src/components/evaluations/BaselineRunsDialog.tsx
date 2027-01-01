import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { evaluationsApi } from "../../api/evaluations";
import { experimentsApi, RefusedError } from "../../api/evaluations-c";
import type { Assignment, RegradePlan } from "../../../../src/evaluations/protocol";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog";
import { Field, Select } from "./field";
import { message } from "./outcome";
import { consentOf, JudgeLimit } from "./RegradeDialog";
import { moment } from "../../utils/dates";

/** Fills the gaps of a baseline with captured runs. The daemon refuses a run for a case that already has usable evidence. */
export function BaselineRunsDialog({ plan, name, exclude, earlier, onClose, onDone }: { plan: RegradePlan; name: string; exclude: ReadonlySet<string>;
  /** Runs that were added before. Every regrade starts from the approved experiment, so they are sent again. */
  earlier: readonly Assignment[]; onClose: () => void; onDone: () => void }) {
  const gaps = plan.cases.filter(item => item.acceptsRun), focus = useReturnFocus();
  const matches = useQuery({ queryKey: ["evaluations", "candidates", plan.datasetId, plan.toVersion], queryFn: ({ signal }) => evaluationsApi.candidates(plan.datasetId, plan.toVersion, signal), retry: 1, gcTime: 0 });
  const [chosen, setChosen] = useState<Record<string, string>>(() => Object.fromEntries(earlier.map(item => [item.caseId, item.runId]))), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [failing, setFailing] = useState<string[]>([]), [accepted, setAccepted] = useState(false), [calls, setCalls] = useState(0), [cost, setCost] = useState("0.50"), [agreed, setAgreed] = useState(false);
  const consent = calls ? consentOf(calls, cost, agreed) : null;
  function choose(caseId: string, runId: string) { setChosen({ ...chosen, [caseId]: runId }); setFailing([]); setAccepted(false); setCalls(0); setAgreed(false); setError(""); }
  const index = new Map(plan.cases.map((item, at) => [item.caseId, at])), runs = (caseId: string) => matches.data?.matches.filter(item => item.caseIndexes.includes(index.get(caseId)!) && !exclude.has(item.runId)).slice(0, 20) ?? [];
  const added = (caseId: string) => earlier.find(item => item.caseId === caseId);
  const picked = gaps.filter(item => chosen[item.caseId]);
  async function start() {
    setBusy(true); setError("");
    try {
      await experimentsApi.regrade(plan.experimentId, { name, version: plan.toVersion, mode: "rules", allowMissing: true, ...(accepted ? { acceptFailures: true } : {}), ...(consent ? { judgeConsent: consent } : {}), ...(picked.length ? { assignments: picked.map(({ caseId }) => {
        const known = added(caseId), run = runs(caseId).find(item => item.runId === chosen[caseId]);
        if (known?.runId === chosen[caseId]) return known;
        return { caseId, runId: run!.runId, expectedUpdatedAt: run!.updatedAt, expectedSnapshotTag: run!.snapshotTag };
      }) } : {}) });
      onDone();
    } catch (cause) {
      setBusy(false);
      if (cause instanceof RefusedError && cause.code === "knownFailures") setFailing(cause.cases);
      else if (cause instanceof RefusedError && cause.code === "needsConsent") setCalls(cause.calls);
      else setError(message(cause));
    }
  }
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}><DialogContent title="Add baseline runs" className="evaluation-dialog-body" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}
    description="Choose a captured run of the baseline version for each case. Runs of the candidate are not offered.">
    <div className="mt-4 space-y-4">
      {matches.isLoading && <p role="status">Looking for runs with the same input…</p>}
      {matches.error && <div role="alert" className="evaluation-alert"><span>{matches.error.message}</span><Button size="sm" variant="outline" onClick={() => void matches.refetch()}>Try again</Button></div>}
      {matches.data && gaps.map(item => { const known = added(item.caseId), own = runs(item.caseId).filter(run => run.runId !== known?.runId), some = own.length > 0 || !!known; return <Field key={item.caseId} label={item.caseName} hint={some ? item.reason ?? undefined : "No captured run has this input yet. Run the baseline version once more."}>
        <Select value={chosen[item.caseId] ?? ""} disabled={!some} onChange={event => choose(item.caseId, event.target.value)}><option value="">No run</option>{known && <option value={known.runId}>Added before · {known.runId.slice(-8)}</option>}{own.map(run => <option key={run.runId} value={run.runId}>{moment(run.updatedAt)} · {run.runId.slice(-8)}</option>)}</Select></Field>; })}
      {!!matches.data?.hasMore && <p className="evaluation-meta">Only the newest {matches.data.inspected} runs were searched.</p>}
      {!!failing.length && <div role="group" aria-label="Failing runs" className="results-warning"><p role="alert">These runs fail, or a judge still has to answer: {failing.join(", ")}. As part of the baseline, the same failure later counts as known.</p>
        <label className="mt-2 flex items-start gap-2"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} /><span>Accept {failing.length === 1 ? "this case as a known failure" : `these ${failing.length} cases as known failures`}.</span></label></div>}
      {!!calls && <JudgeLimit calls={calls} targets={plan.judge.targets} estimate={null} cost={cost} onCost={setCost} agreed={agreed} onAgreed={setAgreed} />}
      {error && <p role="alert" className="text-rp-danger">{error}</p>}
    </div>
    <DialogFooter><DialogClose asChild><Button variant="secondary" disabled={busy}>Cancel</Button></DialogClose><Button loading={busy} disabled={!picked.length && !earlier.length || !!failing.length && !accepted || !!calls && !consent} onClick={() => void start()}>{picked.length ? `Use ${plural(picked.length, "run")}` : "Use no added runs"}</Button></DialogFooter>
  </DialogContent></Dialog>;
}
