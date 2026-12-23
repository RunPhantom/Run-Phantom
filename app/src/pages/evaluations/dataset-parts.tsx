import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { FlaskConical, Plus } from "lucide-react";
import { evaluationsApi, type DatasetRevision, type Experiment } from "../../api/evaluations";
import { DisabledReason, Field, Select } from "../../components/evaluations/field";
import type { ExperimentCandidates } from "../../components/evaluations/experiment-candidates";
import { StartExperiment } from "../../components/evaluations/StartExperiment";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { useReturnFocus } from "../../hooks/use-return-focus";
import { useReturnedToPlace } from "../../hooks/use-route-scroll";
import { plural } from "../../utils/helpers";
import { EvaluationAlert } from "./data";
import { DATASETS_PATH, datasetPath, experimentPath } from "./legacy-path";
import type { DatasetWorkspace } from "./use-dataset-workspace";
import { NOTICE_ID, useEvaluationWorkspace, useIsCurrent } from "./workspace";

/** Runs one write at a time and reports its failure beside the control that started it. */
export function useOperation() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  async function perform(work: () => Promise<void>) {
    if (running.current) return;
    running.current = true; setBusy(true); setError("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not complete this operation."); }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, error, setError, perform };
}

/** Caches a new revision, then hands it to the page only if that page and its data are still there. */
export function useSavedRevision(open: (revision: DatasetRevision) => string) {
  const queryClient = useQueryClient(), isCurrent = useIsCurrent(), workspace = useEvaluationWorkspace();
  return (next: DatasetRevision, message = `Saved ${next.datasetName}, revision ${next.version}.`) => {
    if (!workspace.isCurrent()) return;
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
    if (!isCurrent()) return;
    queryClient.setQueryData(["evaluations", "revision", next.datasetId, next.version], next);
    workspace.notify(message, open(next));
  };
}

export function useOpenDataset() {
  const navigate = useNavigate();
  return (revision: DatasetRevision) => {
    const path = datasetPath(revision.datasetId, revision.version);
    void navigate(path);
    return path;
  };
}

