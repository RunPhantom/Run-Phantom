import { Link, useSearchParams } from "react-router-dom";
import { ExperimentComparison, type ComparisonSelection } from "../../components/evaluations/Comparison";
import { readChange } from "../../components/evaluations/results-model";
import { PageHeader } from "../../components/ui/typography";
import { useMirroredParam } from "../../hooks/use-mirrored-param";
import { EvaluationAlert, RefreshButton, useExperiments, useRefreshEvaluations } from "./data";
import { EXPERIMENTS_PATH } from "./legacy-path";

export function ComparePage() {
  const [linked, setLinked] = useSearchParams();
  const [query, setQuery] = useMirroredParam(linked.toString(), (next, replace) => setLinked(new URLSearchParams(next), { replace, preventScrollReset: true }));
  const params = new URLSearchParams(query);
  const experiments = useExperiments();
  const refresh = useRefreshEvaluations();
  const only = (name: string) => params.getAll(name).length === 1 ? params.get(name)! : "";
  const selection: ComparisonSelection = { baseline: only("baseline"), candidate: only("candidate"), dataset: only("dataset"), caseId: only("case"), change: readChange(only("change")) };
  function select({ caseId, ...patch }: Partial<ComparisonSelection>, replace: boolean) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries({ ...patch, ...(caseId === undefined ? {} : { case: caseId }) })) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    setQuery(next.toString(), replace);
  }
  return <div className="evaluation-workspace">
    <PageHeader title="Compare experiments" className="evaluation-header" eyebrow={<Link to={EXPERIMENTS_PATH}>Experiments</Link>}
      actions={<RefreshButton disabled={experiments.isLoading} onRefresh={refresh} />} />
    <EvaluationAlert message={experiments.error?.message} onRefresh={refresh} />
    {experiments.isLoading ? <p role="status" className="evaluation-meta">Loading experiments…</p>
      : experiments.data && <div className="evaluation-analysis-grid"><ExperimentComparison experiments={experiments.data} selection={selection} onSelect={select} /></div>}
  </div>;
}
