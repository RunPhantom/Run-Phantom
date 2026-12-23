import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { X } from "lucide-react";
import type { DatasetRevision } from "../../api/evaluations";
import { getRunRow } from "../../api/runs";
import { CaseHistory } from "../../components/evaluations/CaseHistory";
import { DatasetEditor } from "../../components/evaluations/DatasetEditor";
import { runOutcome } from "../../components/evaluations/EvaluationOverview";
import { Button } from "../../components/ui/button";
import { Eyebrow, PageHeader } from "../../components/ui/typography";
import { ago, runDisplayName } from "../../utils/helpers";
import { EvaluationAlert, RefreshButton, useRefreshEvaluations } from "./data";
import { DatasetAlert, DatasetPicker, focusInPage, NewDatasetButton, RevisionState, useNewDataset, useRequestedFocus, useSavedRevision } from "./dataset-parts";
import { DATASETS_PATH, datasetPath, NEW_CASE_PATH, withQuery } from "./legacy-path";
import { datasetLink, useDatasetWorkspace } from "./use-dataset-workspace";
import { WorkspaceNotice } from "./workspace";

export function CasePage() {
  const { datasetId, caseId } = useParams();
  return datasetId && caseId ? <SavedCase key={`${datasetId}:${caseId}`} datasetId={datasetId} caseId={caseId} /> : <NewCase />;
}

function NewCase() {
  const [params, setParams] = useSearchParams(), navigate = useNavigate();
  const workspace = useDatasetWorkspace(datasetLink(params));
  const { datasets, datasetId, visibleRevision, latestVersion, historical, draft, beforeChange } = workspace;
  const hasDatasets = !!datasets.data?.length;
  const refresh = useRefreshEvaluations(beforeChange);
  const runId = params.get("runId") ?? "";
  const run = useQuery({ queryKey: ["evaluations", "linked-run", runId], enabled: !!runId,
    queryFn: ({ signal }) => getRunRow(runId, signal), staleTime: Infinity, retry: false });
  const linkedRun = run.data, runName = linkedRun ? runDisplayName(linkedRun) : runId.slice(0, 12);
  function select(id: string, version: number | "latest", state: { keepControlFocus: true } | { focus: "dataset" | "case" }) {
    const next = new URLSearchParams(params);
    next.set("datasetId", id);
    next.set("version", String(version));
    const path = withQuery(NEW_CASE_PATH, next);
    void navigate(path, { preventScrollReset: true, state });
    return path;
  }
  const create = useNewDataset({
    defaultName: linkedRun ? `${runDisplayName(linkedRun)} regression cases`.slice(0, 128) : "", seed: runId, before: beforeChange,
    onCreated: next => select(next.datasetId, next.version, { focus: "case" }),
  });
  const saved = useSavedRevision((next: DatasetRevision) => select(next.datasetId, next.version, { focus: "dataset" }));
  const createReason = useId();
  const ready = !!visibleRevision && !historical;
  useRequestedFocus(runId ? "case" : undefined, ready);

  return <div className="evaluation-workspace">
    <PageHeader title="New case" className="evaluation-header" eyebrow={<Link to={DATASETS_PATH}>Datasets</Link>}
      actions={<>
        <RefreshButton disabled={datasets.isFetching} onRefresh={refresh} />
        {hasDatasets && <NewDatasetButton onClick={create.open} />}
        {visibleRevision && <Button asChild variant="outline"><Link to={datasetPath(datasetId, historical ? visibleRevision.version : "latest")}>View full dataset</Link></Button>}
      </>} />
    <EvaluationAlert message={create.error || workspace.error} onRefresh={refresh} />
    <WorkspaceNotice />
    {runId && <section aria-label="Run to evaluate" className="evaluation-linked-run">
      <div className="evaluation-linked-run-copy">
        <Eyebrow marker tone="accent">Evaluate run</Eyebrow>
        <h2>Add <span title={runId}>{runName}</span> as a test case</h2>
        {linkedRun && <p className="evaluation-meta">{[linkedRun.model, runOutcome(linkedRun), `started ${ago(linkedRun.started_at)}`].filter(Boolean).join(" · ")} · <Link to={`/runs/${encodeURIComponent(runId)}`}>Open run</Link></p>}
        {run.isError || run.isSuccess && !linkedRun
          ? <p role="alert">This run could not be loaded. Check whether it is still available.</p>
          : historical ? <p>Select the latest revision to add this run.</p>
            : <p>{hasDatasets ? "It is preselected as the source run. Add your checks, then save a new revision." : "Create a dataset first. This run will be the source of your first case."}</p>}
      </div>
      <Button variant="ghost" size="icon-sm" className="evaluation-linked-run-dismiss" aria-label="Dismiss" onClick={() => {
        const next = new URLSearchParams(params);
        next.delete("runId");
        next.delete("toolSpanId");
        setParams(next, { preventScrollReset: true, state: { keepControlFocus: true } });
      }}><X aria-hidden="true" /></Button>
      {hasDatasets ? ready && <a className="evaluation-linked-run-action" href="#new-case"
        onClick={event => { event.preventDefault(); focusInPage("case"); }}>Go to the case form</a>
        : datasets.isSuccess && <div className="evaluation-linked-run-form">{create.nameField}{create.createButton(createReason)}</div>}
    </section>}
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? !draft && <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : !hasDatasets && !runId && <div className="evaluation-empty"><p>A case belongs to a dataset. Create one to continue.</p><Button onClick={create.open}>Create a dataset</Button></div>}
    {hasDatasets && <section id="evaluation-dataset" aria-label="Selected dataset" className="evaluation-panel scroll-mt-6 space-y-4">
      <DatasetPicker workspace={workspace} onSelect={(id, version) => select(id, version, { keepControlFocus: true })} />
      <RevisionState workspace={workspace} />
      {historical && <Button variant="link" onClick={() => select(datasetId, latestVersion, { focus: "case" })}>Use latest revision</Button>}
      {visibleRevision && <div className="evaluation-cases">
        <DatasetEditor key={`${visibleRevision.datasetId}:${visibleRevision.version}`} guardRef={workspace.guardRef} revision={visibleRevision}
          latestVersion={draft ? draft.version : latestVersion} initialRunId={runId} onSaved={saved} onDraft={workspace.setOpenDraft} />
      </div>}
    </section>}
    {create.dialog}
  </div>;
}