export function useNewDataset({ defaultName = "", seed = "", before = action => action(), onCreated }: {
  defaultName?: string;
  /** Identifies what `defaultName` came from. Each source offers its name once, so a cleared field stays cleared. */
  seed?: string;
  before?: (action: () => void) => void;
  onCreated: (revision: DatasetRevision) => string;
}) {
  const [name, setName] = useState("");
  const field = useRef<HTMLInputElement>(null), touched = useRef(false), seeded = useRef("");
  const offerName = useCallback(() => {
    // The name can load after someone clicks into the field, and typing would then add to it. Offer it when they leave.
    if (!defaultName || touched.current || seeded.current === seed || field.current && document.activeElement === field.current) return;
    seeded.current = seed;
    setName(defaultName);
  }, [defaultName, seed]);
  useEffect(offerName, [offerName]);
  const [open, setOpen] = useState(false);
  const focus = useReturnFocus(), keepNewFocus = useRef(false);
  const { busy, error, setError, perform } = useOperation();
  const saved = useSavedRevision(onCreated);
  const dialogReason = useId();
  const blocker = !name.trim() ? "Name the dataset to create it." : null;
  function create() {
    before(() => void perform(async () => {
      const created = await evaluationsApi.createDataset(name.trim());
      keepNewFocus.current = open;
      saved(created);
      setName(""); setOpen(false);
    }));
  }
  const nameField = <Field label="Dataset name"><Input ref={field} value={name} onBlur={offerName} onChange={event => { touched.current = true; setName(event.target.value); }} placeholder="Checkout regression cases" maxLength={128} /></Field>;
  const createButton = (reasonId: string) => <div className="space-y-2">
    <Button disabled={busy || !!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={create}>Create dataset</Button>
    <DisabledReason id={reasonId} reason={!busy && blocker} />
  </div>;
  const dialog = <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
    <DialogContent title="New dataset" description="A dataset holds test cases built from captured runs. Name it now and add cases next." className="max-w-xl"
      onCloseAutoFocus={event => {
        if (!keepNewFocus.current) return focus.onCloseAutoFocus(event);
        keepNewFocus.current = false;
        event.preventDefault();
      }}>
      <div className="evaluation-dialog-body mt-5 space-y-4">
        {nameField}
        {createButton(dialogReason)}
        {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
        <p className="border-t border-rp-line-muted pt-4"><Link to={`${DATASETS_PATH}/import`}>Import a dataset file instead</Link></p>
      </div>
    </DialogContent>
  </Dialog>;
  return { open: () => { setError(""); focus.remember(); setOpen(true); }, dialog, nameField, createButton, error: open ? "" : error };
}

export function NewDatasetButton({ primary, onClick }: { primary?: boolean; onClick: () => void }) {
  return <Button variant={primary ? "default" : "outline"} onClick={onClick}><Plus aria-hidden="true" />New dataset</Button>;
}

export function DatasetPicker({ workspace, disabled, onSelect }: {
  workspace: DatasetWorkspace; disabled?: boolean; onSelect: (id: string, version: number | "latest") => void;
}) {
  const { datasets, dataset, datasetId, draft, latestVersion, selectedVersion, selectionError, versionFor } = workspace;
  return <div className="evaluation-dataset-picker">
    <Field label="Dataset"><Select value={selectionError ? "" : datasetId} disabled={disabled} onChange={event => onSelect(event.target.value, versionFor(event.target.value))}>
      {selectionError && <option value="">Choose a dataset</option>}
      {datasets.data?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </Select></Field>
    <Field label="Revision"><Select value={selectionError ? "" : selectedVersion ?? draft?.version ?? latestVersion} disabled={disabled || !dataset}
      onChange={event => onSelect(datasetId, Number(event.target.value))}>
      {selectionError && <option value="">Choose a revision</option>}
      {Array.from({ length: latestVersion }, (_, index) => index + 1).map(item => <option value={item} key={item}>Revision {item}{item === latestVersion ? " (latest)" : ""}</option>)}
    </Select></Field>
  </div>;
}

export function DatasetAlert({ workspace, error, onRefresh }: { workspace: DatasetWorkspace; error?: string; onRefresh: () => void }) {
  return <EvaluationAlert message={error || workspace.error} onRefresh={onRefresh}>
    {workspace.missing && <Button asChild variant="outline" size="sm"><Link to={DATASETS_PATH}>See all datasets</Link></Button>}
  </EvaluationAlert>;
}

/** What is selected, and why unsaved edits may be behind it. */
export function RevisionState({ workspace: { visibleRevision: revision, historical, draft, latestVersion, datasetId, selectionError, revision: read } }: { workspace: DatasetWorkspace }) {
  return <>
    {revision && <div className="evaluation-revision-context" role="group" aria-label="Selected dataset revision"><strong>{revision.datasetName}</strong><span>Revision {revision.version}{historical ? " · Historical" : " · Latest"}</span><span className="evaluation-meta">{plural(revision.cases.length, "saved case")}</span></div>}
    {read.isLoading && datasetId && !selectionError && <p role="status" className="evaluation-meta">Loading dataset revision…</p>}
    {draft && historical && <p role="status" className="evaluation-notice">Revision {latestVersion} was saved elsewhere. Your unsaved edits started from revision {draft.version} and can’t be saved over it. Copy what you need, then choose revision {latestVersion}.</p>}
  </>;
}

export function useNewExperiment({ visibleRevision, revision, historical }: DatasetWorkspace) {
  const queryClient = useQueryClient(), navigate = useNavigate(), isCurrent = useIsCurrent();
  const { notify } = useEvaluationWorkspace();
  const [open, setOpen] = useState(false);
  const [proposed, setProposed] = useState<ExperimentCandidates>();
  const focus = useReturnFocus(), reasonId = useId();
  const blocker = revision.isLoading ? "Loading the selected revision…"
    : !visibleRevision ? "Choose a dataset first."
      : historical ? "Select the latest revision to start an experiment."
        : !visibleRevision.cases.length ? "Add a case and save a new revision first." : null;
  // Captures from a registered execution are only a proposal. The dialog verifies them again before grading.
  const launch = (candidates?: ExperimentCandidates) => { focus.remember(); setProposed(candidates); setOpen(true); };
  function started(next: Experiment) {
    if (!isCurrent()) return;
    queryClient.setQueryData(["evaluations", "experiment", next.id], next);
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "experiments"] });
    const path = experimentPath(next.id);
    notify(`Experiment ${next.name} started. Results fill in as each check finishes.`, path);
    setOpen(false);
    void navigate(path);
  }
  const button = <Button disabled={!!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={() => launch()}><FlaskConical aria-hidden="true" />New experiment</Button>;
  const hint = (action: ReactNode) => blocker && <div className="evaluation-next-step"><DisabledReason id={reasonId} reason={blocker} />{action}</div>;
  const dialog = <Dialog open={open} onOpenChange={setOpen}>
    <DialogContent title="New experiment" description={visibleRevision ? `${visibleRevision.datasetName} · revision ${visibleRevision.version} · ${plural(visibleRevision.cases.length, "case")}` : undefined} className="max-w-2xl" onCloseAutoFocus={focus.onCloseAutoFocus}>
      <div className="evaluation-dialog-body mt-5">{visibleRevision && <StartExperiment key={`${visibleRevision.datasetId}:${visibleRevision.version}`} revision={visibleRevision} candidates={proposed} onStarted={started} />}</div>
    </DialogContent>
  </Dialog>;
  return { button, hint, dialog, launch: blocker ? undefined : launch };
}

type FocusTarget = "dataset" | "case";
/** Scrolls inside one page only. Moving between pages is routing, and EvaluationsLayout puts focus on the new title. */
export function focusInPage(target: FocusTarget) {
  const section = document.getElementById(target === "case" ? "new-case" : "evaluation-dataset");
  const field = target === "case" ? section?.querySelector("select") : section;
  if (!section || !field) return;
  if (target === "dataset") section.tabIndex = -1;
  field.focus({ preventScroll: true });
  // A save reports under the page title, so show the title and that message above the panel.
  const saved = target === "dataset" && document.getElementById(NOTICE_ID);
  (saved && section.closest(".evaluation-page") || section).scrollIntoView({ block: "start" });
}

/** A save replaces the control that started it, so focus that is still on the page is where someone moved while they waited. */
function movedDuringSave(): boolean {
  const active = document.activeElement;
  // A dialog that is closing still holds focus. In an open one, someone may already be typing.
  return !!active && active !== document.body && !active.closest(':is([role="dialog"],[role="alertdialog"]):not([data-state="open"])');
}

/** Moves focus once per navigation, as soon as the part that a link asked for has loaded. */
export function useRequestedFocus(fallback: FocusTarget | undefined, ready: boolean) {
  const { key, state } = useLocation();
  const handled = useRef(""), returned = useReturnedToPlace();
  const target: FocusTarget | undefined = state?.keepControlFocus ? undefined : state?.focus ?? fallback;
  useEffect(() => {
    if (!target || !ready || handled.current === key || returned()) return;
    const frame = requestAnimationFrame(() => {
      handled.current = key;
      if (!state?.focus || !movedDuringSave()) focusInPage(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, ready, key, returned, state]);
}
