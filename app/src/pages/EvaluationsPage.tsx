import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { FlaskConical, Plus, RefreshCw, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent } from "../components/ui/dialog";
import { Eyebrow, PageHeader } from "../components/ui/typography";
import { Input } from "../components/ui/input";
import { DisabledReason, Field, Select } from "../components/evaluations/field";
import { DatasetEditor } from "../components/evaluations/DatasetEditor";
import { DatasetExecution } from "../components/evaluations/DatasetExecution";
import type { BeforeDatasetChange } from "../components/evaluations/use-dataset-draft-guard";
import type { ExperimentCandidates } from "../components/evaluations/experiment-candidates";
import { RegressionMonitor } from "../components/evaluations/RegressionMonitor";
import { RepeatedTrials } from "../components/evaluations/RepeatedTrials";
import { StartExperiment, ExperimentResults, CompareExperiments } from "../components/evaluations/Experiments";
import { textareaClass } from "../components/evaluations/RuleEditor";
import { evaluationsApi, type DatasetRevision, type Experiment } from "../api/evaluations";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "../../../src/evaluations/json-evidence";
import { ExternalEvidencePanel } from "../components/ExternalEvidencePanel";
import { FindingComparison } from "../components/evaluations/FindingComparison";
import { ScenarioWorkspace } from "../components/evaluations/ScenarioWorkspace";
import { EvaluationNavigation, EvaluationSections, focusEvaluationTarget, requestedSection, type EvaluationTarget } from "../components/evaluations/EvaluationNavigation";
import { EXPERIMENT_LIST_LIMIT, experimentRefreshInterval } from "../components/evaluations/overview-model";
import { ExperimentIndex, type ComparisonRequest } from "../components/evaluations/ExperimentIndex";
import { DatasetsTable, EvaluationKpis, PassRateHistogram, runOutcome } from "../components/evaluations/EvaluationOverview";
import { EvaluationsEmptyState } from "../components/evaluations/EvaluationsEmptyState";
import { ago, plural, runDisplayName } from "../utils/helpers";
import { getRunRow } from "../api/runs";
import { ApiError } from "../api/request";
import { useReturnFocus } from "../hooks/use-return-focus";
import { useRunPhantomEvent } from "../hooks/use-runphantom-ws";

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

export function EvaluationsPage() {
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const location = useLocation();
  const [workspace, setWorkspace] = useState({ key: 0, clearedAt: "" });
  const generation = useRef(0);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useRunPhantomEvent("clear", () => {
    // Invalidate late mutation callbacks synchronously, before React resets every open draft.
    generation.current++;
    for (const scope of ["evaluations", "evaluation-response-spans", "evidence"]) {
      queryClient.removeQueries({ queryKey: [scope] });
    }
    const view = params.get("view");
    setParams(view ? { view } : {}, { replace: true });
    setWorkspace({ key: generation.current, clearedAt: location.key });
  });
  const view = params.get("view");
  const active = view === "scenarios" || view === "findings" || view === "evidence" ? view : "regression";
  return <>
    <EvaluationNavigation active={active} onView={next => setParams(previous => {
      const target = new URLSearchParams(previous);
      if (next === "regression") target.delete("view");
      else target.set("view", next);
      return target;
    })} />
    {/* A scenario script is the user's own work, so a clear must not remount it. It drops its captured data itself. */}
    {active === "scenarios" ? <ScenarioWorkspace />
      // Router replacements can lag a render. Never seed a fresh form from the old URL.
      : location.key !== workspace.clearedAt &&
        <EvaluationWorkspace key={workspace.key} isCurrent={() => mounted.current && generation.current === workspace.key} />}
  </>;
}

