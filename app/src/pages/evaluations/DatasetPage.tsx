import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { evaluationsApi, type DatasetRevision } from "../../api/evaluations";
import { BaselineLine } from "../../components/evaluations/BaselineLine";
import { DatasetCases } from "../../components/evaluations/DatasetCases";
import { DatasetExecution } from "../../components/evaluations/DatasetExecution";
import { DatasetFileLine } from "../../components/evaluations/DatasetFileLine";
import { RevisionChanges } from "../../components/evaluations/RevisionChanges";
import { Button } from "../../components/ui/button";
import { ConfirmDialog } from "../../components/ui/confirm-dialog";
import { PageHeader } from "../../components/ui/typography";
import { plural } from "../../utils/helpers";
import { RefreshButton, useRefreshEvaluations } from "./data";
import { DatasetAlert, DatasetPicker, useNewExperiment, useOperation, useRequestedFocus, useSavedRevision } from "./dataset-parts";
import { casePath, DATASETS_PATH, datasetPath, LIVE_PATH, NEW_CASE_PATH, withQuery } from "./legacy-path";
import { useDatasetWorkspace } from "./use-dataset-workspace";
import { useEvaluationWorkspace, useIsCurrent, WorkspaceNotice } from "./workspace";

export function DatasetPage() {
  const { datasetId: linked = "" } = useParams(), [params] = useSearchParams();
  const versions = params.getAll("version");
  const workspace = useDatasetWorkspace({ ids: [linked], versions: versions.length ? versions : ["latest"] });
  const { datasets, revision, datasetId, visibleRevision, latestVersion, historical, selectionError } = workspace;
  const queryClient = useQueryClient(), navigate = useNavigate(), isCurrent = useIsCurrent(), { notify } = useEvaluationWorkspace();
  const { busy, error, setError, perform } = useOperation();
  const refreshList = useRefreshEvaluations();
  const refresh = () => { setError(""); refreshList(); };
  const experiment = useNewExperiment(workspace);
  function open(id: string, version: number | "latest", state: { keepControlFocus: true } | { focus: "dataset" }) {
    const path = datasetPath(id, version);
    void navigate(path, { preventScrollReset: true, state });
    return path;
  }
  const saved = useSavedRevision((next: DatasetRevision) => open(next.datasetId, next.version, { focus: "dataset" }));
  useRequestedFocus(!!visibleRevision);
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
  const [deleting, setDeleting] = useState(false);
  const remove = async () => {
    await evaluationsApi.deleteDataset(datasetId);
    if (!isCurrent()) return;
    notify("Dataset deleted. Its experiments are still listed.", DATASETS_PATH);
    void navigate(DATASETS_PATH, { replace: true });
    await queryClient.invalidateQueries({ queryKey: ["evaluations"] });
  };
  const count = visibleRevision?.cases.length ?? 0, name = visibleRevision?.datasetName ?? workspace.dataset?.name ?? "Dataset";

  return <div className="evaluation-workspace">
    <PageHeader title={name} className="evaluation-header"
      eyebrow={<Link to={DATASETS_PATH}>Datasets</Link>}
      description={visibleRevision && `Revision ${visibleRevision.version}${historical ? "" : ", the latest"} · ${plural(count, "case")}`}
      actions={<>
        <RefreshButton disabled={datasets.isFetching} onRefresh={refresh} />
        <Button variant="outline" disabled={busy || !visibleRevision} onClick={exportRevision}>Export selected revision</Button>
        {!workspace.missing && experiment.button}
      </>} />
    {!workspace.missing && visibleRevision && experiment.hint(historical && <Button variant="link" onClick={() => open(datasetId, latestVersion, { focus: "dataset" })}>Use latest revision</Button>)}
    <DatasetAlert workspace={workspace} error={error} onRefresh={refresh} />
    <WorkspaceNotice />
    {datasets.isLoading && <p role="status" className="evaluation-meta">Loading datasets…</p>}
    {!!datasets.data?.length && <section id="evaluation-dataset" aria-label="Selected dataset" className="evaluation-panel scroll-mt-6 space-y-4">
      <DatasetPicker workspace={workspace} disabled={busy} onSelect={(id, version) => open(id, version, { keepControlFocus: true })} />
      {revision.isLoading && datasetId && !selectionError && <p role="status" className="evaluation-meta">Loading dataset revision…</p>}
      {visibleRevision && historical && <p role="status" className="evaluation-notice">You are viewing revision {visibleRevision.version}. The latest is {latestVersion}, and only that one can be changed.</p>}
      {visibleRevision && <RevisionChanges key={`${datasetId}:${visibleRevision.version}`} revision={visibleRevision} latestVersion={latestVersion} historical={historical} onSaved={saved} />}
      {visibleRevision && <>
        <BaselineLine datasetId={datasetId} />
        <DatasetFileLine datasetId={datasetId} />
      </>}
      {visibleRevision && <DatasetCases key={visibleRevision.datasetId} revision={visibleRevision} readOnly={historical} caseHref={id => casePath(datasetId, id, historical ? visibleRevision.version : "latest")}
        addHref={withQuery(NEW_CASE_PATH, { datasetId })} importHref={withQuery(`${DATASETS_PATH}/import`, { datasetId })} onSaved={saved} />}
      {!!count && visibleRevision && <>
        <DatasetExecution revision={visibleRevision} onUseCaptures={experiment.launch} />
        <p className="evaluation-meta"><Link to={withQuery(LIVE_PATH, { dataset: datasetId, version: String(visibleRevision.version) })}>Check recent runs against this revision</Link></p>
      </>}
      {datasetId && !selectionError && !revision.isLoading && <div className="dataset-delete"><Button variant="destructive-outline" size="sm" disabled={busy} onClick={() => setDeleting(true)}>Delete dataset</Button></div>}
    </section>}
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} title={`Delete ${name} and its ${plural(latestVersion, "revision")}?`} confirmLabel="Delete dataset" busyLabel="Deleting…"
      description="Its baseline and saved agent runs go too. Its experiments and their reviews stay. This cannot be undone." onConfirm={remove} />
    {experiment.dialog}
  </div>;
}
