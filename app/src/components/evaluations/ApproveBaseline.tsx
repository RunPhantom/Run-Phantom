import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { experimentsApi } from "../../api/evaluations-c";
import { executionApi } from "../../api/evaluations-d";
import type { Experiment } from "../../../../src/evaluations/protocol";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Input } from "../ui/input";
import { Field } from "./field";
import { message } from "./outcome";
import { textareaClass } from "./RuleEditor";
import { saveFile } from "./save-file";
import { useBaselines, useRefreshExperiments } from "./use-experiments";

type Subject = Pick<Experiment, "id" | "name" | "datasetId" | "datasetVersion" | "status"> & { failing: string[] };

/** Never automatic. When it is not offered, the reason stands in its place. */
export function ApproveBaseline({ experiment, problem, onApproved }: { experiment: Subject; problem: string | null | undefined; onApproved: (notice: string) => void }) {
  const [open, setOpen] = useState(false), [note, setNote] = useState(""), [toFile, setToFile] = useState(false), [name, setName] = useState(""), refresh = useRefreshExperiments();
  const baselines = useBaselines(experiment.datasetId), current = baselines.data?.find(item => item.endedAt === null), { failing } = experiment;
  const prepared = useQuery({ queryKey: ["evaluations", "dataset-file", experiment.datasetId], queryFn: ({ signal }) => executionApi.exportFileIfPrepared(experiment.datasetId, signal), enabled: open, retry: false, staleTime: 0 });
  if (!baselines.error && current?.experimentId === experiment.id) return <span className="evaluation-meta">This is the approved baseline.</span>;
  if (experiment.status !== "completed" || problem === undefined || !baselines.data || baselines.error) return null;
  async function save(baselineId: string): Promise<string> {
    try {
      const file = await experimentsApi.baselineFile(experiment.datasetId, name);
      if (file.baselineId !== baselineId) return " Its file was not saved, because another result was approved at the same time.";
      saveFile(file.fileName, file.text);
      return ` Saved ${file.fileName}. Commit it beside the dataset file, and compare with it by adding --baseline file.`;
    } catch (cause) { return ` Its file was not saved. ${message(cause)}`; }
  }
  if (problem) return <span className="evaluation-meta">Cannot be the baseline. {problem}</span>;
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Approve as baseline</Button>
    <ConfirmDialog open={open} onOpenChange={setOpen} tone="primary" title="Approve as baseline" confirmLabel="Approve as baseline" busyLabel="Approving…"
      description={`Future runs will be compared with ${experiment.name}.${current ? " It replaces the current baseline, which stays in the history." : ""}`}
      onConfirm={async () => {
        const approved = await experimentsApi.approve(experiment.datasetId, { version: experiment.datasetVersion, experimentId: experiment.id, ...(note.trim() ? { note } : {}), ...(failing.length ? { acceptFailures: true } : {}) });
        // The approval stands, also when its file cannot be saved.
        const file = toFile && prepared.data ? await save(approved.id) : "";
        await refresh(); onApproved(`${experiment.name} is the approved baseline.${file}`);
      }}>
      <div className="evaluation-dialog-body mt-4 space-y-3 [overflow-wrap:anywhere]">
        {!!failing.length && <div><p>{plural(failing.length, "failing case")} {failing.length === 1 ? "is" : "are"} accepted. {failing.length === 1 ? "It still blocks" : "They still block"} the release gate until {failing.length === 1 ? "it passes" : "they pass"}:</p>
          <ul className="mt-1 max-h-40 list-disc overflow-auto pl-5">{failing.map((name, index) => <li key={index}>{name}</li>)}</ul></div>}
        <Field label="Note (optional)"><textarea className={textareaClass} maxLength={2000} value={note} onChange={event => setNote(event.target.value)} /></Field>
        <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={toFile && !!prepared.data} disabled={!prepared.data} onChange={event => setToFile(event.target.checked)} />
          <span>Also save it to a file for your repository<span className="block evaluation-meta">{prepared.data === null ? "Choose Prepare for a repository file on the dataset page first." : prepared.error ? prepared.error.message : "Holds the verdict of each check, times and cost, and your note. No inputs or replies."}</span></span></label>
        {toFile && prepared.data && <Field label="Approved by (optional)"><Input maxLength={128} value={name} onChange={event => setName(event.target.value)} /></Field>}
      </div>
    </ConfirmDialog></>;
}