function EvaluationWorkspace({ isCurrent }: { isCurrent: () => boolean }) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const queryClient = useQueryClient();
  const local = !["evidence", "findings"].includes(params.get("view") ?? "");
  const datasets = useQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets });
  const experiments = useQuery({
    queryKey: ["evaluations", "experiments"], queryFn: evaluationsApi.experiments,
    refetchInterval: query => experimentRefreshInterval(query.state.data, !!query.state.error),
    refetchOnWindowFocus: true,
  });
  // A failed poll keeps the last loaded list, so open results and unsaved review notes stay mounted.
  const experimentList = experiments.data ?? [];
  const hasDatasets = !!datasets.data?.length;
  const section = requestedSection(params);
  const focusedLocation = useRef("");
  const focusAfterDialog = useRef<EvaluationTarget | null>(null);
  const [openDraft, setOpenDraft] = useState<DatasetRevision | null>(null);
  const explicitSelection = params.has("datasetId") || params.has("version");
  const datasetValues = params.getAll("datasetId"), versionValues = params.getAll("version");
  const linkedDataset = datasetValues[0] ?? "", linkedVersion = versionValues[0] ?? "";
  // The dataset picker follows new saves on reload. Numeric links always pin an immutable revision.
  const followLatest = linkedVersion === "latest";
  const validSelection = datasetValues.length === 1 && versionValues.length === 1
    && linkedDataset.length > 0 && linkedDataset.length <= 128 && !linkedDataset.includes(String.fromCharCode(0))
    && (followLatest || /^[1-9]\d*$/.test(linkedVersion) && Number.isSafeInteger(Number(linkedVersion)));
  const selectedVersion = validSelection && !followLatest ? Number(linkedVersion) : undefined;
  const chosenDataset = explicitSelection ? validSelection ? linkedDataset : "" : openDraft?.datasetId;
  // Unsaved edits keep the revision they started from. A background refetch can bring a newer one, a new default dataset or an error.
  const draft = openDraft && openDraft.datasetId === chosenDataset && openDraft.version === (selectedVersion ?? openDraft.version) ? openDraft : null;
  const datasetId = chosenDataset ?? datasets.data?.[0]?.id ?? "";
  const dataset = datasets.data?.find(item => item.id === datasetId);
  const revision = useQuery({
    queryKey: ["evaluations", "revision", datasetId, selectedVersion],
    queryFn: () => evaluationsApi.revision(datasetId, selectedVersion),
    enabled: local && !!dataset, refetchOnMount: explicitSelection ? "always" : true,
  });
  const selectionError = explicitSelection && !validSelection ? "Invalid dataset revision link. Choose a dataset and revision to continue."
    : (explicitSelection || draft) && !datasets.isFetching && !datasets.error && !dataset ? "Selected dataset is unavailable or was deleted. Choose another dataset to continue."
      : explicitSelection && !draft && revision.isError ? "Selected dataset revision is unavailable. Choose an existing revision to continue." : "";
  const visibleRevision = draft ?? (dataset && !selectionError && !datasets.isError && !revision.isError ? revision.data : undefined);
  // Another client can save between the two reads. The dataset list may then trail the revision that was just loaded.
  const latestVersion = Math.max(dataset?.latestVersion ?? 1, revision.data?.version ?? 1);
  const listIsBehind = !!dataset && dataset.latestVersion < latestVersion;
  useEffect(() => {
    if (listIsBehind) void queryClient.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
  }, [listIsBehind, latestVersion, queryClient]);
  const historicalSelection = !!visibleRevision && visibleRevision.version < latestVersion;
  const draftGuard = useRef<BeforeDatasetChange>(null);
  // Selections are links, so the editor's router guard covers them. Actions that replace the editor in place ask here.
  function beforeDatasetChange(action: () => void) {
    if (draftGuard.current) draftGuard.current(action);
    else action();
  }
  function selectRevision(id: string, nextVersion?: number, move = false) {
    // Unsaved edits stay on "latest" after a newer save elsewhere, so name the revision to leave them.
    if (historicalSelection && id === draft?.datasetId) nextVersion ??= latestVersion;
    const next = new URLSearchParams(params);
    next.set("datasetId", id);
    next.set("version", String(nextVersion ?? "latest"));
    next.delete("caseId");
    if (move && linkedRunId && !hasDatasets) next.delete("section");
    else next.set("section", "dataset");
    setParams(next, { preventScrollReset: true, state: { keepControlFocus: !move } });
  }
  const [datasetName, setDatasetName] = useState("");
  const linkedRunId = params.get("runId") ?? "";
  const fetchedRun = useQuery({ queryKey: ["evaluations", "linked-run", linkedRunId], enabled: local && !!linkedRunId,
    queryFn: ({ signal }) => getRunRow(linkedRunId, signal), staleTime: Infinity, retry: false });
  const linkedRun = fetchedRun.data;
  const linkedRunName = linkedRun ? runDisplayName(linkedRun) : linkedRunId.slice(0, 12);
  const [nameTouched, setNameTouched] = useState(false);
  const seededName = useRef("");
  const defaultName = linkedRun ? `${runDisplayName(linkedRun)} regression cases`.slice(0, 128) : "";
  useEffect(() => {
    // Offer a ready dataset name once per linked run; a later refetch must not refill a cleared field.
    if (!defaultName || nameTouched || seededName.current === linkedRunId) return;
    seededName.current = linkedRunId;
    setDatasetName(defaultName);
  }, [defaultName, linkedRunId, nameTouched]);
  const requestedExperiment = params.get("experimentId") ?? "";
  const selectedExperiment = params.getAll("experimentId").length === 1 && /^[\w-]{1,128}$/.test(requestedExperiment) ? requestedExperiment : "";
  const inList = experimentList.some(item => item.id === selectedExperiment);
  // A retained experiment can still be opened after it rolls out of the newest summaries.
  const retained = useQuery({
    queryKey: ["evaluations", "experiment", selectedExperiment],
    queryFn: ({ signal }) => evaluationsApi.experiment(selectedExperiment, signal),
    enabled: local && !!selectedExperiment && !!experiments.data && !inList, retry: false,
  });
  const invalidExperiment = params.has("experimentId") && !selectedExperiment;
  const validCaseLink = !!selectedExperiment && params.getAll("caseId").length === 1 && !!params.get("caseId");
  function openExperiment(id: string, caseId?: string) {
    const next = new URLSearchParams(params);
    if (id) next.set("experimentId", id);
    else next.delete("experimentId");
    if (caseId) next.set("caseId", caseId);
    else next.delete("caseId");
    next.set("section", "experiments");
    setParams(next, { preventScrollReset: true });
  }
  const [portableJson, setPortableJson] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [experimentOpen, setExperimentOpen] = useState(false);
  const [proposed, setProposed] = useState<ExperimentCandidates>();
  const [compareRequest, setCompareRequest] = useState<ComparisonRequest | null>(null);
  const busyRef = useRef(false);
  const createFocus = useReturnFocus(), experimentFocus = useReturnFocus();
  // Captures from a registered execution are only a proposal. The dialog verifies them again before grading.
  const openExperimentDialog = (candidates?: ExperimentCandidates) => { experimentFocus.remember(); setProposed(candidates); setExperimentOpen(true); };
  const openCreate = () => { setError(""); createFocus.remember(); setCreateOpen(true); };
  const createReason = useId(), createDialogReason = useId(), experimentReason = useId(), importReason = useId();
  async function perform(work: () => Promise<void>) { if (busyRef.current) return; busyRef.current = true; setBusy(true); setError(""); try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not complete this operation."); } finally { busyRef.current = false; setBusy(false); } }
  function saved(next: DatasetRevision) {
    if (!isCurrent()) return;
    queryClient.setQueryData(["evaluations", "revision", next.datasetId, next.version], next);
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
    if (createOpen) focusAfterDialog.current = "dataset";
    selectRevision(next.datasetId, next.version, true);
    setNotice(`Saved ${next.datasetName}, revision ${next.version}.`);
  }
  function started(next: Experiment) {
    if (!isCurrent()) return;
    queryClient.setQueryData(["evaluations", "experiment", next.id], next);
    focusAfterDialog.current = "results";
    openExperiment(next.id);
    setExperimentOpen(false);
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "experiments"] });
    setNotice(`Experiment ${next.name} started. Results fill in as each check finishes.`);
  }
  async function importJson(value: string) {
    if (new TextEncoder().encode(value).byteLength > MAX_IMPORT_BYTES) throw new Error("Dataset import exceeds 2 MiB.");
    let parsed: unknown;
    try { parsed = parseUniqueJsonEvidence(value); } catch (cause) {
      if (cause instanceof LossyJsonNumberError || cause instanceof DuplicateJsonKeyError) throw cause;
      throw new Error("Dataset import is not valid JSON.");
    }
    saved(await evaluationsApi.importDataset(parsed)); setPortableJson(""); setCreateOpen(false);
    setNotice("Portable dataset imported. Local source identities were not imported.");
  }
  async function createDataset() { saved(await evaluationsApi.createDataset(datasetName.trim())); setDatasetName(""); setCreateOpen(false); }
  function refreshEvaluations() {
    beforeDatasetChange(() => {
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["evaluations"] });
    });
  }
  const queryError = datasets.error ?? revision.error ?? experiments.error;
  const evidence = params.get("view") === "evidence";
  const findings = params.get("view") === "findings";
  const upstreamError = (datasets.error || experiments.error) && <p role="alert" className="evaluation-upstream-error">{datasets.error?.message || experiments.error?.message}. Some evaluation context is unavailable. Refresh this page to try again.</p>;
  const showExperiments = hasDatasets || experimentList.length > 0 || !!selectedExperiment;
  const ready = !datasets.isLoading && !experiments.isLoading;
  const linkedCaseReady = !!linkedRunId && !!visibleRevision && !historicalSelection;
  const showResult = selectedExperiment && (!section || section === "experiments" && !location.state?.focusList);
  const target: EvaluationTarget | undefined = !section && linkedCaseReady && !selectedExperiment ? "case"
    : showResult ? "results" : section;
  useEffect(() => {
    if (!local || !ready || !target || focusedLocation.current === location.key || location.state?.keepControlFocus) return;
    if (target === "dataset" && !hasDatasets || target === "results" && !showExperiments) return;
    const frame = requestAnimationFrame(() => {
      focusedLocation.current = location.key;
      // Results that already moved focus to the linked case keep it.
      if (target === "results" && validCaseLink && document.getElementById("evaluation-results")?.contains(document.activeElement)) return;
      focusEvaluationTarget(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [local, ready, target, validCaseLink, location.key, location.state, hasDatasets, showExperiments]);
  function closeFocus(event: Event, restore: (event: Event) => void) {
    if (!focusAfterDialog.current) return restore(event);
    event.preventDefault();
    focusEvaluationTarget(focusAfterDialog.current);
    focusAfterDialog.current = null;
  }
  if (findings) return <>{upstreamError}<FindingComparison experiments={experimentList} /></>;
  if (evidence) return <>{upstreamError}<ExternalEvidencePanel datasets={datasets.isError ? [] : datasets.data ?? []} experiments={experimentList} /></>;

  const emptyWorkspace = datasets.isSuccess && !!experiments.data && !showExperiments && !linkedRunId;
  const createBlocker = !datasetName.trim() ? "Name the dataset to create it." : null;
  const experimentBlocker = revision.isLoading ? "Loading the selected revision…"
    : !visibleRevision ? "Choose a dataset first."
    : historicalSelection ? "Select the latest revision to start an experiment."
      : !visibleRevision.cases.length ? "Add a case and save a new revision first." : null;
  const openDataset = (id: string) => selectRevision(id, undefined, true);
  const nameField = <Field label="Dataset name"><Input value={datasetName} onChange={event => { setNameTouched(true); setDatasetName(event.target.value); }} placeholder="Checkout regression cases" maxLength={128} /></Field>;
  const createButton = (reasonId: string) => <div className="space-y-2"><Button disabled={busy || !!createBlocker} aria-describedby={createBlocker ? reasonId : undefined} onClick={() => beforeDatasetChange(() => void perform(createDataset))}>Create dataset</Button><DisabledReason id={reasonId} reason={!busy && createBlocker} /></div>;

  return <><div className="evaluation-workspace">
    <PageHeader title="Evaluations" className="evaluation-header"
      description={hasDatasets || experimentList.length ? undefined : "Turn a captured run into a test case. Grade new runs against it and see what changed."}
      actions={<>
        <Button variant="outline" disabled={datasets.isFetching || experiments.isLoading}
          onClick={refreshEvaluations}>
          <RefreshCw aria-hidden="true" /><span>Refresh</span>
        </Button>
        {!emptyWorkspace && (!linkedRunId || hasDatasets) && <Button variant={hasDatasets ? "outline" : "default"} onClick={openCreate}>
          <Plus aria-hidden="true" />New dataset
        </Button>}
      </>} />
    {showExperiments && <div className="evaluation-workflow">
      <EvaluationSections hasDatasets={hasDatasets} />
      {hasDatasets && <Button disabled={!!experimentBlocker} aria-describedby={experimentBlocker ? experimentReason : undefined}
        onClick={() => openExperimentDialog()}>
        <FlaskConical aria-hidden="true" />New experiment
      </Button>}
    </div>}
    {hasDatasets && <div className="evaluation-workflow-context">
      {visibleRevision && <span><strong>{visibleRevision.datasetName}</strong> · Revision {visibleRevision.version} · {plural(visibleRevision.cases.length, "case")}</span>}
      {experimentBlocker ? <div className="evaluation-next-step">
        <DisabledReason id={experimentReason} reason={experimentBlocker} />
        {historicalSelection ? <Button variant="link" onClick={() => openDataset(datasetId)}>Use latest revision</Button>
          : visibleRevision && !visibleRevision.cases.length && <Button variant="link" onClick={() => focusEvaluationTarget("case")}>Go to case editor</Button>}
      </div> : <span>Grade captured runs against this revision.</span>}
    </div>}
    {invalidExperiment && <div role="alert" className="evaluation-alert">Invalid experiment link. Choose a saved experiment.
      <Button variant="outline" onClick={() => openExperiment("")}>Clear selection</Button>
    </div>}
    {((error && !createOpen) || selectionError || queryError) && <div role="alert" className="evaluation-alert"><span>{(!createOpen && error) || selectionError || queryError?.message}</span><Button variant="destructive-outline" size="sm" onClick={refreshEvaluations}>Refresh evaluations</Button></div>}
    {notice && <p role="status" className="evaluation-notice">{notice}</p>}
    {linkedRunId && <section aria-label="Run to evaluate" className="evaluation-linked-run">
      <div className="evaluation-linked-run-copy">
        <Eyebrow marker tone="accent">Evaluate run</Eyebrow>
        <h2>Add <span title={linkedRunId}>{linkedRunName}</span> as a test case</h2>
        {linkedRun && <p className="evaluation-meta">{[linkedRun.model, runOutcome(linkedRun), `started ${ago(linkedRun.started_at)}`].filter(Boolean).join(" · ")} · <Link to={`/runs/${encodeURIComponent(linkedRunId)}`}>Open run</Link></p>}
        {fetchedRun.isError || fetchedRun.isSuccess && !linkedRun
          ? <p role="alert">This run could not be loaded. Check whether it is still available.</p>
          : historicalSelection ? <p>Select the latest revision to add this run.</p>
            : <p>{hasDatasets ? "It is preselected as the source run. Add your checks, then save a new revision." : "Create a dataset first. This run will be the source of your first case."}</p>}
      </div>
      <Button variant="ghost" size="icon-sm" className="evaluation-linked-run-dismiss" aria-label="Dismiss" onClick={() => {
        const next = new URLSearchParams(params);
        next.delete("runId");
        next.delete("toolSpanId");
        setParams(next, { preventScrollReset: true, state: { keepControlFocus: true } });
      }}><X aria-hidden="true" /></Button>
      {hasDatasets ? linkedCaseReady && <a className="evaluation-linked-run-action" href="#new-case"
        onClick={event => { event.preventDefault(); focusEvaluationTarget("case"); }}>Go to the case form</a>
        : !datasets.isLoading && !datasets.isError && <div className="evaluation-linked-run-form">{nameField}{createButton(createReason)}</div>}
    </section>}
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : emptyWorkspace ? <EvaluationsEmptyState onCreate={openCreate} />
          : !hasDatasets && !experimentList.length ? null
          : <>
            {experiments.data && <>
              {experimentList.length >= EXPERIMENT_LIST_LIMIT && <p className="evaluation-meta">All experiment totals, pass rates and comparisons here cover the newest {EXPERIMENT_LIST_LIMIT} experiments.</p>}
              <EvaluationKpis datasets={datasets.data ?? []} experiments={experimentList} onOpen={openExperiment} />
            </>}
            <div className="evaluation-overview-grid">
              <section aria-labelledby="evaluation-datasets-title" className="evaluation-panel">
                <div className="evaluation-panel-head">
                  <h2 id="evaluation-datasets-title">Datasets</h2>
                  <span className="evaluation-meta">{plural(datasets.data?.length ?? 0, "dataset")}</span>
                </div>
                {hasDatasets ? <DatasetsTable datasets={datasets.data ?? []} experiments={experimentList}
                  unavailable={experiments.isLoadingError ? "Unavailable" : experiments.isLoading ? "Loading…" : undefined}
                  selectedId={selectionError ? "" : datasetId} onOpen={openDataset} />
                  : <p className="evaluation-empty-note">No datasets remain. You can still inspect results from deleted datasets.</p>}
              </section>
              {experiments.data && <PassRateHistogram experiments={experimentList} />}
            </div>
          </>}
    {showExperiments && <section id="evaluation-experiments" aria-label="Saved experiments" className="evaluation-panel space-y-4">
      <div className="evaluation-panel-head">
        <h2>Experiments</h2>
        {!!experimentList.length && <span className="evaluation-meta">Changes compare finished experiments on the same dataset revision.</span>}
      </div>
      {experiments.isRefetchError && <p className="evaluation-meta">Showing the experiments loaded before this error. Run Phantom will keep trying.</p>}
      {experiments.isLoading ? <p role="status" className="evaluation-meta">Loading experiments…</p>
        : experiments.isLoadingError ? <p className="evaluation-meta">Experiments are unavailable. Refresh evaluations to try again.</p>
          : !experimentList.length ? <p className="evaluation-empty-note">{visibleRevision?.cases.length
            ? "No experiments yet. Choose New experiment to grade captured runs against your saved cases."
            : "No experiments yet. Add a case and save the revision to grade captured runs."}</p>
            : <ExperimentIndex experiments={experimentList} selectedId={selectedExperiment} onOpen={openExperiment}
              onCompare={(baseline, candidate, filter) => {
                setCompareRequest({ baseline, candidate, filter, nonce: Date.now() });
                const next = new URLSearchParams(params);
                next.delete("caseId");
                next.set("section", "compare");
                setParams(next, { preventScrollReset: true });
              }} />}
      {!experiments.isLoadingError && (!!experimentList.length || selectedExperiment) && <Field label="View experiment">
        <Select value={selectedExperiment} onChange={event => openExperiment(event.target.value)}>
          <option value="">Choose an experiment</option>
          {selectedExperiment && !inList && <option value={selectedExperiment}>{retained.data?.name ?? "Linked experiment"}</option>}
          {experimentList.map(item => <option key={item.id} value={item.id}>{item.name} · {item.status} · r{item.datasetVersion}</option>)}
        </Select>
      </Field>}
      {selectedExperiment && !experiments.isLoadingError && <div id="evaluation-results" role="group" aria-label="Selected experiment">
        {!inList && retained.isError && (!retained.data || retained.error instanceof ApiError && retained.error.status === 404) ? <div role="alert" className="evaluation-alert">
          This experiment is unavailable. Choose a saved experiment or try again.
          <Button variant="outline" onClick={() => void retained.refetch()}>Retry experiment</Button>
          <Button variant="outline" onClick={() => openExperiment("")}>Clear selection</Button>
        </div>
          : !inList && !retained.data ? <p role="status">Loading experiment results…</p>
            : <ExperimentResults key={selectedExperiment} experimentId={selectedExperiment} />}
      </div>}
    </section>}
    {hasDatasets && <section id="evaluation-dataset" aria-label="Selected dataset" className="evaluation-panel scroll-mt-6 space-y-4">
      <div className="evaluation-panel-head"><h2>{visibleRevision ? visibleRevision.datasetName : "Dataset"}</h2>
        <div className="evaluation-panel-actions"><Button variant="outline" disabled={busy || !visibleRevision} onClick={() => void perform(async () => { const exported = await evaluationsApi.exportDataset(datasetId, visibleRevision!.version); if (!isCurrent()) return; const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" })); const anchor = document.createElement("a"); anchor.href = url; anchor.download = `runphantom-dataset-r${visibleRevision!.version}.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); setNotice("Dataset exported. Source run links are left out so the file works in another workspace."); })}>Export selected revision</Button>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_200px]"><Field label="Dataset"><Select value={selectionError ? "" : datasetId} onChange={event => selectRevision(event.target.value)} disabled={busy}>{selectionError && <option value="">Choose an available dataset</option>}{datasets.data?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field><Field label="Revision"><Select value={selectionError ? "" : selectedVersion ?? draft?.version ?? latestVersion} onChange={event => selectRevision(datasetId, Number(event.target.value))} disabled={busy || !dataset}>{selectionError && <option value="">Choose an available revision</option>}{Array.from({ length: latestVersion }, (_, index) => index + 1).map(item => <option value={item} key={item}>Revision {item}{item === latestVersion ? " (latest)" : ""}</option>)}</Select></Field></div>
      {visibleRevision && <div className="evaluation-revision-context" aria-label="Selected dataset revision"><strong>{visibleRevision.datasetName}</strong><span>Revision {visibleRevision.version}{historicalSelection ? " · Historical" : " · Latest"}</span><span className="evaluation-meta">{plural(visibleRevision.cases.length, "saved case")}</span></div>}
      {revision.isLoading && datasetId && !selectionError && <p role="status" className="evaluation-meta">Loading dataset revision…</p>}
      {draft && historicalSelection && <p role="status" className="evaluation-notice">Revision {latestVersion} was saved elsewhere. Your unsaved edits started from revision {draft.version} and can’t be saved over it. Copy what you need, then choose revision {latestVersion}.</p>}
      {!!visibleRevision?.cases.length && <DatasetExecution revision={visibleRevision}
        onUseCaptures={experimentBlocker ? undefined : openExperimentDialog} />}
      {!!visibleRevision?.cases.length && <RegressionMonitor key={`${visibleRevision.datasetId}:${visibleRevision.version}`} revision={visibleRevision} />}
      {visibleRevision && <div className="evaluation-cases"><DatasetEditor guardRef={draftGuard} key={`${visibleRevision.datasetId}:${visibleRevision.version}`} revision={visibleRevision} latestVersion={draft ? draft.version : latestVersion} initialRunId={linkedRunId} onSaved={saved} onDraft={setOpenDraft} /></div>}
      {datasetId && !selectionError && <details className="evaluation-management"><summary>Delete this dataset</summary><div className="mt-2 space-y-3"><p className="evaluation-meta">Deleting removes every revision and its execution results. Wait for active executions to finish or cancel them first. Experiments and their human reviews stay available.</p><Button variant="destructive-outline" disabled={busy} onClick={() => beforeDatasetChange(() => void perform(async () => { await evaluationsApi.deleteDataset(datasetId); if (!isCurrent()) return; const next = new URLSearchParams(params); next.delete("datasetId"); next.delete("version"); next.set("section", "overview"); setParams(next, { replace: true }); await queryClient.invalidateQueries({ queryKey: ["evaluations"] }); setNotice("Dataset deleted. Its experiments are still listed."); }))}>Delete selected dataset</Button></div></details>}
    </section>}
    {showExperiments && <div className="evaluation-analysis-grid"><CompareExperiments experiments={experimentList} request={compareRequest} /><RepeatedTrials experiments={experimentList} onOpen={openExperiment} /></div>}
  </div>
    <Dialog open={createOpen} onOpenChange={open => { if (!busy) setCreateOpen(open); }}>
      <DialogContent title="New dataset" description="A dataset holds test cases built from captured runs. Name it now and add cases next." className="max-w-xl" onCloseAutoFocus={event => closeFocus(event, createFocus.onCloseAutoFocus)}>
        <div className="evaluation-dialog-body mt-5 space-y-4">
          {nameField}
          {createButton(createDialogReason)}
          <details className="border-t border-rp-line-muted pt-2"><summary>Import a dataset file instead</summary><div className="mt-3 space-y-4"><p className="evaluation-meta">Use a JSON file exported from Run Phantom. It brings case names, inputs, tags and rules; links to runs in the other workspace are left out.</p><Field label="Import dataset file"><input type="file" accept=".json,application/json" className="text-xs" disabled={busy} onChange={event => { const file = event.target.files?.[0]; if (file) void perform(async () => { if (file.size > MAX_IMPORT_BYTES) throw new Error("Dataset import exceeds 2 MiB."); setPortableJson(await file.text()); }); event.target.value = ""; }} /></Field><Field label="Dataset JSON"><textarea className={`${textareaClass} min-h-36`} maxLength={MAX_IMPORT_BYTES} value={portableJson} onChange={event => setPortableJson(event.target.value)} /></Field><div className="space-y-2"><Button variant="outline" disabled={busy || !portableJson.trim()} aria-describedby={!portableJson.trim() ? importReason : undefined} onClick={() => beforeDatasetChange(() => void perform(() => importJson(portableJson)))}>Import JSON</Button><DisabledReason id={importReason} reason={!busy && !portableJson.trim() && "Choose a file or paste the dataset JSON."} /></div></div></details>
          {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
        </div>
      </DialogContent>
    </Dialog>
    <Dialog open={experimentOpen} onOpenChange={setExperimentOpen}>
      <DialogContent title="New experiment" description={visibleRevision ? `${visibleRevision.datasetName} · revision ${visibleRevision.version} · ${plural(visibleRevision.cases.length, "case")}` : undefined} className="max-w-2xl" onCloseAutoFocus={event => closeFocus(event, experimentFocus.onCloseAutoFocus)}>
        <div className="evaluation-dialog-body mt-5">{visibleRevision && <StartExperiment key={`${visibleRevision.datasetId}:${visibleRevision.version}`} revision={visibleRevision} candidates={proposed} onStarted={started} />}</div>
      </DialogContent>
    </Dialog>
  </>;
}
