import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { DatasetsTable, EvaluationKpis, PassRateHistogram } from "../../components/evaluations/EvaluationOverview";
import { EvaluationsEmptyState } from "../../components/evaluations/EvaluationsEmptyState";
import { EXPERIMENT_LIST_LIMIT } from "../../components/evaluations/overview-model";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { plural } from "../../utils/helpers";
import { EvaluationAlert, RefreshButton, useDatasets, useExperiments, useRefreshEvaluations } from "./data";
import { NewDatasetButton, useNewDataset, useOpenDataset } from "./dataset-parts";
import { datasetPath, EVALUATIONS_PATH, experimentPath, legacyEvaluationPath } from "./legacy-path";
import { WorkspaceNotice } from "./workspace";

export function OverviewPage() {
  const { search, hash, state } = useLocation();
  const moved = legacyEvaluationPath(search);
  return moved ? <Navigate to={moved + hash} state={state} replace /> : <Overview />;
}

function InvalidLink() {
  const [params, setParams] = useSearchParams();
  const experiment = params.has("experimentId"), dataset = params.has("datasetId") || params.has("version");
  if (!experiment && !dataset) return null;
  return <div role="alert" className="evaluation-alert">
    <span>{experiment ? "Invalid experiment link. Choose a saved experiment." : "Invalid dataset revision link. Choose a dataset and revision to continue."}</span>
    <Button variant="outline" size="sm" onClick={() => setParams({}, { replace: true })}>Clear selection</Button>
  </div>;
}

function Overview() {
  const navigate = useNavigate();
  const datasets = useDatasets(), experiments = useExperiments();
  const datasetList = datasets.data ?? [], experimentList = experiments.data ?? [];
  const create = useNewDataset({ onCreated: useOpenDataset() });
  const refresh = useRefreshEvaluations();
  const empty = datasets.isSuccess && !!experiments.data && !datasetList.length && !experimentList.length;
  return <div className="evaluation-workspace">
    <PageHeader title="Evaluations" className="evaluation-header"
      description={empty ? "Turn a captured run into a test case. Grade new runs against it and see what changed." : undefined}
      actions={<>
        <RefreshButton disabled={datasets.isFetching || experiments.isLoading} onRefresh={refresh} />
        {!empty && <NewDatasetButton primary={!datasetList.length} onClick={create.open} />}
      </>} />
    <InvalidLink />
    <EvaluationAlert message={(datasets.error ?? experiments.error)?.message} onRefresh={refresh} />
    <WorkspaceNotice />
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : empty ? <EvaluationsEmptyState onCreate={create.open} />
          : <>
            {experiments.data && <>
              {experimentList.length >= EXPERIMENT_LIST_LIMIT && <p className="evaluation-meta">All experiment totals, pass rates and comparisons here cover the newest {EXPERIMENT_LIST_LIMIT} experiments.</p>}
              <EvaluationKpis datasets={datasetList} experiments={experimentList} onOpen={id => void navigate(experimentPath(id))} />
            </>}
            <div className="evaluation-overview-grid">
              <section aria-labelledby="evaluation-datasets-title" className="evaluation-panel">
                <div className="evaluation-panel-head">
                  <h2 id="evaluation-datasets-title">Datasets</h2>
                  <span className="evaluation-meta">{plural(datasetList.length, "dataset")}</span>
                </div>
                {datasetList.length ? <DatasetsTable datasets={datasetList} experiments={experimentList}
                  unavailable={experiments.isLoadingError ? "Unavailable" : experiments.isLoading ? "Loading…" : undefined}
                  onOpen={id => void navigate(datasetPath(id, "latest"))} />
                  : <p className="evaluation-empty-note">No datasets remain. You can still inspect results from deleted datasets.</p>}
              </section>
              {experiments.data && <PassRateHistogram experiments={experimentList} />}
            </div>
          </>}
    {create.dialog}
  </div>;
}
