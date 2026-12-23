import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { evaluationsApi, type ExperimentSummary } from "../../api/evaluations";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Field, Select } from "./field";
import { PassRate } from "./EvaluationOverview";
import type { DatasetOverview } from "../../api/evaluations-c";
import { MAX_TRIALS } from "../../../../src/evaluations/trials-protocol";
import { useRegisterShortcuts } from "../../shell/commands";
import { judgeUsd } from "./JudgeCost";
import { CopyText } from "./outcome";
import { EXPERIMENT_LIST_LIMIT, experimentRows, previousComparable } from "./overview-model";
import { experimentLabels, gateCommand } from "./results-model";

const PAGE_SIZE = 8;
export type ChangeFilter = "regression" | "improvement";
export interface ExperimentFilters {
  q: string; outcome: string; dataset: string;
  /** Zero-based. */
  page: number;
}

const statusLabel = { queued: "Queued", running: "Running", completed: "Finished", cancelled: "Cancelled" } as const;

/** The approved baseline of its dataset when there is one, else the full result before it. */
function reference(item: ExperimentSummary, experiments: readonly ExperimentSummary[], overview: readonly DatasetOverview[]): { id: string; name: string } | null {
  const row = overview.find(entry => entry.datasetId === item.datasetId);
  if (item.status !== "completed" || row?.baselineId === item.id) return null;
  // A regraded baseline is the reference itself, and a regrade of old runs has no result before it.
  if (item.derivedFrom?.experimentId === row?.baselineId && item.derivedFrom || item.derivedFrom && !row?.baselineId) return null;
  return row?.baselineId ? { id: "approved", name: row.baselineName ?? "the approved baseline" } : previousComparable(item, experiments);
}

