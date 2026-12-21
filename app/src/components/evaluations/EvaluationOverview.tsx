import { ArrowUpRight } from "lucide-react";
import { CellBar, ChartFrame, Histogram } from "../charts";
import type { Dataset, ExperimentSummary } from "../../api/evaluations";
import { ago, plural, runDisplayName, runStatus } from "../../utils/helpers";
import type { Run } from "../../utils/types";
import { datasetRows, EXPERIMENT_LIST_LIMIT, passRateBins, percent } from "./overview-model";

/** The run status without its "Run" prefix, so pickers read "Completed" beside "Completed · 1 tool error". */
export function runOutcome(run: Run): string {
  const { status, label } = runStatus(run);
  if (status === "complete") return "Completed";
  return label.startsWith("Run ") ? label.charAt(4).toUpperCase() + label.slice(5) : label;
}

/** A run picker label that tells otherwise identical runs apart: name, model, outcome, age and id prefix. */
export function runOptionLabel(run: Run): string {
  return [runDisplayName(run), run.model, runOutcome(run), ago(run.started_at), run.id.slice(0, 8)].filter(Boolean).join(" · ");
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

export function DatasetsTable({ datasets, experiments, selectedId, onOpen, unavailable }: { datasets: readonly Dataset[]; experiments: readonly ExperimentSummary[]; selectedId: string; onOpen: (id: string) => void; unavailable?: string }) {
  const rows = datasetRows(datasets, experiments);
  const capped = experiments.length >= EXPERIMENT_LIST_LIMIT;
  return <div className="evaluation-table-scroll evaluation-dataset-scroll" role="region" aria-label="Dataset list" tabIndex={0}>
    <table className="evaluation-experiment-table evaluation-dataset-table">
      <caption className="sr-only">Datasets, case counts, latest experiments and pass rates for the most recent finished experiment shown.</caption>
      <thead><tr><th scope="col">Dataset</th><th scope="col" className="evaluation-numeric-head">Cases</th><th scope="col">Last experiment</th><th scope="col">Pass rate</th></tr></thead>
      <tbody>{rows.map(({ dataset, latest, latestCompleted, experimentCount }) => <tr key={dataset.id} data-selected={selectedId === dataset.id}>
        <th scope="row"><button type="button" className="evaluation-experiment-name" aria-label={`Open dataset ${dataset.name}`} aria-pressed={selectedId === dataset.id} onClick={() => onOpen(dataset.id)}>{dataset.name}</button>
          <span className="evaluation-meta">Revision {dataset.latestVersion}{!unavailable && (!capped || experimentCount > 0) && ` · ${plural(experimentCount, "experiment")}${capped ? " shown" : ""}`}</span></th>
        <td className="evaluation-numeric"><span className="evaluation-compact-label" aria-hidden="true">Cases</span>{dataset.caseCount}</td>
        <td><span className="evaluation-compact-label" aria-hidden="true">Last experiment</span>
          {latest ? <><span className="evaluation-dataset-name">{latest.name}</span><span className="evaluation-meta">{latest.status === "completed" ? "Finished" : latest.status === "cancelled" ? "Cancelled" : latest.status === "queued" ? "Queued" : "Running"} {ago(latest.completedAt ?? latest.createdAt)}</span></>
          : <span className="evaluation-meta">{unavailable ?? (capped ? `None in newest ${EXPERIMENT_LIST_LIMIT}` : "Not run yet")}</span>}</td>
        <td><span className="evaluation-compact-label" aria-hidden="true">Pass rate</span>
          <PassRate experiment={latestCompleted} latestRevision={dataset.latestVersion} />
          {latestCompleted && latest !== latestCompleted && <span className="evaluation-meta">From {latestCompleted.name}</span>}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function PassRateHistogram({ experiments }: { experiments: readonly ExperimentSummary[] }) {
  const bins = passRateBins(experiments);
  const finished = bins.reduce((sum, bin) => sum + bin.count, 0);
  const allPassed = experiments.filter(({ status, summary }) =>
    status === "completed" && summary.total > 0 && summary.pass === summary.total && summary.passRate === 1).length;
  const summary = finished ? `${plural(finished, "finished experiment")}. ${allPassed} passed every case.` : "No finished experiments yet.";
  const label = (from: number, to: number) => to === 100 ? `${from}–100%` : `${from}–${to - 1}%`;
  return <section aria-labelledby="evaluation-pass-rate-title" className="evaluation-panel evaluation-chart-panel">
    <ChartFrame
      interactive
      summary={summary}
      title={<><h2 id="evaluation-pass-rate-title">Pass rates</h2><p className="evaluation-meta">{finished ? summary : "Finished experiments appear here by pass rate."}</p></>}
      table={{ caption: "Finished experiments by pass rate", columns: ["Pass rate", "Experiments"], rows: bins.map(bin => [label(bin.from, bin.to), String(bin.count)]) }}
    >
      <Histogram label={`Pass rates. ${summary}`} bins={bins} unitLabel="experiments" height={128} formatValue={value => `${value}%`} emptyLabel="No finished experiments yet" />
    </ChartFrame>
  </section>;
}

export function EvaluationKpis({ datasets, experiments, onOpen }: { datasets: readonly Dataset[]; experiments: readonly ExperimentSummary[]; onOpen: (id: string) => void }) {
  const cases = datasets.reduce((sum, item) => sum + item.caseCount, 0);
  const finished = experiments.filter(item => item.status === "completed");
  const latest = [...finished].sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))[0];
  const active = experiments.filter(item => item.status === "queued" || item.status === "running").length;
  const capped = experiments.length >= EXPERIMENT_LIST_LIMIT;
  const tiles = [
    { label: "Datasets", value: String(datasets.length), detail: plural(cases, "saved case") },
    { label: "Experiments", value: String(experiments.length), detail: active ? `${active} queued or running` : capped ? `Newest ${EXPERIMENT_LIST_LIMIT}` : `${finished.length} finished` },
    { label: "Latest pass rate", value: latest ? percent(latest.summary.passRate) : "—", detail: latest ? `${latest.name} · ${ago(latest.completedAt ?? latest.createdAt)}` : "No finished results", experiment: latest },
    { label: "Inconclusive", value: latest ? String(latest.summary.inconclusive) : "—", detail: latest ? "Latest finished result" : "No finished results" },
  ];
  return <dl className="evaluation-kpis" aria-label="Evaluation summary">{tiles.map(({ label, value, detail, experiment }) =>
    <div key={label} className="evaluation-kpi">
      <dt>{label}</dt>
      <dd className="evaluation-kpi-value">{experiment
        ? <button type="button" aria-label={`Inspect latest result for ${experiment.name}, ${value} passed`} onClick={() => onOpen(experiment.id)}>
          {value}<ArrowUpRight aria-hidden="true" size={16} />
        </button>
        : value}</dd>
      <dd className="evaluation-kpi-detail" title={detail}>{detail}</dd>
    </div>)}</dl>;
}
