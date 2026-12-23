import { useState } from "react";
import { experimentsApi } from "../../api/evaluations-c";
import type { Experiment } from "../../../../src/evaluations/protocol";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Field } from "./field";
import { textareaClass } from "./RuleEditor";
import { useBaselines, useRefreshExperiments } from "./use-experiments";

type Subject = Pick<Experiment, "id" | "name" | "datasetId" | "datasetVersion" | "status"> & { failing: string[] };

/** Never automatic. When it is not offered, the reason stands in its place. */
export function ApproveBaseline({ experiment, problem, onApproved }: { experiment: Subject; problem: string | null | undefined; onApproved: (notice: string) => void }) {
  const [open, setOpen] = useState(false), [note, setNote] = useState(""), refresh = useRefreshExperiments();
  const baselines = useBaselines(experiment.datasetId), current = baselines.data?.find(item => item.endedAt === null), { failing } = experiment;
  if (!baselines.error && current?.experimentId === experiment.id) return <span className="evaluation-meta">This is the approved baseline.</span>;
  if (experiment.status !== "completed" || problem === undefined || !baselines.data || baselines.error) return null;
  if (problem) return <span className="evaluation-meta">Cannot be the baseline. {problem}</span>;
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Approve as baseline</Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} tone="primary" title="Approve as baseline" confirmLabel="Approve as baseline" busyLabel="Approving…"
      description={`Future runs will be compared with ${experiment.name}.${current ? " It replaces the current baseline, which stays in the history." : ""}`}
      onConfirm={async () => {
        await experimentsApi.approve(experiment.datasetId, { version: experiment.datasetVersion, experimentId: experiment.id, ...(note.trim() ? { note } : {}), ...(failing.length ? { acceptFailures: true } : {}) });
        await refresh(); onApproved(`${experiment.name} is the approved baseline.`);
      }}>
      <div className="evaluation-dialog-body mt-4 space-y-3 [overflow-wrap:anywhere]">
        {!!failing.length && <div><p>{plural(failing.length, "failing case")} {failing.length === 1 ? "is" : "are"} accepted. {failing.length === 1 ? "It still blocks" : "They still block"} the release gate until {failing.length === 1 ? "it passes" : "they pass"}:</p>
          <ul className="mt-1 max-h-40 list-disc overflow-auto pl-5">{failing.map((name, index) => <li key={index}>{name}</li>)}</ul></div>}
        <Field label="Note (optional)"><textarea className={textareaClass} maxLength={2000} value={note} onChange={event => setNote(event.target.value)} /></Field>
      </div>
    </ConfirmDialog></>;
}
