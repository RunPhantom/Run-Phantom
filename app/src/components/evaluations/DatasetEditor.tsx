import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { replaceEqualDeep, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowUpRight, ListChecks } from "lucide-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { DisabledReason, Field, Select } from "./field";
import { buildRule, emptyRule, ruleDraft, ruleLabel, RuleEditor, textareaClass, type RuleDraft } from "./RuleEditor";
import { ResponseSpanSelect, SnapshotPreview } from "./SnapshotPreview";
import { evaluationsApi, type DatasetRevision, type DatasetCaseDraft, type Snapshot } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { useRuns } from "../../hooks/use-runs";
import { runOptionLabel } from "./EvaluationOverview";
import { copyCaseExtras } from "../../../../src/evaluations/case-extras";
import { toolRegression } from "./tool-regression";
import { useDatasetDraftGuard, type BeforeDatasetChange } from "./use-dataset-draft-guard";

export function DatasetEditor({ revision, latestVersion, initialRunId, initialCaseId, onSaved, onDraft, guardRef }: {
  guardRef: Ref<BeforeDatasetChange>; revision: DatasetRevision; latestVersion: number; initialRunId: string;
  /** Edits only this saved case: no list, no new cases, and one button that applies and saves its changes. */
  initialCaseId?: string;
  onSaved: (revision: DatasetRevision) => void;
  /** Receives the revision that unsaved edits started from, then null once they are saved, discarded or unmounted. */
  onDraft: (revision: DatasetRevision | null) => void;
}) {
  const runs = useRuns();
  const [params, setParams] = useSearchParams();
  const saveButton = useRef<HTMLButtonElement>(null);
  const caseInput = useRef<HTMLInputElement>(null);
  const [savedCases] = useState<DatasetCaseDraft[]>(() => revision.cases.map(item => ({ id: item.id, name: item.name, ...(item.input === null ? {} : { input: item.input }), ...(item.sourceRunId ? { sourceRunId: item.sourceRunId } : {}), ...(item.sourceSpanId ? { sourceSpanId: item.sourceSpanId } : {}), tags: item.tags, rules: item.rules, ...copyCaseExtras(item) })));
  const [cases, setCases] = useState(savedCases);
  const [opened] = useState(() => initialCaseId ? savedCases.findIndex(item => item.id === initialCaseId) : -1);
  const openedCase = savedCases[opened];
  const single = !!openedCase;
  const [sourceRunId, setSourceRunId] = useState(openedCase ? openedCase.sourceRunId ?? "" : initialRunId);
  const [sourceSpanId, setSourceSpanId] = useState(openedCase?.sourceSpanId ?? "");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [editedName, setCaseName] = useState<string | null>(openedCase?.name ?? null);
  const [tags, setTags] = useState(openedCase?.tags?.join(", ") ?? "");
  const [overrideInput, setOverrideInput] = useState(openedCase?.input !== undefined);
  const [input, setInput] = useState(openedCase?.input ?? "");
  const [expectedAnswer, setExpectedAnswer] = useState(openedCase?.expectedAnswer ?? "");
  const [editedRules, setRules] = useState<RuleDraft[] | null>(null);
  const [editing, setEditing] = useState<number | null>(openedCase ? opened : null);
  const staged = cases !== savedCases;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [saveError, setSaveError] = useState("");
  const [refused, setRefused] = useState(false);
  const queryClient = useQueryClient();
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error || saveError) alert.current?.scrollIntoView({ block: "nearest" }); }, [error, saveError]);
  const [notice, setNotice] = useState("");
  const historical = revision.version < latestVersion;
  const linkedTool = !historical && editing === null && params.has("toolSpanId") && sourceRunId === initialRunId;
  const draft = linkedTool && snapshot?.runId === sourceRunId ? toolRegression(params, snapshot) : null;
  // Late reads may provide defaults, but never replace a field the user has changed.
  const caseName = editedName ?? draft?.caseName ?? "";
  const original = editing === null ? undefined : cases[editing];
  const originalRules = (original ?? draft)?.rules.map(ruleDraft) ?? [emptyRule()];
  const rules = editedRules ?? originalRules;
  const changed = caseName !== (original?.name ?? draft?.caseName ?? "") || tags !== (original?.tags?.join(", ") ?? "")
    || overrideInput !== (original?.input !== undefined) || input !== (original?.input ?? "") || expectedAnswer !== (original?.expectedAnswer ?? "")
    || (!!original && (sourceRunId !== (original.sourceRunId ?? "") || sourceSpanId !== (original.sourceSpanId ?? "")))
    || (editedRules !== null && replaceEqualDeep(originalRules, editedRules) !== originalRules);
  const unsaved = changed || staged || busy;
  const guard = useDatasetDraftGuard(revision, unsaved, busy, () => caseInput.current);
  useLayoutEffect(() => {
    if (!unsaved) return;
    onDraft(revision);
    return () => onDraft(null);
  }, [unsaved, revision, onDraft]);
  function resetForm() {
    if (openedCase) return loadCase(openedCase, opened);
    if (editing !== null) {
      // Editing a saved case borrows the source picker. Return it to the linked run that the page still offers.
      if (sourceRunId !== initialRunId || sourceSpanId) setSnapshot(null);
      setSourceRunId(initialRunId); setSourceSpanId("");
    }
    setEditing(null); setCaseName(null); setTags(""); setRules(null); setOverrideInput(false); setInput(""); setExpectedAnswer("");
    setError(""); setSaveError(""); setNotice("");
  }
  useImperativeHandle(guardRef, (): BeforeDatasetChange => action => {
    if (!unsaved) return action();
    guard.confirm(() => {
      setCases(savedCases);
      resetForm();
      action();
    });
  });
  function loadCase(item: DatasetCaseDraft, index: number) {
    setEditing(index); setCaseName(item.name); setTags(item.tags?.join(", ") ?? ""); setRules(item.rules.map(ruleDraft));
    if (sourceRunId !== (item.sourceRunId ?? "") || sourceSpanId !== (item.sourceSpanId ?? "")) setSnapshot(null);
    setSourceRunId(item.sourceRunId ?? ""); setSourceSpanId(item.sourceSpanId ?? "");
    setOverrideInput(item.input !== undefined); setInput(item.input ?? ""); setExpectedAnswer(item.expectedAnswer ?? ""); setError(""); setSaveError(""); setNotice("");
  }
  function editCase(item: DatasetCaseDraft, index: number) {
    const edit = () => loadCase(item, index);
    if (changed) guard.confirm(edit, true);
    else edit();
  }
  function removeCase(index: number) {
    const remove = () => {
      setCases(replaceEqualDeep(savedCases, cases.filter((_, at) => at !== index)));
      if (editing === index) resetForm();
      else if (editing !== null && editing > index) setEditing(editing - 1);
    };
    if (changed && editing === index) guard.confirm(remove, true);
    else remove();
  }
  const addReason = useId(), ruleReason = useId(), saveReason = useId();
  const [sourceState, setSourceState] = useState<"idle" | "loading" | "error">("idle");
  const [refresh, setRefresh] = useState(0);
  // "Add case" needs the source snapshot; load it as soon as a source is chosen
  // so a run linked from "Evaluate run" is ready without an extra click.
  useEffect(() => {
    if (!sourceRunId || historical) return;
    const controller = new AbortController();
    setSourceState("loading");
    evaluationsApi.snapshot(sourceRunId, sourceSpanId || undefined, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      if (next.runId !== sourceRunId || (sourceSpanId && next.output.spanId !== sourceSpanId)) { setSourceState("error"); return; }
      setSnapshot(next);
      setSourceState("idle");
    }, () => { if (!controller.signal.aborted) setSourceState("error"); });
    return () => controller.abort();
  }, [sourceRunId, sourceSpanId, historical, refresh]);
  async function perform(operation: () => Promise<void>) { if (busy) return; setBusy(true); setError(""); setSaveError(""); try { await operation(); } catch (cause) {
    setSaveError(cause instanceof Error ? cause.message : "Could not update the dataset.");
    const conflict = cause instanceof ApiError && cause.status === 409;
    setRefused(conflict);
    // The list then shows which newer revision these edits are behind.
    if (conflict) void queryClient.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
  } finally { setBusy(false); } }
  function casesWithForm(): DatasetCaseDraft[] {
    if (!caseName.trim()) throw new Error("Case name is required.");
    if (!sourceRunId && !overrideInput) throw new Error("Choose a source run or explicitly provide reference input.");
    const next: DatasetCaseDraft = { ...(editing !== null && cases[editing].id ? { id: cases[editing].id } : {}), name: caseName.trim(), ...(sourceRunId ? { sourceRunId } : {}), ...(sourceSpanId ? { sourceSpanId } : {}), ...(overrideInput ? { input } : {}), tags: tags.split(",").map(value => value.trim()).filter(Boolean), rules: rules.map(buildRule), ...(editing === null ? {} : copyCaseExtras(cases[editing])), ...(expectedAnswer || original?.expectedAnswer ? { expectedAnswer } : {}) };
    return replaceEqualDeep(savedCases, editing === null ? [...cases, next] : cases.map((item, index) => index === editing ? next : item));
  }
  async function saveCases(next: DatasetCaseDraft[]) {
    const revised = await evaluationsApi.saveRevision(revision.datasetId, revision.version, next);
    guard.saved(revision.datasetId, () => onSaved(revised));
  }
  async function saveCase() {
    const next = casesWithForm();
    if (next !== savedCases) return saveCases(next);
    resetForm();
    setNotice("This case already matches the saved revision.");
  }
  function addCase() {
    setError(""); setSaveError("");
    try {
      const updated = casesWithForm();
      setCases(updated);
      resetForm();
      if (updated !== savedCases) setNotice(editing === null ? "Case added. Save a new revision to use it in an experiment." : "Case updated. Save a new revision to use it in an experiment.");
      if (editing === null && params.has("toolSpanId")) {
        setParams(previous => {
          const next = new URLSearchParams(previous);
          next.delete("runId");
          next.delete("toolSpanId");
          return next;
        }, { replace: true, preventScrollReset: true, state: { keepControlFocus: true } });
        requestAnimationFrame(() => saveButton.current?.focus());
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not add case."); }
  }
  const addBlocker = editing !== null ? null
    : cases.length >= 50 ? "A dataset holds up to 50 cases. Remove one to add another."
      : sourceRunId && !snapshot ? sourceState === "loading" ? "Loading the source run…" : "Use Preview source to load the run first."
        : null;
  const saveBlocker = single ? !changed && "Change the case to save a new revision."
    : changed ? (editing === null ? "Add the case or discard its edits before saving." : "Update the case draft or discard its edits before saving.")
    : !staged ? "Add, edit or remove a case first." : null;
  const problem = (text: string) => text && <div ref={alert} className="scroll-my-6 space-y-1 text-13">
    <p role="alert" className="text-rp-danger">{text}</p>
    {text === saveError && refused && <p role="status" className="text-rp-ink-soft">Your edits are still here but not saved. Copy what you need first, because reloading or refreshing discards them.</p>}
  </div>;
  return <section aria-label="Dataset cases" className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">{single ? "Edit case" : `Cases · revision ${revision.version}`}</h2><span className="text-xs text-[color:var(--rp-ink-muted)]">{[!single && `${cases.length} of 50 cases`, unsaved && "Unsaved changes"].filter(Boolean).join(" · ")}</span></div>
    {historical && <p className="text-xs text-[color:var(--rp-warning)]">This is an immutable historical revision. Select the latest revision to make changes.</p>}
    {!single && problem(saveError)}
    {!cases.length && <p className="text-13 text-rp-ink-muted">No cases yet. Pick a captured run below, describe what a good result looks like, then save a new revision.</p>}
    {!single && <ol className="space-y-3">{cases.map((item, index) => <li key={item.id ?? index} className="space-y-2 border-b border-[color:var(--rp-border)] pb-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{item.name}</h3><div className="flex gap-1"><Button variant="ghost" size="sm" disabled={historical || busy} aria-label={`Edit case ${item.name}`} onClick={() => editCase(item, index)}>Edit</Button><Button variant="ghost" size="sm" disabled={historical || busy} aria-label={`Remove case ${item.name}`} onClick={() => removeCase(index)}>Remove</Button></div></div><ul className="space-y-1 text-xs text-[color:var(--rp-ink-soft)]">{item.rules.map((rule, at) => <li className="break-words" key={at}>{ruleLabel(rule)}</li>)}</ul></li>)}</ol>}
    <fieldset id="new-case" disabled={busy || historical} className="min-w-0 scroll-mt-6 space-y-4">
      {!single && <h3 className="text-sm font-medium">{editing === null ? "Add a case" : "Edit case"}</h3>}
      {draft && <section aria-label="Tool regression draft" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md border border-rp-wash-border bg-rp-wash px-4 py-3 text-13">
        <div className="min-w-0 flex-auto">
          <div className="flex items-center gap-2">
            <ListChecks aria-hidden="true" className="size-4 shrink-0 text-rp-blue" />
            <h3 className="min-w-0 break-words">{draft.failed ? "Failed tool" : "Captured tool"} · <code>{draft.toolName}</code></h3>
          </div>
          <p className="mt-1 text-rp-ink-soft">Check that the run calls this tool and records no errors.</p>
        </div>
        <Link className="inline-flex min-h-11 items-center gap-1 font-medium text-rp-blue hover:underline" to={draft.href} target="_blank" rel="noreferrer" title="Open tool span in a new tab">Open tool span<ArrowUpRight aria-hidden="true" className="size-4" /></Link>
      </section>}
      {linkedTool && (!sourceRunId || snapshot) && !draft && <p role="alert" className="evaluation-alert">
        Run Phantom could not verify this tool in the captured run. Choose a different source or write your own checks.
      </p>}
      <div className="evaluation-editor-grid">
        <Field label="Source run"><Select value={sourceRunId} onChange={event => { setSourceRunId(event.target.value); setSourceSpanId(""); setSnapshot(null); }}><option value="">No run: type the input yourself</option>{sourceRunId && !runs.data?.some(run => run.id === sourceRunId) && <option value={sourceRunId}>Run from the link</option>}{runs.data?.map(run => <option key={run.id} value={run.id}>{runOptionLabel(run)}</option>)}</Select></Field>
        {sourceRunId && <ResponseSpanSelect runId={sourceRunId} value={sourceSpanId} onChange={value => { setSourceSpanId(value); setSnapshot(null); }} />}
      </div>
      {runs.isError && <p className="text-xs text-[color:var(--rp-danger)]">Captured run choices could not load.</p>}
      {sourceRunId && !draft && <Button variant="outline" onClick={() => { setSnapshot(null); setRefresh(value => value + 1); }}>Preview source</Button>}
      {sourceRunId && !snapshot && sourceState === "loading" && <p role="status" className="text-xs text-[color:var(--rp-ink-soft)]">Loading the source run…</p>}
      {sourceRunId && !snapshot && sourceState === "error" && <p role="alert" className="text-xs text-[color:var(--rp-danger)]">The source run could not be loaded. Use Preview source to try again.</p>}
      {snapshot && (linkedTool || single ? <details className="rounded-md border border-rp-line px-3 open:pb-3">
        <summary>Review the captured input and response</summary>
        <SnapshotPreview snapshot={snapshot} />
      </details> : <SnapshotPreview snapshot={snapshot} />)}
      <div className="evaluation-editor-grid">
        <Field label="Case name"><Input ref={caseInput} value={caseName} onChange={event => setCaseName(event.target.value)} maxLength={128} placeholder="Checkout result" /></Field>
        <Field label="Tags (optional)" hint="Up to eight comma-separated tags."><Input value={tags} onChange={event => setTags(event.target.value)} /></Field>
      </div>
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={overrideInput} onChange={event => setOverrideInput(event.target.checked)} />Use my own input instead of the run’s input</label>
      {overrideInput && <Field label="Reference input" hint="An experiment grades a run only when its input matches this text exactly. Line endings are ignored."><textarea className={textareaClass} maxLength={16384} value={input} onChange={event => setInput(event.target.value)} /></Field>}
      {(expectedAnswer || original?.expectedAnswer || rules.some(rule => rule.kind === "rubric" && rule.evidence?.expectedAnswer)) && <Field label="Expected answer" hint="What a right result looks like. A judge check that uses it compares the run with it."><textarea className={textareaClass} maxLength={4096} value={expectedAnswer} onChange={event => setExpectedAnswer(event.target.value)} /></Field>}
      <div className="evaluation-editor-grid">
        {rules.map((draft, index) => <RuleEditor key={index} index={index} draft={draft} source={snapshot} expectedAnswer={expectedAnswer} onChange={value => setRules(rules.map((item, at) => at === index ? value : item))} onRemove={rules.length > 1 ? () => setRules(rules.filter((_, at) => at !== index)) : undefined} />)}
      </div>
      <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={rules.length >= 8} aria-describedby={rules.length >= 8 ? ruleReason : undefined} onClick={() => setRules([...rules, emptyRule()])}>Add rule</Button>{!single && <Button disabled={!!addBlocker} aria-describedby={addBlocker ? addReason : undefined} onClick={addCase}>{editing === null ? "Add case" : "Update case draft"}</Button>}{(changed || editing !== null && !single) && <Button variant="ghost" onClick={() => changed ? guard.confirm(resetForm, true) : resetForm()}>{changed ? "Discard case edits" : "Cancel edit"}</Button>}</div>
      <DisabledReason id={ruleReason} reason={rules.length >= 8 && "A case holds up to 8 rules."} /><DisabledReason id={addReason} reason={addBlocker} />
    </fieldset>
    {problem(error || (single ? saveError : ""))}
    {notice && <p role="status" className="text-13 text-rp-ink-soft">{notice}</p>}
    <div className="space-y-2"><Button ref={saveButton} disabled={busy || historical || !!saveBlocker} aria-describedby={!busy && !historical && saveBlocker ? saveReason : undefined} onClick={() => void perform(() => single ? saveCase() : saveCases(cases))}>Save new revision</Button><DisabledReason id={saveReason} reason={!busy && !historical && saveBlocker} /></div>
    {guard.dialog}
    {busy && <p role="status" className="text-13">Updating dataset…</p>}
  </section>;
}
