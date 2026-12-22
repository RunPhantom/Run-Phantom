import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { evaluationsApi, type DatasetRevision } from "../../api/evaluations";
import { BaselineLine } from "../../components/evaluations/BaselineLine";
import { DatasetEditor } from "../../components/evaluations/DatasetEditor";
import { DatasetExecution } from "../../components/evaluations/DatasetExecution";
import { DatasetFileLine } from "../../components/evaluations/DatasetFileLine";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { EvaluationAlert, RefreshButton, useRefreshEvaluations } from "./data";
import { DatasetPicker, focusInPage, RevisionState, useNewExperiment, useOperation, useRequestedFocus, useSavedRevision } from "./dataset-parts";
import { DATASETS_PATH, datasetPath, LIVE_PATH, withQuery } from "./legacy-path";
import { useDatasetWorkspace } from "./use-dataset-workspace";
import { useEvaluationWorkspace, useIsCurrent, WorkspaceNotice } from "./workspace";

export function DatasetPage() {
  const { datasetId: linked = "" } = useParams(), [params] = useSearchParams();
  const versions = params.getAll("version");
  const workspace = useDatasetWorkspace({ ids: [linked], versions: versions.length ? versions : ["latest"] });
  const { datasets, revision, datasetId, visibleRevision, latestVersion, historical, draft, selectionError, beforeChange } = workspace;
  const queryClient = useQueryClient(), navigate = useNavigate(), isCurrent = useIsCurrent(), { notify } = useEvaluationWorkspace();
  const { busy, error, setError, perform } = useOperation();
  const refreshList = useRefreshEvaluations(beforeChange);
  const refresh = () => { setError(""); refreshList(); };
  const experiment = useNewExperiment(workspace);
  function open(id: string, version: number | "latest", state: { keepControlFocus: true } | { focus: "dataset" }) {
    const path = datasetPath(id, version);
    void navigate(path, { preventScrollReset: true, state });
    return path;
  }
  const saved = useSavedRevision((next: DatasetRevision) => open(next.datasetId, next.version, { focus: "dataset" }));
  useRequestedFocus(undefined, !!visibleRevision);
  const exportRevision = () => void perform(async () => {
    if (!visibleRevision) return;
    const exported = await evaluationsApi.exportDataset(datasetId, visibleRevision.version);
    if (!isCurrent()) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = `runphantom-dataset-r${visibleRevision.version}.json`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("Dataset exported. Source run links are left out so the file works in another workspace.");
  });
  const remove = () => beforeChange(() => void perform(async () => {
    await evaluationsApi.deleteDataset(datasetId);
    if (!isCurrent()) return;
    notify("Dataset deleted. Its experiments are still listed.", DATASETS_PATH);
    void navigate(DATASETS_PATH, { replace: true });
    await queryClient.invalidateQueries({ queryKey: ["evaluations"] });
  }));

  return <div className="evaluation-workspace">
    <PageHeader title={visibleRevision?.datasetName ?? workspace.dataset?.name ?? "Dataset"} className="evaluation-header"
      eyebrow={<Link to={DATASETS_PATH}>Datasets</Link>}
      actions={<>
        <RefreshButton disabled={datasets.isFetching} onRefresh={refresh} />
        <Button variant="outline" disabled={busy || !visibleRevision} onClick={exportRevision}>Export selected revision</Button>
        {!workspace.missing && experiment.button}
      </>} />
    {!workspace.missing && experiment.hint(historical
      ? <Button variant="link" onClick={() => open(datasetId, latestVersion, { focus: "dataset" })}>Use latest revision</Button>
      : visibleRevision && <Button variant="link" onClick={() => focusInPage("case")}>Go to case editor</Button>)}
    <EvaluationAlert message={error || workspace.error} onRefresh={refresh} />
    <WorkspaceNotice />
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : workspace.missing && !draft && <p className="evaluation-meta">This dataset was deleted or never existed on this machine. <Link to={DATASETS_PATH}>See all datasets</Link></p>}
    {!!datasets.data?.length && <section id="evaluation-dataset" aria-label="Selected dataset" className="evaluation-panel scroll-mt-6 space-y-4">
      <DatasetPicker workspace={workspace} disabled={busy} onSelect={(id, version) => open(id, version, { keepControlFocus: true })} />
      <RevisionState workspace={workspace} />
      {visibleRevision && <>
        <BaselineLine datasetId={datasetId} />
        <DatasetFileLine datasetId={datasetId} />
      </>}
      {!!visibleRevision?.cases.length && <>
        <DatasetExecution revision={visibleRevision} onUseCaptures={experiment.launch} />
        <p className="evaluation-meta"><Link to={withQuery(LIVE_PATH, { dataset: datasetId, version: String(visibleRevision.version) })}>Check recent runs against this revision</Link></p>
      </>}
      {visibleRevision && <div className="evaluation-cases">
        <DatasetEditor key={`${visibleRevision.datasetId}:${visibleRevision.version}`} guardRef={workspace.guardRef} revision={visibleRevision}
          latestVersion={draft ? draft.version : latestVersion} initialRunId="" onSaved={saved} onDraft={workspace.setOpenDraft} />
      </div>}
      {datasetId && !selectionError && !revision.isLoading && <details className="evaluation-management"><summary>Delete this dataset</summary><div className="mt-2 space-y-3">
        <p className="evaluation-meta">Deleting removes every revision and its execution results. Wait for active executions to finish or cancel them first. Experiments and their human reviews stay available.</p>
        <Button variant="destructive-outline" disabled={busy} onClick={remove}>Delete selected dataset</Button>
      </div></details>}
    </section>}
    {experiment.dialog}
  </div>;
}
