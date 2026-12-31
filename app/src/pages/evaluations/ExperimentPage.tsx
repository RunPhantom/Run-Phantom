import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { GitCompare } from "lucide-react";
import { evaluationsApi } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { ExperimentResults, readResultsQuery, type ResultsQuery } from "../../components/evaluations/Experiments";
import { previousComparable } from "../../components/evaluations/overview-model";
import { useBaselines } from "../../components/evaluations/use-experiments";
import { useMirroredParam } from "../../hooks/use-mirrored-param";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { EvaluationAlert, RefreshButton, useExperiments, useRefreshEvaluations } from "./data";
import { COMPARE_PATH, experimentPath, EXPERIMENTS_PATH, isExperimentId, withQuery } from "./legacy-path";
import { WorkspaceNotice } from "./workspace";

export function ExperimentPage() {
  const { experimentId = "" } = useParams(), [linked, setLinked] = useSearchParams(), navigate = useNavigate();
  const experiments = useExperiments(), list = experiments.data ?? [];
  const refresh = useRefreshEvaluations();
  const valid = isExperimentId(experimentId);
  const listed = list.find(item => item.id === experimentId);
  // A retained experiment can still be opened after it rolls out of the newest summaries.
  const retained = useQuery({
    queryKey: ["evaluations", "experiment", experimentId],
    queryFn: ({ signal }) => evaluationsApi.experiment(experimentId, signal),
    enabled: valid && !!experiments.data && !listed, retry: false,
  });
  const deleted = !valid || !listed && retained.error instanceof ApiError && retained.error.status === 404;
  const unavailable = deleted || !listed && retained.isError && !retained.data;
  const [query, setQuery] = useMirroredParam(linked.toString(), (next, replace) => setLinked(new URLSearchParams(next), { replace, preventScrollReset: true }));
  const params = new URLSearchParams(query);
  function select({ caseId, ...patch }: Partial<ResultsQuery>, replace = true) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries({ ...patch, ...(caseId === undefined ? {} : { case: caseId }) })) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    setQuery(next.toString(), replace);
  }
  const previous = listed && previousComparable(listed, list), baselines = useBaselines(listed?.datasetId ?? retained.data?.datasetId ?? "");
  const approved = baselines.data?.find(item => item.endedAt === null), against = approved && approved.experimentId !== experimentId ? "approved" : previous?.id;
  return <div className="evaluation-workspace">
    <PageHeader title="Experiment results" pageName={listed?.name ?? retained.data?.name} className="evaluation-header" eyebrow={<Link to={EXPERIMENTS_PATH}>Experiments</Link>}
      actions={<>
        <RefreshButton disabled={experiments.isLoading} onRefresh={refresh} />
        {!unavailable && <Button asChild variant={against ? "default" : "outline"}><Link to={withQuery(COMPARE_PATH, { ...(against ? { baseline: against } : {}), candidate: experimentId })}>
          <GitCompare aria-hidden="true" />{against === "approved" ? "Compare with baseline" : against ? "Compare with previous" : "Compare"}</Link></Button>}
      </>} />
    <EvaluationAlert message={experiments.error?.message} onRefresh={refresh} />
    <WorkspaceNotice running={!listed || listed.status === "queued" || listed.status === "running" || listed.batchResult?.state === "running"} />
    <section aria-label="Saved experiments" className="evaluation-panel space-y-4">
      {experiments.isRefetchError && <p className="evaluation-meta">Showing the experiments loaded before this error. Run Phantom will keep trying.</p>}
      {unavailable ? <div role="alert" className="evaluation-alert">
        <span>{deleted ? "This experiment was deleted or never existed on this machine." : "This experiment is unavailable. Choose a saved experiment or try again."}</span>
        <span className="flex flex-wrap gap-2">
          {!deleted && <Button variant="outline" size="sm" onClick={() => void retained.refetch()}>Retry experiment</Button>}
          <Button asChild variant="outline" size="sm"><Link to={EXPERIMENTS_PATH}>See all experiments</Link></Button>
        </span>
      </div>
        : <div role="group" aria-label="Selected experiment">
          {experiments.isLoading || !experiments.isLoadingError && !listed && !retained.data ? <p role="status" className="evaluation-meta">Loading experiment results…</p>
            : <ExperimentResults key={experimentId} experimentId={experimentId} experiments={list} query={readResultsQuery(params)} onQuery={select} onStarted={next => void navigate(experimentPath(next.id))} />}
        </div>}
    </section>
  </div>;
}
