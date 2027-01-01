import { ExternalEvidencePanel } from "../../components/ExternalEvidencePanel";
import { FindingComparison } from "../../components/evaluations/FindingComparison";
import { ReportNavigation } from "../../components/evaluations/EvaluationNavigation";
import { LeaveGuard } from "../../components/evaluations/leave-guard";
import { useDatasets, useExperiments } from "./data";

export function ReportsPage() {
  const datasets = useDatasets(), experiments = useExperiments();
  return <LeaveGuard title="Leave this report?">
    <ReportNavigation />
    <ExternalEvidencePanel datasetList={datasets} experimentList={experiments} />
  </LeaveGuard>;
}

export function FindingsPage() {
  return <LeaveGuard title="Leave this comparison?">
    <ReportNavigation />
    <FindingComparison experimentList={useExperiments()} />
  </LeaveGuard>;
}
