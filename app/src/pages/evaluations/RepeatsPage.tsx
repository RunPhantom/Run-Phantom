import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { RepeatedTrials } from "../../components/evaluations/RepeatedTrials";
import { PageHeader } from "../../components/ui/typography";
import { EvaluationAlert, RefreshButton, useExperiments, useRefreshEvaluations } from "./data";
import { experimentPath, EXPERIMENTS_PATH } from "./legacy-path";
import { useMirroredParam } from "../../hooks/use-mirrored-param";

export function RepeatsPage() {
  const [params, setParams] = useSearchParams(), navigate = useNavigate();
  const experiments = useExperiments();
  const refresh = useRefreshEvaluations();
  const [ids, setIds] = useMirroredParam(params.get("ids") ?? "", value => {
    const next = new URLSearchParams(params);
    if (value) next.set("ids", value);
    else next.delete("ids");
    setParams(next, { replace: true, preventScrollReset: true });
  });
  return <div className="evaluation-workspace">
    <PageHeader title="Repeated trials" className="evaluation-header" eyebrow={<Link to={EXPERIMENTS_PATH}>Experiments</Link>}
      actions={<RefreshButton disabled={experiments.isLoading} onRefresh={refresh} />} />
    <EvaluationAlert message={experiments.error?.message} onRefresh={refresh} />
    {experiments.isLoading ? <p role="status" className="evaluation-meta">Loading experiments…</p>
      : <div className="evaluation-analysis-grid"><RepeatedTrials experiments={experiments.data ?? []}
        selected={[...new Set(ids.split(",").filter(Boolean))]} onSelect={next => setIds(next.join(","))}
        onOpen={(id, caseId) => void navigate(experimentPath(id, caseId))} /></div>}
  </div>;
}