export function ExperimentIndex({ experiments, overview, ready, filters, datasetName, onFilter, onOpen, onCompare, onRepeats }: {
  experiments: ExperimentSummary[]; overview: readonly DatasetOverview[];
  /** False while the approved baselines are still unknown, because they decide what to compare with. */
  ready: boolean; onRepeats: (ids: string[]) => void; filters: ExperimentFilters;
  /** Names the dataset that `filters.dataset` limits the list to. */
  datasetName: string;
  onFilter: (filters: ExperimentFilters) => void; onOpen: (id: string) => void;
  onCompare: (baseline: string, candidate: string, filter?: ChangeFilter) => void;
}) {
  const { q: query, outcome, dataset, page } = filters;
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLocaleLowerCase();
  const [picked, setPicked] = useState<string[]>([]), chosen = picked.filter(id => experiments.some(item => item.id === id));
  const filtered = experimentRows(experiments).filter(({ experiment: item }) => (!dataset || item.datasetId === dataset) && (!needle || `${item.name} ${item.datasetName}`.toLocaleLowerCase().includes(needle))
    && (outcome === "all" || outcome === "active" && ["queued", "running"].includes(item.status)
      || outcome === "cancelled" && item.status === "cancelled"
      || outcome !== "active" && outcome !== "cancelled" && item.status === "completed" && item.verdict === outcome));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
  const start = currentPage * PAGE_SIZE;
  const visible = filtered.slice(start, start + PAGE_SIZE);
  const pairs = visible.map(({ experiment: item, passes }) => ({ item, passes, previous: reference(item, experiments, overview) }));
  const requests = pairs.flatMap(({ item, previous }) => previous ? [{ baseline: previous.id, candidate: item.id }] : []);
  const comparisons = useQuery({
    // Later steps of an agent run change its counts, and then its comparisons too.
    queryKey: ["evaluations", "compare-summaries", requests, pairs.map(({ item, previous }) => [item.summary, experiments.find(other => other.id === previous?.id)?.summary]), overview.map(item => [item.waitingFor, item.summary])],
    queryFn: ({ signal }) => evaluationsApi.compareSummaries(requests, signal),
    enabled: ready && requests.length > 0, staleTime: Infinity, retry: false,
  });
  const setPage = (next: number) => onFilter({ ...filters, page: next });
  function reset() {
    onFilter({ q: "", outcome: "all", dataset: "", page: 0 });
    search.current?.focus();
  }
  const toggle = (id: string) => setPicked(chosen.includes(id) ? chosen.filter(value => value !== id) : [...chosen, id]);
  const move = (step: 1 | -1) => {
    const names = [...document.querySelectorAll<HTMLElement>(".evaluation-experiment-index .evaluation-experiment-name")], at = names.indexOf(document.activeElement as HTMLElement);
    names[Math.max(0, Math.min(names.length - 1, at + step))]?.focus();
  };
  const focused = () => visible.find(({ experiment: item }) => document.activeElement?.id === `experiment-${item.id}`)?.experiment;
  useRegisterShortcuts([
    { id: "experiments:next", keys: "j", scope: "Experiments", description: "Next experiment", handler: () => move(1) },
    { id: "experiments:previous", keys: "k", scope: "Experiments", description: "Previous experiment", handler: () => move(-1) },
    { id: "experiments:select", keys: "x", scope: "Experiments", description: "Select or clear the experiment", when: () => !!focused(), handler: () => { const item = focused(); if (item) toggle(item.id); } },
  ], [visible.map(row => row.experiment.id).join(), chosen.join()]);
  const [first, second] = [...chosen].sort((a, b) => (experiments.find(item => item.id === a)?.createdAt ?? 0) - (experiments.find(item => item.id === b)?.createdAt ?? 0));
  return <div className="evaluation-experiment-index">
    {experiments.length >= EXPERIMENT_LIST_LIMIT && <p className="evaluation-meta">{EXPERIMENT_LIST_LIMIT} experiments are kept. The oldest unapproved one is removed when you add another.</p>}
    <div className="evaluation-index-filters">
      <Field label="Search experiments"><Input ref={search} type="search" placeholder="Experiment or dataset name" value={query} maxLength={256} onChange={event => { onFilter({ ...filters, q: event.target.value, page: 0 }); }} /></Field>
      <Field label="Experiment outcome"><Select value={outcome} onChange={event => { onFilter({ ...filters, outcome: event.target.value, page: 0 }); }}><option value="all">All outcomes</option><option value="pass">Passed</option><option value="fail">Failed</option><option value="inconclusive">Inconclusive</option><option value="active">Queued or running</option><option value="cancelled">Cancelled</option></Select></Field>
      {(query || outcome !== "all" || dataset) && <Button variant="ghost" onClick={reset}>Clear filters</Button>}
    </div>
    {dataset && <p className="evaluation-meta">Only experiments on <strong>{datasetName}</strong>.</p>}
    <div className="evaluation-index-count evaluation-meta">
      <p role="status">{filtered.length > PAGE_SIZE ? `${start + 1}–${start + visible.length} of ` : ""}{filtered.length}
        {filtered.length === experiments.length ? "" : " matching"} {filtered.length === 1 ? "experiment" : "experiments"}</p>
      {!!visible.length && <span>Scroll across for changes →</span>}
    </div>
    {!!chosen.length && <div role="group" aria-label="Selected experiments" className="results-selection"><span role="status">{chosen.length} selected</span>
      {chosen.length === 1 && <><CopyText label="Copy ID" text={first} /><CopyText label="Copy CI command" text={gateCommand(first, overview.some(item => item.baselineId && item.baselineId !== first && item.datasetId === experiments.find(row => row.id === first)?.datasetId) ? "approved" : null)} /></>}
      {chosen.length === 2 && <Button size="sm" variant="outline" onClick={() => onCompare(first, second)}>Compare</Button>}
      {chosen.length > 1 && <Button size="sm" variant="outline" disabled={chosen.length > MAX_TRIALS} onClick={() => onRepeats(chosen)}>View as repeats</Button>}
      <Button size="sm" variant="ghost" onClick={() => setPicked([])}>Clear selection</Button></div>}
    {!filtered.length ? <div className="evaluation-empty"><p>No experiments match these filters.</p><Button variant="outline" onClick={reset}>Show all experiments</Button></div> : <>
      <div className="evaluation-table-scroll" role="region" aria-label="Experiment list" tabIndex={0}>
        <table className="evaluation-experiment-table"><caption className="sr-only">Experiments with their dataset, result, pass rate and changes against the approved baseline, or against the finished experiment before it.</caption>
          <thead><tr><th scope="col" className="results-pick"><span className="sr-only">Select</span></th><th scope="col">Experiment</th><th scope="col">Dataset</th><th scope="col">Result</th><th scope="col">Pass rate</th><th scope="col" >Changes</th></tr></thead>
          <tbody>{pairs.map(({ item, passes, previous }) => {
            const summary = comparisons.data?.[requests.findIndex(pair => pair.candidate === item.id)];
            const labels = experimentLabels(passes.length > 1 ? { ...item, batch: undefined } : item), rates = passes.map(pass => pass.summary.pass), several = item.batch && item.batch.passes > 1;
            return <tr key={item.id} data-selected={chosen.includes(item.id)}>
              <td className="results-pick"><label><input type="checkbox" checked={chosen.includes(item.id)} aria-label={`Select ${item.name}`} onChange={() => toggle(item.id)} /></label></td>
              <th scope="row"><button id={`experiment-${item.id}`} type="button" className="evaluation-experiment-name" aria-label={`Open experiment ${item.name}`} onClick={() => onOpen(item.id)}>{item.name}</button><span className="evaluation-meta evaluation-execution-state">{statusLabel[item.status]}</span>{(!!labels.length || several) && <span className="results-labels">{several && <span className="results-label">{item.batch!.passes} runs per case</span>}{labels.map(label => <span key={label} className="results-label">{label}</span>)}</span>}</th>
              <td><span className="evaluation-dataset-name">{item.datasetName}</span><span className="evaluation-meta">Revision {item.datasetVersion}</span></td>
              <td>{several ? <span className="evaluation-meta">Open to see all runs</span> : <span className="evaluation-outcome" data-outcome={item.verdict ?? "pending"}>{item.status === "cancelled" ? "Cancelled" : item.verdict ?? "Not finished"}</span>}</td>
              <td>{several ? <span className="evaluation-numeric">{Math.min(...rates) === Math.max(...rates) ? rates[0] : `${Math.min(...rates)} to ${Math.max(...rates)}`} of {item.summary.total} in each run</span> : item.status === "completed" || item.status === "cancelled" ? <PassRate experiment={item} /> : <span className="evaluation-meta">Not finished</span>}{item.summary.inconclusive > 0 && <span className="evaluation-meta">{item.summary.inconclusive} inconclusive</span>}{item.summary.judgeSpend && <span className="evaluation-meta">Judge {item.summary.judgeSpend.costUsd === null ? "cost not reported" : judgeUsd(item.summary.judgeSpend.costUsd)}</span>}</td>
              <td>{!previous ? <span className="evaluation-meta" title="No earlier comparable result in this list.">—</span>
                : comparisons.isError ? <button type="button" className="evaluation-meta" aria-label={`Retry comparison for ${item.name}`} onClick={() => void comparisons.refetch()}>Retry comparison</button>
                  : summary === null ? <button type="button" className="evaluation-change" aria-label={`See why ${item.name} is not compared`} onClick={() => onCompare(previous.id, item.id)}>Not compared yet</button>
                  : !summary ? <span className="evaluation-meta">Comparing…</span>
                    : <span className="evaluation-change-counts">
                      <ChangeButton count={summary.regressions} kind="regression" against={previous.name} onClick={() => onCompare(previous.id, item.id, "regression")} />
                      <ChangeButton count={summary.improvements} kind="improvement" against={previous.name} onClick={() => onCompare(previous.id, item.id, "improvement")} />
                      {summary.inconclusive > 0 && <span className="results-unknown">{summary.inconclusive} could not compare</span>}
                      <span className="evaluation-meta">against {previous.name}</span>
                    </span>}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      {filtered.length > PAGE_SIZE && <div className="evaluation-pagination"><p className="evaluation-meta">{start + 1}–{Math.min(start + PAGE_SIZE, filtered.length)} of {filtered.length}</p><div><Button variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous experiments</Button><Button variant="outline" disabled={start + PAGE_SIZE >= filtered.length} onClick={() => setPage(currentPage + 1)}>Next experiments</Button></div></div>}
    </>}
  </div>;
}

function ChangeButton({ count, kind, against, onClick }: { count: number; kind: ChangeFilter; against: string; onClick: () => void }) {
  const noun = kind === "regression" ? count === 1 ? "regression" : "regressions" : count === 1 ? "improvement" : "improvements";
  if (!count) return <span className="evaluation-change" data-kind={kind} data-zero>0 {noun}</span>;
  return <button type="button" className="evaluation-change" data-kind={kind} aria-label={`Show ${count} ${noun} against ${against}`} onClick={onClick}>{count} {noun}</button>;
}
