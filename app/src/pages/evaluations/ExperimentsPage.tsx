import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { GitCompare } from "lucide-react";
import { ExperimentIndex, type ExperimentFilters } from "../../components/evaluations/ExperimentIndex";
import { ScoreDistribution } from "../../components/evaluations/ScoreDistribution";
import { useOverview } from "../../components/evaluations/use-experiments";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { useMirroredParam } from "../../hooks/use-mirrored-param";
import { EvaluationAlert, RefreshButton, useDatasets, useExperiments, useRefreshEvaluations } from "./data";
import { COMPARE_PATH, datasetPath, DATASETS_PATH, experimentPath, EXPERIMENTS_PATH, withQuery } from "./legacy-path";
import { WorkspaceNotice } from "./workspace";

export function ExperimentsPage() {
  const [linked, setLinked] = useSearchParams(), navigate = useNavigate();
  const [query, setQuery] = useMirroredParam(linked.toString(), next => setLinked(new URLSearchParams(next), { replace: true, preventScrollReset: true }));
  const params = new URLSearchParams(query);
  const datasets = useDatasets(), experiments = useExperiments(), overview = useOverview();
  const list = experiments.data ?? [];
  const refresh = useRefreshEvaluations();
  const datasetId = params.get("dataset") ?? "";
  const datasetName = datasets.data?.find(item => item.id === datasetId)?.name ?? list.find(item => item.datasetId === datasetId)?.datasetName;
  const page = Number(params.get("page"));
  const filters: ExperimentFilters = {
    q: params.get("q") ?? "", outcome: params.get("outcome") ?? "all", dataset: datasetId,
    page: Number.isSafeInteger(page) && page > 0 ? page - 1 : 0,
  };
  function filter({ q, outcome, dataset, page }: ExperimentFilters) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries({ q, outcome: outcome === "all" ? "" : outcome, dataset, page: page ? String(page + 1) : "" })) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    setQuery(next.toString());
  }
  const comparePath = withQuery(COMPARE_PATH, datasetId ? { dataset: datasetId } : {});
  return <div className="evaluation-workspace">
    <PageHeader title="Experiments" className="evaluation-header" description={list.length ? "Changes compare with the approved baseline, or with the result before it. Select two or more to compare them." : undefined}
      actions={<>
        <RefreshButton disabled={experiments.isLoading} onRefresh={refresh} />
        {!!list.length && <>
          <Button asChild variant="outline"><Link to={comparePath}><GitCompare aria-hidden="true" />Compare</Link></Button>
        </>}
      </>} />
    <EvaluationAlert message={(experiments.error ?? datasets.error)?.message} onRefresh={refresh} />
    <WorkspaceNotice />
    <section aria-label="Saved experiments" className="evaluation-panel space-y-4">
      {experiments.isRefetchError && <p className="evaluation-meta">Showing the experiments loaded before this error. Run Phantom will keep trying.</p>}
      {experiments.isLoading ? <p role="status" className="evaluation-meta">Loading experiments…</p>
        : experiments.isLoadingError ? <p className="evaluation-meta">Experiments are unavailable. Refresh evaluations to try again.</p>
          : !list.length ? <div className="evaluation-empty">
            <p>No experiments yet. Open a dataset and choose New experiment to grade captured runs against its cases.</p>
            <Button asChild variant="outline"><Link to={datasetName ? datasetPath(datasetId, "latest") : DATASETS_PATH}>{datasetName ? `Open ${datasetName}` : "Go to datasets"}</Link></Button>
          </div>
            : <ExperimentIndex experiments={list} overview={overview.data ?? []} ready={!overview.isLoading} filters={filters} datasetName={datasetId ? datasetName ?? "an unavailable dataset" : ""} onFilter={filter}
              onOpen={id => void navigate(experimentPath(id))}
              onCompare={(baseline, candidate, change) => void navigate(withQuery(COMPARE_PATH, { baseline, candidate, ...(change ? { change } : {}) }))}
              onRepeats={ids => void navigate(withQuery(`${EXPERIMENTS_PATH}/repeats`, { ids: ids.join(",") }))} />}
    </section>
    {!!list.length && <details className="evaluation-management"><summary>Score distribution</summary><div className="evaluation-analysis-grid"><ScoreDistribution experiments={list} /></div></details>}
  </div>;
}
