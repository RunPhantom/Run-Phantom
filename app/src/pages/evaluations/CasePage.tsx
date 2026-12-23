import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { CaseEditor } from "../../components/evaluations/CaseEditor";
import type { DatasetCase, DatasetRevision } from "../../../../src/evaluations/protocol";
import { CaseHistory } from "../../components/evaluations/CaseHistory";
import { LeaveGuard } from "../../components/evaluations/leave-guard";
import { useKeepWork } from "../../components/evaluations/unsaved-work";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { useDatasets } from "./data";
import { DatasetAlert, useSavedRevision } from "./dataset-parts";
import { DATASETS_PATH, datasetPath } from "./legacy-path";
import { useDatasetWorkspace } from "./use-dataset-workspace";
import { WorkspaceNotice } from "./workspace";

const returnToDataset = { focus: "dataset" } as const;

export function CasePage() {
  const { datasetId, caseId } = useParams();
  return <LeaveGuard title={caseId ? "Discard your changes?" : "Discard this case?"}>{datasetId && caseId ? <SavedCase key={`${datasetId}:${caseId}`} datasetId={datasetId} caseId={caseId} /> : <NewCase />}</LeaveGuard>;
}

function NewCase() {
  const [params] = useSearchParams(), navigate = useNavigate(), keepWork = useKeepWork(), datasets = useDatasets();
  const one = (name: string) => { const all = params.getAll(name); return all.length === 1 ? all[0] : ""; };
  const runId = one("runId"), toolSpanId = one("toolSpanId"), datasetId = one("datasetId");
  const unclear = ["runId", "toolSpanId", "datasetId"].some(name => params.getAll(name).length > 1);
  const missing = !!datasetId && datasets.isSuccess && !datasets.isFetching && !datasets.data.some(item => item.id === datasetId);
  const saved = useSavedRevision(next => {
    const path = datasetPath(next.datasetId, "latest");
    keepWork(() => void navigate(path, { state: returnToDataset }));
    return path;
  });
  return <div className="evaluation-workspace">
    <PageHeader title={runId ? "Create regression case" : "New case"} className="evaluation-header" eyebrow={<Link to={DATASETS_PATH}>Datasets</Link>}
      description={runId ? "Turn this run into a test, so the same mistake is caught next time." : "One input, and the checks that a good run must pass."}
      actions={runId ? <Button asChild variant="outline"><Link to={`/runs/${encodeURIComponent(runId)}`} target="_blank" rel="noreferrer">Open run</Link></Button> : undefined} />
    <WorkspaceNotice />
    {unclear && <p role="alert" className="evaluation-alert">This link names more than one run or dataset, so none was chosen. Pick them below.</p>}
    {missing && <p role="alert" className="evaluation-alert">The dataset in this link was deleted or never existed on this machine. Choose another one below.</p>}
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError && !datasets.data ? <div role="alert" className="evaluation-alert"><span>Your datasets could not be read. {datasets.error.message}</span><Button variant="outline" size="sm" onClick={() => void datasets.refetch()}>Try again</Button></div>
        : <section aria-label="Case" className="evaluation-panel"><CaseEditor key={`${runId}\n${toolSpanId}\n${datasetId}`} source={{ kind: "new", runId, toolSpanId, datasetId }} datasets={datasets.data ?? []}
          onSaved={revision => saved(revision, `Saved in ${revision.datasetName}, revision ${revision.version}.`)}
          onCancel={() => void navigate(datasetId && !missing ? datasetPath(datasetId, "latest") : DATASETS_PATH)} /></section>}
  </div>;
}

function SavedCase({ datasetId, caseId }: { datasetId: string; caseId: string }) {
  const [params, setParams] = useSearchParams(), navigate = useNavigate(), keepWork = useKeepWork();
  const versions = params.getAll("version");
  const workspace = useDatasetWorkspace({ ids: [datasetId], versions: versions.length ? versions : ["latest"] });
  const { datasets, visibleRevision, latestVersion } = workspace, address = versions.join("\n");
  const read = visibleRevision?.cases.find(entry => entry.id === caseId), [changed, setChanged] = useState(false);
  const [opened, setOpened] = useState<{ address: string; revision: DatasetRevision; item: DatasetCase; historical: boolean } | null>(null);
  // A reconnect reads everything again. What someone is editing stays open through a newer revision or a failed read, and saving compares the two.
  const held = changed && opened?.address === address ? opened : null;
  if (!held && visibleRevision && read && (opened?.revision !== visibleRevision || opened.item !== read || opened.address !== address || opened.historical !== workspace.historical)) setOpened({ address, revision: visibleRevision, item: read, historical: workspace.historical });
  const revision = held?.revision ?? visibleRevision, item = held?.item ?? read, historical = held?.historical ?? workspace.historical, back = datasetPath(datasetId, historical ? revision?.version : "latest");
  const saved = useSavedRevision(next => {
    const path = datasetPath(next.datasetId, "latest");
    keepWork(() => void navigate(path, { state: returnToDataset }));
    return path;
  });
  return <div className="evaluation-workspace">
    <PageHeader title={item?.name ?? "Case"} className="evaluation-header" eyebrow={<Link to={back}>{revision?.datasetName ?? workspace.dataset?.name ?? "Dataset"}</Link>}
      description={revision ? historical || latestVersion > revision.version ? `Revision ${revision.version}. The latest is ${latestVersion}.` : `Revision ${revision.version}, the latest` : undefined} />
    <DatasetAlert workspace={workspace} onRefresh={() => void workspace.refetch()}>
      {!!workspace.selectionError && !workspace.missing && <Button variant="outline" size="sm" onClick={() => setParams({ version: "latest" }, { state: { keepControlFocus: true } })}>Go to latest</Button>}
    </DatasetAlert>
    <WorkspaceNotice />
    {historical && item && <div role="status" className="evaluation-notice"><span>You are viewing revision {revision!.version}. Go to the latest one to make changes.</span>
      <Button variant="link" onClick={() => setParams({ version: "latest" }, { state: { keepControlFocus: true } })}>Go to latest</Button></div>}
    {(datasets.isLoading || workspace.revision.isLoading) && <p role="status" className="evaluation-meta">Loading this case…</p>}
    {revision && !item && <div role="alert" className="evaluation-alert"><span>This case is not in revision {revision.version}.</span><Link to={datasetPath(datasetId, revision.version)}>See its cases</Link></div>}
    {revision && item && <>
      <section aria-label="Case" className="evaluation-panel"><CaseEditor key={`${revision.version}`} source={{ kind: "saved", datasetId, item, readOnly: historical }} datasets={datasets.data ?? []} onChanged={setChanged}
        onSaved={next => saved(next, `Saved in ${next.datasetName}, revision ${next.version}.`)} onCancel={() => void navigate(back)} /></section>
      <CaseHistory datasetId={datasetId} caseId={caseId} /></>}
  </div>;
}
