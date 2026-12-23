import { Link, useSearchParams } from "react-router-dom";
import { RegressionMonitor } from "../../components/evaluations/RegressionMonitor";
import { PageHeader } from "../../components/ui/typography";
import { EvaluationAlert, RefreshButton, useRefreshEvaluations } from "./data";
import { DatasetPicker, RevisionState } from "./dataset-parts";
import { DATASETS_PATH, datasetPath } from "./legacy-path";
import { datasetLink, useDatasetWorkspace } from "./use-dataset-workspace";

export function LivePage() {
  const [params, setParams] = useSearchParams();
  const workspace = useDatasetWorkspace(datasetLink(params, "dataset"));
  const { datasets, datasetId, visibleRevision } = workspace;
  const refresh = useRefreshEvaluations();
  return <div className="evaluation-workspace">
    <PageHeader title="Live checks" className="evaluation-header" description="Check runs as they arrive against the rules in one dataset."
      actions={<RefreshButton disabled={datasets.isFetching} onRefresh={refresh} />} />
    <EvaluationAlert message={workspace.error} onRefresh={refresh} />
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : !datasets.data?.length ? <p className="evaluation-empty-note">Live checks use the cases in a dataset. <Link to={DATASETS_PATH}>Create a dataset</Link> first.</p>
          : <section aria-label="Watched dataset" className="evaluation-panel space-y-4">
            <DatasetPicker workspace={workspace} onSelect={(dataset, version) => {
              const next = new URLSearchParams(params);
              next.set("dataset", dataset);
              next.set("version", String(version));
              setParams(next, { preventScrollReset: true });
            }} />
            <RevisionState workspace={workspace} />
            {visibleRevision && (visibleRevision.cases.length
              ? <RegressionMonitor key={`${visibleRevision.datasetId}:${visibleRevision.version}`} revision={visibleRevision} />
              : <p className="evaluation-empty-note">This revision has no cases to check runs against. <Link to={datasetPath(datasetId, visibleRevision.version)}>Open the dataset</Link></p>)}
          </section>}
  </div>;
}
