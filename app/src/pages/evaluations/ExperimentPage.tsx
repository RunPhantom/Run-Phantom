import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { GitCompare } from "lucide-react";
import { evaluationsApi } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { ExperimentResults } from "../../components/evaluations/Experiments";
import { Field, Select } from "../../components/evaluations/field";
import { previousComparable } from "../../components/evaluations/overview-model";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { EvaluationAlert, RefreshButton, useExperiments, useRefreshEvaluations } from "./data";
import { COMPARE_PATH, experimentPath, EXPERIMENTS_PATH, isExperimentId, withQuery } from "./legacy-path";
import { WorkspaceNotice } from "./workspace";

export function ExperimentPage() {
  const { experimentId = "" } = useParams(), [params] = useSearchParams(), navigate = useNavigate();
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
  const cases = params.getAll("case");
  const previous = listed && previousComparable(listed, list);
  return <div className="evaluation-workspace">
    <PageHeader title="Experiment results" className="evaluation-header" eyebrow={<Link to={EXPERIMENTS_PATH}>Experiments</Link>}
      actions={<>
        <RefreshButton disabled={experiments.isLoading} onRefresh={refresh} />
        {!unavailable && <Button asChild variant="outline"><Link to={withQuery(COMPARE_PATH, { ...(previous ? { baseline: previous.id } : {}), candidate: experimentId })}>
          <GitCompare aria-hidden="true" />{previous ? "Compare with previous" : "Compare"}</Link></Button>}
      </>} />
    <EvaluationAlert message={experiments.error?.message} onRefresh={refresh} />
    <WorkspaceNotice />
    <section aria-label="Saved experiments" className="evaluation-panel space-y-4">
      {experiments.isRefetchError && <p className="evaluation-meta">Showing the experiments loaded before this error. Run Phantom will keep trying.</p>}
      {!experiments.isLoading && !experiments.isLoadingError && <Field label="View experiment">
        <Select value={unavailable ? "" : experimentId} onChange={event => { if (event.target.value) void navigate(experimentPath(event.target.value)); }}>
          <option value="" disabled>Choose an experiment</option>
          {!unavailable && !listed && <option value={experimentId}>{retained.data?.name ?? "Linked experiment"}</option>}
          {list.map(item => <option key={item.id} value={item.id}>{item.name} · {item.status} · r{item.datasetVersion}</option>)}
        </Select>
      </Field>}
      {unavailable ? <div role="alert" className="evaluation-alert">
        <span>{deleted ? "This experiment was deleted or never existed on this machine." : "This experiment is unavailable. Choose a saved experiment or try again."}</span>
        <span className="flex flex-wrap gap-2">
          {!deleted && <Button variant="outline" size="sm" onClick={() => void retained.refetch()}>Retry experiment</Button>}
          <Button asChild variant="outline" size="sm"><Link to={EXPERIMENTS_PATH}>See all experiments</Link></Button>
        </span>
      </div>
        : <div role="group" aria-label="Selected experiment">
          {experiments.isLoading || !experiments.isLoadingError && !listed && !retained.data ? <p role="status" className="evaluation-meta">Loading experiment results…</p>
            : <ExperimentResults key={experimentId} experimentId={experimentId} linkedCaseId={cases.length === 1 ? cases[0] : ""} />}
        </div>}
    </section>
  </div>;
}