function SavedCase({ datasetId, caseId }: { datasetId: string; caseId: string }) {
  const [params, setParams] = useSearchParams();
  const versions = params.getAll("version");
  const workspace = useDatasetWorkspace({ ids: [datasetId], versions: versions.length ? versions : ["latest"] });
  const { datasets, visibleRevision, latestVersion, historical, draft, beforeChange } = workspace;
  const refresh = useRefreshEvaluations(beforeChange);
  const item = visibleRevision?.cases.find(entry => entry.id === caseId);
  const show = (version: number, state?: { focus: "dataset" }) => {
    const next = new URLSearchParams(params);
    next.set("version", String(version));
    setParams(next, { preventScrollReset: true, state });
    return window.location.pathname;
  };
  const saved = useSavedRevision(next => show(next.version, { focus: "dataset" }));
  useRequestedFocus(undefined, !!visibleRevision);
  return <div className="evaluation-workspace">
    <PageHeader title={item?.name ?? "Case"} className="evaluation-header"
      eyebrow={<Link to={datasetPath(datasetId, historical ? visibleRevision?.version : "latest")}>{visibleRevision?.datasetName ?? workspace.dataset?.name ?? "Dataset"}</Link>}
      actions={<>
        <RefreshButton disabled={datasets.isFetching} onRefresh={refresh} />
        {visibleRevision && <Button asChild variant="outline"><Link to={datasetPath(datasetId, historical ? visibleRevision.version : "latest")}>View full dataset</Link></Button>}
      </>} />
    <DatasetAlert workspace={workspace} onRefresh={refresh} />
    <WorkspaceNotice />
    {visibleRevision && !item && !draft && <div role="alert" className="evaluation-alert"><span>This case is not in revision {visibleRevision.version}.</span>
        <Link to={datasetPath(datasetId, visibleRevision.version)}>See its cases</Link></div>}
    {visibleRevision && (item || draft) && <section id="evaluation-dataset" aria-label="Selected dataset" className="evaluation-panel scroll-mt-6 space-y-4">
      <RevisionState workspace={workspace} />
      {historical && <Button variant="link" onClick={() => show(latestVersion)}>Use latest revision</Button>}
      <DatasetEditor key={`${visibleRevision.datasetId}:${visibleRevision.version}`} guardRef={workspace.guardRef} revision={visibleRevision}
        latestVersion={draft ? draft.version : latestVersion} initialRunId="" initialCaseId={caseId} onSaved={saved} onDraft={workspace.setOpenDraft} />
      <CaseHistory datasetId={datasetId} caseId={caseId} />
    </section>}
  </div>;
}
