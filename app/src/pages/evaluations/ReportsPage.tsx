import { ExternalEvidencePanel } from "../../components/ExternalEvidencePanel";
import { FindingComparison } from "../../components/evaluations/FindingComparison";
import { ReportNavigation } from "../../components/evaluations/EvaluationNavigation";
import { useDatasets, useExperiments } from "./data";

function UpstreamError({ message }: { message: string | undefined }) {
  return message ? <p role="alert" className="evaluation-upstream-error">{message}. Some evaluation context is unavailable. Refresh this page to try again.</p> : null;
}

export function ReportsPage() {
  const datasets = useDatasets(), experiments = useExperiments();
  return <><ReportNavigation /><UpstreamError message={(datasets.error ?? experiments.error)?.message} />
    <ExternalEvidencePanel datasets={datasets.isError ? [] : datasets.data ?? []} experiments={experiments.data ?? []} /></>;
}

export function FindingsPage() {
  const datasets = useDatasets(), experiments = useExperiments();
  return <><ReportNavigation /><UpstreamError message={(datasets.error ?? experiments.error)?.message} />
    <FindingComparison experiments={experiments.data ?? []} /></>;
}
