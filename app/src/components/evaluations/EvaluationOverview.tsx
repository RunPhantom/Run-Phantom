import { Link } from "react-router-dom";
import { CellBar, Sparkline } from "../charts";
import type { Dataset, ExperimentSummary, Status } from "../../api/evaluations";
import type { DatasetOverview } from "../../api/evaluations-c";
import { ago, plural, runDisplayName, runQuestion, runStatus } from "../../utils/helpers";
import type { Run } from "../../utils/types";
import { COMPARE_PATH, datasetPath, experimentPath, withQuery } from "../../pages/evaluations/legacy-path";
import { batchName, datasetRows, EXPERIMENT_LIST_LIMIT, percent } from "./overview-model";
import { Outcome } from "./outcome";
import { useOverview } from "./use-experiments";
import { day } from "../../utils/dates";

/** The run status without its "Run" prefix, so pickers read "Completed" beside "Completed · 1 tool error". */
export function runOutcome(run: Run): string {
  const { status, label } = runStatus(run);
  if (status === "complete") return "Completed";
  return label.startsWith("Run ") ? label.charAt(4).toUpperCase() + label.slice(5) : label;
}

/** A run picker label that tells otherwise identical runs apart: name, question, model, outcome, age and id prefix. */
export function runOptionLabel(run: Run): string {
  return [runDisplayName(run), runQuestion(run), run.model, runOutcome(run), ago(run.started_at), run.id.slice(0, 8)].filter(Boolean).join(" · ");
}

export function PassRate({ experiment, latestRevision }: { experiment: ExperimentSummary | null; latestRevision?: number }) {
  if (!experiment) return <span className="evaluation-meta" title="No finished experiment in this list.">—</span>;
  const { pass, total, passRate } = experiment.summary;
  return <span className="evaluation-pass-rate">
    <span className="evaluation-pass-rate-value">{percent(passRate)}<span className="evaluation-meta"> · {pass}/{total}</span></span>
    <CellBar value={passRate} max={1} />
    {latestRevision !== undefined && experiment.datasetVersion !== latestRevision && <span className="evaluation-meta">From revision {experiment.datasetVersion}</span>}
  </span>;
}

const GATES = { passes: "Passes", blocked: "Blocked", noDecision: "No decision" } as const;
const gateStatus = { passes: "pass", blocked: "fail", noDecision: "inconclusive" } as const;

function Trend({ trend, name }: { trend: DatasetOverview["trend"]; name: string }) {
  if (trend.length < 2) return <span className="evaluation-meta">{trend.length ? "1 result" : "–"}</span>;
  const old = [...trend].reverse();
  // Results of another revision answer other questions, so no line joins them.
  const values = old.flatMap((item, index) => [...(index && old[index - 1].version !== item.version ? [null] : []), item.total ? item.pass / item.total : null]);
  return <Sparkline values={values} width={96} height={24} label={`Last ${old.length} results of ${name}, oldest first: ${old.map(item => `${item.pass} of ${item.total}`).join(", ")}`} />;
}

interface TableProps { datasets: readonly Dataset[]; experiments: readonly ExperimentSummary[]; onOpen: (id: string) => void; unavailable?: string }
export function DatasetsTable(props: TableProps) {
  const overview = useOverview();
  return <DatasetRows {...props} overview={overview.data ?? []} unavailable={props.unavailable ?? (overview.isError ? "Unavailable" : overview.isLoading ? "Loading…" : undefined)} />;
}
export function DatasetRows({ datasets, experiments, overview, onOpen, unavailable }: TableProps & { overview: readonly DatasetOverview[] }) {
  const facts = new Map(overview.map(item => [item.datasetId, item]));
  return <div className="evaluation-table-scroll evaluation-dataset-scroll" role="region" aria-label="Dataset list" tabIndex={0}>
    <table className="evaluation-experiment-table evaluation-dataset-table">
      <caption className="sr-only">Datasets with their latest result, approved baseline, recent results and release gate.</caption>
      <thead><tr><th scope="col">Dataset</th><th scope="col">Latest result</th><th scope="col">Baseline</th><th scope="col">Last 10</th><th scope="col">Gate</th></tr></thead>
      <tbody>{datasetRows(datasets, experiments).map(({ dataset, latest }) => {
        const item = facts.get(dataset.id), result = experiments.find(row => row.id === item?.latestExperimentId), running = latest && (latest.status === "queued" || latest.status === "running");
        return <tr key={dataset.id}>
          <th scope="row"><button type="button" className="evaluation-experiment-name" aria-label={`Open dataset ${dataset.name}`} onClick={() => onOpen(dataset.id)}>{dataset.name}</button>
            <span className="evaluation-meta">Revision {dataset.latestVersion} · {plural(dataset.caseCount, "case")}</span></th>
          <td><span className="evaluation-compact-label" aria-hidden="true">Latest result</span>
            {result && item?.latest ? <Link className="evaluation-dataset-name" to={experimentPath(result.id)}>{item.latest.pass} of {item.latest.total} passed</Link> : <span className="evaluation-meta">{unavailable ?? (experiments.length >= EXPERIMENT_LIST_LIMIT ? "No saved result" : "Not run yet")}</span>}
            {result && <span className="evaluation-meta">{batchName(result)} · {ago(result.completedAt ?? result.createdAt)}{result.datasetVersion !== dataset.latestVersion && ` · revision ${result.datasetVersion}`}</span>}
            {item?.outdated && <span className="results-unknown block">Older than the current checks</span>}
            {running && <span className="evaluation-meta">Running, {latest.summary.pass + latest.summary.fail} of {latest.summary.total}</span>}</td>
          <td><span className="evaluation-compact-label" aria-hidden="true">Baseline</span>{item?.baselineId ? <><Link className="evaluation-dataset-name" to={experimentPath(item.baselineId)}>{item.baselineName ?? "Approved"}</Link><span className="evaluation-meta">{item.baselineApprovedAt !== null && day(item.baselineApprovedAt)}</span></> : <span className="evaluation-meta">Not set</span>}</td>
          <td><span className="evaluation-compact-label" aria-hidden="true">Last 10</span><Trend trend={item?.trend ?? []} name={dataset.name} /></td>
          <td><span className="evaluation-compact-label" aria-hidden="true">Gate</span>{item?.gate ? <Link className="results-gate-link" title={item.summary ?? undefined} to={withQuery(COMPARE_PATH, { candidate: item.latestExperimentId!, baseline: "approved" })}><Outcome status={gateStatus[item.gate]} text={item.outdated ? "Out of date" : GATES[item.gate]} /></Link>
            : <span className="evaluation-meta">{!item?.latestExperimentId ? "–" : item.baselineId ? "This is the baseline" : "No baseline"}</span>}</td>
        </tr>; })}</tbody>
    </table>
  </div>;
}

