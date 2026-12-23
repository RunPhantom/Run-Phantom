import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { evaluationsApi, type ExperimentSummary } from "../../api/evaluations";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Field, Select } from "./field";
import { PassRate } from "./EvaluationOverview";
import { EXPERIMENT_LIST_LIMIT, previousComparable } from "./overview-model";

const PAGE_SIZE = 8;
export type ChangeFilter = "regression" | "improvement";
export interface ExperimentFilters {
  q: string; outcome: string; dataset: string;
  /** Zero-based. */
  page: number;
}

const statusLabel = { queued: "Queued", running: "Running", completed: "Finished", cancelled: "Cancelled" } as const;

export function ExperimentIndex({ experiments, filters, datasetName, onFilter, onOpen, onCompare }: {
  experiments: ExperimentSummary[]; filters: ExperimentFilters;
  /** Names the dataset that `filters.dataset` limits the list to. */
  datasetName: string;
  onFilter: (filters: ExperimentFilters) => void; onOpen: (id: string) => void;
  onCompare: (baseline: string, candidate: string, filter?: ChangeFilter) => void;
}) {
  const { q: query, outcome, dataset, page } = filters;
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLocaleLowerCase();
  const filtered = experiments.filter(item => (!dataset || item.datasetId === dataset) && (!needle || `${item.name} ${item.datasetName}`.toLocaleLowerCase().includes(needle))
    && (outcome === "all" || outcome === "active" && ["queued", "running"].includes(item.status)
      || outcome === "cancelled" && item.status === "cancelled"
      || outcome !== "active" && outcome !== "cancelled" && item.status === "completed" && item.verdict === outcome));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
  const start = currentPage * PAGE_SIZE;
  const visible = filtered.slice(start, start + PAGE_SIZE);
  const pairs = visible.map(item => ({ item, previous: previousComparable(item, experiments) }));
  const requests = pairs.flatMap(({ item, previous }) => previous ? [{ baseline: previous.id, candidate: item.id }] : []);
  const comparisons = useQuery({
    // Later steps of an agent run change its counts, and then its comparisons too.
    queryKey: ["evaluations", "compare-summaries", requests, pairs.map(({ item, previous }) => [item.summary, previous?.summary])],
    queryFn: ({ signal }) => evaluationsApi.compareSummaries(requests, signal),
    enabled: requests.length > 0, staleTime: Infinity, retry: false,
  });
  const setPage = (next: number) => onFilter({ ...filters, page: next });
  function reset() {
    onFilter({ q: "", outcome: "all", dataset: "", page: 0 });
    search.current?.focus();
  }
  return <div className="evaluation-experiment-index">
    <div className="evaluation-index-filters">
      <Field label="Search experiments"><Input ref={search} type="search" placeholder="Experiment or dataset name" value={query} maxLength={256} onChange={event => { onFilter({ ...filters, q: event.target.value, page: 0 }); }} /></Field>
      <Field label="Experiment outcome"><Select value={outcome} onChange={event => { onFilter({ ...filters, outcome: event.target.value, page: 0 }); }}><option value="all">All outcomes</option><option value="pass">Passed</option><option value="fail">Failed</option><option value="inconclusive">Inconclusive</option><option value="active">Queued or running</option><option value="cancelled">Cancelled</option></Select></Field>
      {(query || outcome !== "all" || dataset) && <Button variant="ghost" onClick={reset}>Clear filters</Button>}
    </div>
    {dataset && <p className="evaluation-meta">Only experiments on <strong>{datasetName}</strong>.</p>}
    <div className="evaluation-index-count evaluation-meta">
      <p role="status">{filtered.length > PAGE_SIZE ? `${start + 1}–${start + visible.length} of ` : ""}{filtered.length}
        {filtered.length === experiments.length ? "" : " matching"} {filtered.length === 1 ? "experiment" : "experiments"}
        {experiments.length >= EXPERIMENT_LIST_LIMIT && ` · Newest ${EXPERIMENT_LIST_LIMIT} only`}</p>
      {!!visible.length && <span>Scroll across for changes →</span>}
    </div>
    {!filtered.length ? <div className="evaluation-empty"><p>No experiments match these filters.</p><Button variant="outline" onClick={reset}>Show all experiments</Button></div> : <>
      <div className="evaluation-table-scroll" role="region" aria-label="Experiment list" tabIndex={0}>
        <table className="evaluation-experiment-table"><caption className="sr-only">Experiments with their dataset, result, pass rate and changes against the previous finished experiment on the same dataset revision.</caption>
          <thead><tr><th scope="col">Experiment</th><th scope="col">Dataset</th><th scope="col">Result</th><th scope="col">Pass rate</th><th scope="col" title="Cases that changed against the previous finished experiment on the same dataset revision">Since previous</th></tr></thead>
          <tbody>{pairs.map(({ item, previous }) => {
            const summary = comparisons.data?.[requests.findIndex(pair => pair.candidate === item.id)];
            return <tr key={item.id}>
              <th scope="row"><button type="button" className="evaluation-experiment-name" aria-label={`Open experiment ${item.name}`} onClick={() => onOpen(item.id)}>{item.name}</button><span className="evaluation-meta evaluation-execution-state">{statusLabel[item.status]}</span></th>
              <td><span className="evaluation-dataset-name">{item.datasetName}</span><span className="evaluation-meta">Revision {item.datasetVersion}</span></td>
              <td><span className="evaluation-outcome" data-outcome={item.verdict ?? "pending"}>{item.status === "cancelled" ? "Cancelled" : item.verdict ?? "Not finished"}</span></td>
              <td>{item.status === "completed" || item.status === "cancelled" ? <PassRate experiment={item} /> : <span className="evaluation-meta">Not finished</span>}{item.summary.inconclusive > 0 && <span className="evaluation-meta">{item.summary.inconclusive} inconclusive</span>}</td>
              <td>{!previous ? <span className="evaluation-meta" title="No earlier comparable result in this list.">—</span>
                : comparisons.isError ? <button type="button" className="evaluation-meta" aria-label={`Retry comparison for ${item.name}`} onClick={() => void comparisons.refetch()}>Retry comparison</button>
                  : summary === null ? <button type="button" className="evaluation-meta underline" aria-label={`Why ${item.name} cannot be compared with ${previous.name}`} onClick={() => onCompare(previous.id, item.id)}>Not comparable</button>
                  : !summary ? <span className="evaluation-meta">Comparing…</span>
                    : <span className="evaluation-change-counts">
                      <ChangeButton count={summary.regressions} kind="regression" against={previous.name} onClick={() => onCompare(previous.id, item.id, "regression")} />
                      <ChangeButton count={summary.improvements} kind="improvement" against={previous.name} onClick={() => onCompare(previous.id, item.id, "improvement")} />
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
