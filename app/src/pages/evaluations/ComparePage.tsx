import { Link, useSearchParams } from "react-router-dom";
import { CompareExperiments, type ComparisonSelection } from "../../components/evaluations/Experiments";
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
  const change = only("change");
  const selection: ComparisonSelection = {
    baseline: only("baseline"), candidate: only("candidate"), dataset: only("dataset"), caseId: only("case"),
    change: change === "regression" || change === "improvement" || change === "unchanged" || change === "inconclusive" ? change : "all",
  };
  function select({ caseId, change, ...pair }: ComparisonSelection, replace: boolean) {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries({ ...pair, case: caseId, change: change === "all" ? "" : change })) {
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
      : <div className="evaluation-analysis-grid"><CompareExperiments experiments={experiments.data ?? []} selection={selection} onSelect={select} /></div>}
  </div>;
}