const MAX_ATTENTION = 5;
interface Attention { id: string; name: string; run: string; rank: number; status: Status; text: string; action: string; to: string }
/** What needs a person first. Anything unknown is here as well, because it would otherwise look like a pass. */
export function NeedsAttention({ datasets, experiments, overview }: { datasets: readonly Dataset[]; experiments: readonly ExperimentSummary[]; overview: readonly DatasetOverview[] }) {
  const rows = overview.flatMap((item): Attention[] => {
    const dataset = datasets.find(row => row.id === item.datasetId), result = experiments.find(row => row.id === item.latestExperimentId);
    if (!dataset || !result) return [];
    const compare = withQuery(COMPARE_PATH, { candidate: result.id, baseline: "approved" }), base = { id: dataset.id, name: dataset.name, run: batchName(result) };
    if (item.outdated && item.baselineId) return [{ ...base, rank: 1, status: "inconclusive", text: "The dataset changed after the latest result, so the current checks have no result yet", ...(item.gate ? { action: "Regrade", to: compare } : { action: "Open dataset", to: datasetPath(dataset.id) }) }];
    if (item.gate === "blocked") return [{ ...base, rank: item.regressions ? 0 : 1, status: "fail", text: item.regressions ? `${plural(item.regressions, "regression")} against the approved baseline` : item.summary ?? "The release gate is blocked", action: "Review", to: compare }];
    if (item.waitingFor === "needsRegrade" || item.waitingFor === "needsConsent" || item.waitingFor === "candidateOutdated") return [{ ...base, rank: 3, status: "inconclusive", text: "The checks changed since the baseline was approved", action: "Compare", to: compare }];
    if (item.gate === "noDecision") return [{ ...base, rank: 2, status: "inconclusive", text: item.summary ?? "There is no decision", action: "See why", to: compare }];
    if (!item.baselineId && item.latest?.fail) return [{ ...base, rank: 2, status: "fail", text: `${plural(item.latest.fail, "case")} failed`, action: "Review", to: withQuery(experimentPath(result.id), { status: "fail" }) }];
    if (item.inconclusive) return [{ ...base, rank: 2, status: "inconclusive", text: `${plural(item.inconclusive, "case")} could not be checked`, action: "See why", to: withQuery(experimentPath(result.id), { status: "inconclusive" }) }];
    return [];
  }).sort((a, b) => a.rank - b.rank);
  if (!overview.some(item => item.latestExperimentId)) return null;
  return <section aria-labelledby="evaluation-attention-title" className="evaluation-panel">
    <div className="evaluation-panel-head"><h2 id="evaluation-attention-title">Needs attention</h2>{rows.length > MAX_ATTENTION && <span className="evaluation-meta">{MAX_ATTENTION} of {rows.length}</span>}</div>
    {rows.length ? <ul className="attention-list">{rows.slice(0, MAX_ATTENTION).map(row => <li key={row.id}><Outcome status={row.status} text={row.name} /><span className="min-w-0 [overflow-wrap:anywhere]">{row.text}<span className="evaluation-meta"> · {row.run}</span></span><Link to={row.to} aria-label={`${row.action}: ${row.name}`}>{row.action}</Link></li>)}</ul>
      : <p className="text-13 text-rp-ink-muted">Nothing needs attention.</p>}
  </section>;
}
