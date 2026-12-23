import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { PromptRunView } from "../../api/evaluations-g";
import { ApiError } from "../../api/request";
import { wordDiff } from "../playground/word-diff";
import { Button } from "../ui/button";
import { Field, Select } from "../ui/input";
import type { PromptClient, PromptHistoryEntry, PromptRevision } from "./client";
import { costText, isRunning } from "./prompt-run-form";
import { isGrading, useExperiment, usePromptRuns } from "./PromptRunResult";
import "./prompt-runs.css";

const sameTest = (a: PromptRunView, b: PromptRunView) => a.request.datasetId === b.request.datasetId && a.request.version === b.request.version && a.request.datasetHash === b.request.datasetHash
  && a.request.target.model === b.request.target.model && JSON.stringify(a.request.options) === JSON.stringify(b.request.options);
/** A variable that only one revision has is part of what changed. One that both have must be filled in the same way. */
const sameFilling = (a: PromptRunView, b: PromptRunView) => Object.entries(a.request.variables).every(([name, variable]) => {
  const other = b.request.variables[name] as typeof variable | undefined;
  return !other || JSON.stringify(variable) === JSON.stringify(other);
});
/** The newest graded run of each revision that asked the same model the same cases with the same settings. */
export function pairedRuns(runs: readonly PromptRunView[], promptId: string, before: number, after: number): { before: PromptRunView; after: PromptRunView } | null {
  const of = (revision: number) => runs.filter(run => run.request.promptId === promptId && run.request.revision === revision && run.status === "completed" && run.experimentId);
  for (const right of of(after)) { const left = of(before).find(run => sameTest(run, right) && sameFilling(run, right)); if (left) return { before: left, after: right }; }
  return null;
}
function useRevision(client: PromptClient, id: string, revision: number) {
  return useQuery({ queryKey: ["prompts", id, revision], queryFn: ({ signal }) => client.request<PromptRevision>(`/${id}/revisions/${revision}`, { signal }), staleTime: Infinity });
}
export function CompareRevisions({ client, source, history, onRunDataset }: { client: PromptClient; source: PromptRevision; history: PromptHistoryEntry[]; onRunDataset: () => void }) {
  const id = useId(), numbers = history.map(entry => entry.revision), newest = Math.max(...numbers);
  const defaults = () => source.revision === newest ? [newest - 1, newest] : [source.revision, newest], [[before, after], choose] = useState(defaults);
  useEffect(() => { choose(source.revision === newest ? [newest - 1, newest] : [source.revision, newest]); }, [source.id, source.revision, newest]);
  if (numbers.length < 2) return <section className="prompt-panel" aria-labelledby={`${id}-title`}><header><h2 id={`${id}-title`}>Compare revisions</h2><p>This prompt has one revision. Change the template and save it to compare the two.</p></header></section>;
  const pick = (label: string, value: number, set: (value: number) => void) => <Field label={label} htmlFor={`${id}-${label}`}><Select id={`${id}-${label}`} value={value} onChange={event => set(Number(event.target.value))}>{numbers.map(number => <option key={number} value={number}>Revision {number}</option>)}</Select></Field>;
  return <section className="prompt-panel" aria-labelledby={`${id}-title`}>
    <header><h2 id={`${id}-title`}>Compare revisions</h2><p>See what changed in the text, and what that did to the answers.</p></header>
    <div className="prompt-form-row">{pick("Before", before, value => choose([value, after]))}{pick("After", after, value => choose([before, value]))}</div>
    {before === after ? <p className="prompt-muted">Choose two different revisions.</p> : <Changes key={`${before}:${after}`} client={client} promptId={source.id} before={before} after={after} onRunDataset={onRunDataset} />}
  </section>;
}
function Changes({ client, promptId, before, after, onRunDataset }: { client: PromptClient; promptId: string; before: number; after: number; onRunDataset: () => void }) {
  const left = useRevision(client, promptId, before), right = useRevision(client, promptId, after), runs = usePromptRuns(promptId);
  const pair = runs.data ? pairedRuns(runs.data, promptId, before, after) : null, failed = left.error ?? right.error;
  return <>
    <h3>Text</h3>
    {failed ? <p role="alert" className="prompt-notice" data-tone="danger">Could not load both revisions. {failed.message}</p> : !left.data || !right.data ? <p role="status" className="prompt-muted">Loading both revisions…</p>
      : left.data.template === right.data.template ? <p className="prompt-muted">The text is the same in both revisions.</p>
      : <p className="prompt-diff" tabIndex={0} role="group" aria-label={`Changes from revision ${before} to revision ${after}`}>{wordDiff(left.data.template, right.data.template).map((part, index) => part.kind === "same" ? <span key={index}>{part.text}</span>
        : part.kind === "added" ? <ins key={index}><span className="sr-only">Added: </span>{part.text}</ins> : <del key={index}><span className="sr-only">Removed: </span>{part.text}</del>)}</p>}
    <h3>Answers</h3>
    {runs.isPending ? <p role="status" className="prompt-muted">Loading prompt runs…</p> : runs.isError ? <p role="alert" className="prompt-notice" data-tone="danger">Could not load the prompt runs. {runs.error.message}</p>
      : !pair && runs.data.some(run => isRunning(run) && [before, after].includes(run.request.revision)) ? <p role="status" className="prompt-muted">A run of one of these revisions is still going. Its results appear here when it ends.</p>
      : !pair ? <div className="prompt-panel-empty"><h4>No answers to compare yet</h4><p>Run both revisions on the same dataset, with the same model, settings and variables. The results then appear here side by side.</p><Button size="lg" variant="outline" onClick={onRunDataset}>Run on a dataset</Button></div>
      : <Results {...pair} />}
  </>;
}
function Results({ before, after }: { before: PromptRunView; after: PromptRunView }) {
  const rows = [{ run: before, experiment: useExperiment(before.experimentId) }, { run: after, experiment: useExperiment(after.experimentId) }];
  const removed = ({ experiment }: typeof rows[number]) => experiment.error instanceof ApiError && experiment.error.status === 404, failed = rows.filter(row => !row.experiment.data && row.experiment.isError && !removed(row));
  const cells = (row: typeof rows[number]) => { const { data } = row.experiment;
    if (!data) return <td colSpan={3}>{removed(row) ? "The experiment was removed" : row.experiment.isError ? "Could not be loaded" : "Loading…"}</td>;
    if (isGrading(data)) return <td colSpan={3}>Not graded yet</td>;
    if (data.status === "cancelled") return <td colSpan={3}>Grading was stopped</td>;
    return <><td>{data.summary.pass} of {data.summary.total}</td><td>{data.summary.fail}</td><td>{data.summary.inconclusive}</td></>; };
  const compare = `/evaluations/compare?${new URLSearchParams({ baseline: before.experimentId!, candidate: after.experimentId! })}`;
  return <>
    <div className="prompt-table-scroll" role="region" aria-label="Results by revision" tabIndex={0}><table className="prompt-table"><thead><tr><th scope="col">Revision</th><th scope="col">Passed</th><th scope="col">Failed</th><th scope="col">Could not check</th><th scope="col">Cost</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.run.id}><th scope="row"><Link to={`/evaluations/experiments/${row.run.experimentId}`}>Revision {row.run.request.revision}</Link></th>{cells(row)}<td>{costText(row.run)}</td></tr>)}</tbody></table></div>
    {!!failed.length && <p role="alert" className="prompt-notice" data-tone="danger">Could not load the results. {failed[0].experiment.error!.message}<Button size="lg" variant="outline" onClick={() => { for (const row of failed) void row.experiment.refetch(); }}>Try again</Button></p>}
    <p className="prompt-muted">{after.datasetName}, {after.request.target.model}. The newest run of each revision with the same settings and variables.</p>
    {rows.some(row => isGrading(row.experiment.data)) ? <p role="status" className="prompt-muted">A model judge is still reading the answers. You can compare case by case when it is done.</p>
      : rows.every(row => row.experiment.data?.status === "completed") && <Button size="lg" asChild><Link to={compare}>Compare case by case</Link></Button>}
  </>;
}
