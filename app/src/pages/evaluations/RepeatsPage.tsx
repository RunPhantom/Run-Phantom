import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { RepeatedTrials } from "../../components/evaluations/RepeatedTrials";
import { PageHeader } from "../../components/ui/typography";
import { RefreshButton, useRefreshEvaluations } from "./data";
import { experimentPath, EXPERIMENTS_PATH } from "./legacy-path";

export function RepeatsPage() {
  const [params] = useSearchParams(), navigate = useNavigate(), refresh = useRefreshEvaluations();
  return <div className="evaluation-workspace">
    <PageHeader title="Repeated trials" className="evaluation-header" eyebrow={<Link to={EXPERIMENTS_PATH}>Experiments</Link>}
      actions={<RefreshButton disabled={false} onRefresh={refresh} />} />
    <div className="evaluation-analysis-grid"><RepeatedTrials selected={[...new Set((params.get("ids") ?? "").split(",").filter(Boolean))]}
      onOpen={(id, caseId) => void navigate(experimentPath(id, caseId))} /></div>
  </div>;
}
