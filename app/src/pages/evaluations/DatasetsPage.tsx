import { Link, useNavigate } from "react-router-dom";
import { Upload } from "lucide-react";
import { DatasetsTable } from "../../components/evaluations/EvaluationOverview";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { plural } from "../../utils/helpers";
import { EvaluationAlert, RefreshButton, useDatasets, useExperiments, useRefreshEvaluations } from "./data";
import { NewDatasetButton, useNewDataset, useOpenDataset } from "./dataset-parts";
import { DATASETS_PATH, datasetPath } from "./legacy-path";
import { WorkspaceNotice } from "./workspace";

export function DatasetsPage() {
  const navigate = useNavigate();
  const datasets = useDatasets(), experiments = useExperiments();
  const list = datasets.data ?? [];
  const create = useNewDataset({ onCreated: useOpenDataset() });
  const refresh = useRefreshEvaluations();
  return <div className="evaluation-workspace">
    <PageHeader title="Datasets" className="evaluation-header" description="Each dataset holds test cases taken from real runs."
      actions={<>
        <RefreshButton disabled={datasets.isFetching || experiments.isLoading} onRefresh={refresh} />
        <Button asChild variant="outline"><Link to={`${DATASETS_PATH}/import`}><Upload aria-hidden="true" />Import</Link></Button>
        {!!list.length && <NewDatasetButton primary onClick={create.open} />}
      </>} />
    <EvaluationAlert message={(datasets.error ?? experiments.error)?.message} onRefresh={refresh} />
    <WorkspaceNotice />
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : !list.length ? <div className="evaluation-empty">
          <p>No datasets yet. Create one, or open a run and choose Evaluate run from its menu.</p>
          <Button onClick={create.open}>Create a dataset</Button>
        </div>
          : <section aria-label="Saved datasets" className="space-y-3">
            <p className="evaluation-meta">{plural(list.length, "dataset")}</p>
            <DatasetsTable datasets={list} experiments={experiments.data ?? []}
              unavailable={experiments.isLoadingError ? "Unavailable" : experiments.isLoading ? "Loading…" : undefined}
              onOpen={id => void navigate(datasetPath(id, "latest"))} />
          </section>}
    {create.dialog}
  </div>;
}
