import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { evaluationsApi } from "../../api/evaluations";
import { experimentsApi } from "../../api/evaluations-c";
import type { RegradePlan } from "../../../../src/evaluations/protocol";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog";
import { Field, Select } from "./field";
import { message, moment } from "./outcome";

/** Fills the gaps of a baseline with captured runs. The daemon refuses a run for a case that already has usable evidence. */
export function BaselineRunsDialog({ plan, name, exclude, onClose, onDone }: { plan: RegradePlan; name: string; exclude: ReadonlySet<string>; onClose: () => void; onDone: () => void }) {
  const gaps = plan.cases.filter(item => item.evidence !== "frozen"), focus = useReturnFocus();
  const matches = useQuery({ queryKey: ["evaluations", "candidates", plan.datasetId, plan.toVersion], queryFn: ({ signal }) => evaluationsApi.candidates(plan.datasetId, plan.toVersion, signal), retry: 1, gcTime: 0 });
  const [chosen, setChosen] = useState<Record<string, string>>({}), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const index = new Map(plan.cases.map((item, at) => [item.caseId, at])), runs = (caseId: string) => matches.data?.matches.filter(item => item.caseIndexes.includes(index.get(caseId)!) && !exclude.has(item.runId)).slice(0, 20) ?? [];
  const picked = gaps.filter(item => chosen[item.caseId]);
  async function start() {
    setBusy(true); setError("");
    try {
      await experimentsApi.regrade(plan.experimentId, { name, version: plan.toVersion, mode: "rules", allowMissing: true, assignments: picked.map(({ caseId }) => {
        const run = runs(caseId).find(item => item.runId === chosen[caseId])!;
        return { caseId, runId: run.runId, expectedUpdatedAt: run.updatedAt, expectedSnapshotTag: run.snapshotTag };
      }) });
      onDone();
    } catch (cause) { setError(message(cause)); setBusy(false); }
  }
  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}><DialogContent title="Add baseline runs" className="evaluation-dialog-body" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}
    description="Choose a captured run of the baseline version for each case. Runs of the candidate are not offered.">
    <div className="mt-4 space-y-4">
      {matches.isLoading && <p role="status">Looking for runs with the same input…</p>}
      {matches.error && <div role="alert" className="evaluation-alert"><span>{matches.error.message}</span><Button size="sm" variant="outline" onClick={() => void matches.refetch()}>Try again</Button></div>}
      {matches.data && gaps.map(item => { const own = runs(item.caseId); return <Field key={item.caseId} label={item.caseName} hint={own.length ? item.reason ?? undefined : "No captured run has this input yet. Run the baseline version once more."}>
        <Select value={chosen[item.caseId] ?? ""} disabled={!own.length} onChange={event => setChosen({ ...chosen, [item.caseId]: event.target.value })}><option value="">No run</option>{own.map(run => <option key={run.runId} value={run.runId}>{moment(run.updatedAt)} · {run.runId.slice(-8)}</option>)}</Select></Field>; })}
      {!!matches.data?.hasMore && <p className="evaluation-meta">Only the newest {matches.data.inspected} runs were searched.</p>}
      {error && <p role="alert" className="text-rp-danger">{error}</p>}
    </div>
    <DialogFooter><DialogClose asChild><Button variant="secondary" disabled={busy}>Cancel</Button></DialogClose><Button loading={busy} disabled={!picked.length} onClick={() => void start()}>Use {plural(picked.length, "run")}</Button></DialogFooter>
  </DialogContent></Dialog>;
}
