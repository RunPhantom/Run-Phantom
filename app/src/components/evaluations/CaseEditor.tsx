import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { callsFromSnapshot, changingPaths } from "../../../../src/evaluations/calls-from-snapshot";
import { EVALUATION_LIMITS as L, normalizeEvaluationInput, type Dataset, type DatasetCase, type DatasetCaseDraft, type DatasetRevision, type Rule, type Snapshot } from "../../../../src/evaluations/protocol";
import { runReviewApi } from "../../api/run-review";
import { suggestChecks } from "../../../../src/evaluations/suggest-checks";
import { evaluationsApi } from "../../api/evaluations";
import { checksApi } from "../../api/evaluations-a";
import { ApiError } from "../../api/request";
import { useReturnFocus } from "../../hooks/use-return-focus";
import { useRuns } from "../../hooks/use-runs";
import { useRegisterShortcuts } from "../../shell/commands";
import { lookupRunFacts } from "../../api/runs";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";
import { SegmentedControl } from "../ui/tabs";
import { agentOf, CaseConflict, createDatasetOnce, datasetToOffer, rememberDataset, saveExistingCase, saveNewCase, type Unanswered } from "./case-save";
import { CheckPicker } from "./CheckPicker";
import { CheckSentence } from "./CheckSentence";
import { splitTags } from "./dataset-cases";
import { caseNameFor, checkSentence, readCheck } from "./check-text";
import { runOptionLabel } from "./EvaluationOverview";
import { Field } from "./field";
import { UnfinishedText } from "./rule-forms/form";
import { RunEvidence } from "./RunEvidence";
import { runFacts } from "./run-facts";
import { ResponseSpanSelect } from "./SnapshotPreview";
import { useUnsavedWork } from "./unsaved-work";
import { useCheckPreview } from "./use-check-preview";

export type CaseSource =
  | { kind: "new"; runId: string; toolSpanId: string; datasetId: string }
  | { kind: "saved"; datasetId: string; item: DatasetCase; readOnly: boolean };
/** `saved` is the check as it was opened. */
interface Check { id: string; rule: Rule; saved?: Rule }
const NEW_DATASET = "new";
const ONE_STEP_GUIDE = "https://github.com/RunPhantom/Run-Phantom/blob/main/docs/run-your-own-command.md#agents-that-are-built-with-a-framework";
/** Changing any of these in the address opens another case. "case" is what a sheet closes. */
const BELONGS_TO = ["runId", "toolSpanId", "version", "case"] as const;

export function CaseEditor({ source, datasets, onSaved, onCancel, onChanged }: {
  source: CaseSource; datasets: readonly Dataset[]; onSaved: (revision: DatasetRevision, caseId: string, created: boolean) => void; onCancel: () => void; onChanged?: (changed: boolean) => void;
}) {
  const saved = source.kind === "saved" ? source.item : null, linked = source.kind === "new" ? source : null, readOnly = source.kind === "saved" && source.readOnly;
  const [name, setName] = useState<string | null>(saved?.name ?? null);
  const [runId, setRunId] = useState(saved ? saved.sourceRunId ?? "" : linked!.runId), [spanId, setSpanId] = useState(saved?.sourceSpanId ?? "");
  const [ownInput, setOwnInput] = useState(saved ? saved.input !== null : !linked!.runId), [input, setInput] = useState(saved?.input ?? "");
  const [tags, setTags] = useState<string | null>(null), [answer, setAnswer] = useState(saved?.expectedAnswer ?? "");
  const [edited, setChecks] = useState<Check[] | null>(saved ? saved.rules.map((rule, index) => ({ id: `saved-${index}`, rule, saved: rule })) : null);
  const [editing, setEditing] = useState<string | null>(null), [goodChoice, setGoodChoice] = useState<string | null>(null);
  const [datasetChoice, setDatasetChoice] = useState<string | null>(null), [newName, setNewName] = useState<string | null>(null), [naming, setNaming] = useState(false);
  const [pane, setPane] = useState<"checks" | "run">("checks"), [picking, setPicking] = useState(false), [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<{ text: string; conflict?: CaseConflict } | null>(null), [announcement, setAnnouncement] = useState("");
  const nextId = useRef(0), unanswered = useRef<Unanswered>(new Map()), unansweredDataset = useRef<ReadonlySet<string> | null>(null), root = useRef<HTMLDivElement>(null), nameField = useRef<HTMLInputElement>(null), inputField = useRef<HTMLTextAreaElement>(null), pickerFocus = useReturnFocus(), picked = useRef(false), reasonId = useId();
  const cache = useQueryClient(), runs = useRuns();

  const evidence = useQuery({ queryKey: ["evaluations", "case-source", runId, spanId], enabled: !!runId, retry: false, staleTime: 0, gcTime: 0,
    queryFn: ({ signal }) => evaluationsApi.snapshot(runId, spanId || undefined, signal) });
  const snapshot = evidence.data ?? null, runGone = evidence.error instanceof ApiError && evidence.error.status === 404;
  const goodRuns = useQuery({ queryKey: ["evaluations", "good-runs", runId], enabled: !!runId && !!snapshot, retry: false, gcTime: 0, queryFn: ({ signal }) => checksApi.goodRuns(runId, signal) });
  const good = goodRuns.data ?? [], goodId = goodChoice ?? good[0]?.runId ?? "", secondId = good.find(item => item.runId !== goodId)?.runId ?? "";
  const goodQuery = (id: string) => ({ queryKey: ["evaluations", "case-source", id, ""], enabled: !!id && id !== runId, retry: false, gcTime: 0, queryFn: ({ signal }: { signal: AbortSignal }) => evaluationsApi.snapshot(id, undefined, signal) });
  const goodSnapshot = useQuery(goodQuery(goodId)), secondGood = useQuery(goodQuery(secondId));
  const compared = goodSnapshot.data ?? null;
  // Without an input no run can ever be compared with the case, so it would block every release.
  const inputLost = !saved && !!runId && snapshot?.input === null, writesInput = ownInput || inputLost;

  const linkedStep = linked?.toolSpanId && runId === linked.runId ? snapshot?.tools.filter(tool => tool.spanId === linked.toolSpanId) ?? null : null;
  const linkedTool = linkedStep?.length === 1 && linkedStep[0].name !== "Unavailable" ? linkedStep[0].name : null;
  // Where the trace alone suggests nothing, what a review found is the first check.
  const reviewed = useQuery({ queryKey: ["run-review", "case-checks", runId], enabled: !saved && !!runId && !linked!.toolSpanId, retry: false, gcTime: 0, queryFn: ({ signal }) => runReviewApi.review(runId, signal) });
  const suggestions = useMemo(() => {
    if (!snapshot) return [];
    const own = suggestChecks(snapshot, compared, linkedTool);
    if (own.some(item => item.selected)) return own;
    const found = (reviewed.data?.findings ?? []).flatMap(item => item.level === "problem" && item.check && !item.check.usesJudge ? item.check.rules.map(rule => ({ rule, selected: true, why: `${item.title}.` })) : []);
    const isIn = (list: typeof own, rule: Rule) => list.some(other => JSON.stringify(other.rule) === JSON.stringify(rule));
    return [...found.filter((item, index) => !isIn(found.slice(0, index), item.rule)), ...own.filter(item => !isIn(found, item.rule))];
  }, [snapshot, compared, linkedTool, reviewed.data]);
  const settled = !runId || evidence.isError || !!snapshot && !goodRuns.isLoading && !goodSnapshot.isLoading && !reviewed.isLoading;
  const automatic = useMemo(() => settled ? suggestions.filter(item => item.selected).slice(0, L.MAX_RULES).map((item, index): Check => ({ id: `auto-${index}-${item.rule.kind}`, rule: item.rule })) : [], [settled, suggestions]);
  const checks = edited ?? automatic, reads = checks.map(check => readCheck(check.rule, check.saved)), ready = reads.flatMap(read => read.ok ? [read.rule] : []);
  const facts = useMemo(() => ({ ...runFacts(snapshot, compared), expectedAnswer: answer }), [snapshot, compared, answer]);
  const preview = useCheckPreview(runId, spanId, snapshot?.snapshotTag ?? "", ready);

  const listed = runs.data?.find(item => item.id === runId);
  const older = useQuery({ queryKey: ["runs", "case-agent", runId], enabled: !saved && !!runId && !!runs.data && !listed, retry: false, queryFn: async ({ signal }) => (await lookupRunFacts([runId], signal)).get(runId) ?? null });
  const run = listed ?? older.data, agent = run ? agentOf(run) : snapshot?.runName ?? "", knownAgents = useMemo(() => [...new Set(runs.data?.map(agentOf))], [runs.data]);
  const linkedDataset = source.datasetId;
  // Until the agent is known, the dataset that is filled in may be the wrong one.
  const lookingUp = !saved && !!runId && (runs.isLoading || older.isLoading), findingAgent = lookingUp && (datasetChoice === null || datasetChoice === NEW_DATASET && newName === null);
  const datasetId = datasetChoice ?? (datasets.some(item => item.id === linkedDataset) ? linkedDataset : datasetToOffer(agent, datasets, knownAgents)) ?? NEW_DATASET, dataset = datasets.find(item => item.id === datasetId);
  // A suggestion that arrives while someone is in the field would mix with what they type, so it waits until they leave.
  const datasetName = newName ?? (naming ? "" : agent ? `${agent} cases`.slice(0, L.MAX_NAME) : "");
  const failedTools = [...new Set(snapshot?.tools.filter(tool => tool.error && tool.name !== "Unavailable").map(tool => tool.name))];
  // Named after its first check until someone writes a name, so a check that was removed leaves no name behind.
  const suggestedName = !saved && ready.length ? caseNameFor(ready[0], failedTools).slice(0, L.MAX_NAME) : "", caseName = name ?? suggestedName;

  const savedTags = saved?.tags ?? [], tagList = tags === null ? savedTags : splitTags(tags, savedTags);
  const draft = (rules: Rule[]): DatasetCaseDraft => ({ name: caseName.trim(), ...(runId ? { sourceRunId: runId } : {}), ...(runId && spanId ? { sourceSpanId: spanId } : {}), ...(writesInput ? { input } : {}), tags: tagList, rules, ...(saved || answer ? { expectedAnswer: answer } : {}) });
  const [unfinished, setUnfinished] = useState<ReadonlySet<string>>(new Set());
  const reportUnfinished = useCallback((id: string, on: boolean) => setUnfinished(previous => { const next = new Set(previous); if (on) next.add(id); else next.delete(id); return next; }), []);
  const changed = unfinished.size > 0 || (saved ? JSON.stringify([caseName, runId, spanId, ownInput, ownInput ? input : "", tagList, answer, checks.map(check => check.rule)])
      !== JSON.stringify([saved.name, saved.sourceRunId ?? "", saved.sourceSpanId ?? "", saved.input !== null, saved.input ?? "", saved.tags, saved.expectedAnswer ?? "", saved.rules])
    : name !== null || edited !== null || !!tagList.length || !!answer || !!input || newName !== null || datasetChoice !== null || runId !== linked!.runId);
  useUnsavedWork(changed || busy, busy ? "case, which is still being saved," : saved ? "unsaved changes to this case" : "unsaved case", BELONGS_TO);
  useLayoutEffect(() => { onChanged?.(changed || busy); }, [onChanged, changed, busy]);

  function change(update: (list: Check[]) => Check[]) {
    // The first edit takes over the suggestions, so a late answer can no longer replace them.
    setChecks(list => update(list ?? automatic));
    setProblem(null);
  }
  const full = checks.length >= L.MAX_RULES;
  function add(rule: Rule, open: boolean) {
    const read = readCheck(rule);
    if (read.ok && reads.some(item => item.ok && JSON.stringify(item.rule) === JSON.stringify(read.rule))) return setAnnouncement(`${checkSentence(read.rule)} is already a check.`);
    if (full) return setAnnouncement(`${L.MAX_RULES} of ${L.MAX_RULES} checks are used. Remove one to add another.`);
    const id = `added-${nextId.current++}`;
    change(list => [...list, { id, rule }]);
    setEditing(open ? id : null);
    setAnnouncement(`Added: ${read.ok ? checkSentence(read.rule) : "a new check"}.`);
  }
  function addPath() {
    const from = compared ?? snapshot;
    if (!from) return;
    const ignore = compared && secondGood.data ? changingPaths(compared, secondGood.data) : [];
    let draft = callsFromSnapshot(from, { order: "same", args: "exact", ignore }), note = "";
    if (!draft.ok) {
      const reason = draft.reason, tries = [["any", "exact"], ["same", "none"], ["any", "none"]] as const;
      for (const [order, args] of tries) { draft = callsFromSnapshot(from, { order, args, ignore }); if (draft.ok) break; }
      note = reason;
    }
    if (!draft.ok) return setProblem({ text: draft.reason });
    add(draft.rule, true);
    if (note) setAnnouncement(`Added a looser tool path. ${note}`);
    else if (ignore.some(paths => paths.length)) setAnnouncement(`Added the tool path. Ignored because they changed between two good runs: ${[...new Set(ignore.flat())].join(", ")}.`);
  }

  async function save(overwrite = false) {
    if (busy || readOnly) return;
    setAsked(true);
    const stop = (text: string, focus?: () => void) => { setProblem({ text }); if (focus) requestAnimationFrame(focus); };
    if (!ownInput && !runId) return stop("Choose a source run or write the input yourself.");
    if (writesInput && (!runId || inputLost) && !input.trim()) return stop(inputLost ? "Write what the agent was asked. This run does not show it, and no run can be compared with a case that has no input." : "Write the input that the agent gets.", () => {
      const field = inputField.current, section = field?.closest("details");
      if (section) section.open = true;
      field?.focus();
    });
    if (runId && !snapshot && !saved) return stop(evidence.isError ? "The source run could not be read. Choose another run or try again." : "The source run is still loading.");
    if (findingAgent) return stop("The agent of this run is still being looked up. Save again in a moment.");
    if (!checks.length) return stop("Add at least one check. A case without checks cannot fail.");
    const loose = root.current?.querySelector<HTMLElement>("[data-unfinished]"), looseCheck = loose?.closest<HTMLElement>("[data-check]")?.dataset.check;
    if (loose && looseCheck) { setPane("checks"); setEditing(looseCheck); return stop(loose.dataset.unfinished!, () => loose.focus()); }
    const wrong = reads.findIndex(read => !read.ok);
    if (wrong >= 0) { setPane("checks"); setEditing(checks[wrong].id); return stop(`Finish check ${wrong + 1} or remove it.`); }
    if (!caseName.trim()) return stop("Name this case.", () => nameField.current?.focus());
    if (tagList.length > L.MAX_TAGS || tagList.some(tag => tag.length > 64)) return stop(`Use at most ${L.MAX_TAGS} tags of up to 64 characters.`);
    if (!saved && datasetId === NEW_DATASET && !datasetName.trim()) return stop("Name the new dataset.");
    setBusy(true); setProblem(null);
    try {
      if (source.kind === "saved") {
        const result = await saveExistingCase(source.datasetId, source.item, draft(ready), overwrite);
        return onSaved(result.revision, result.caseId, false);
      }
      let target = datasetId;
      if (target === NEW_DATASET) {
        target = await createDatasetOnce(datasetName.trim(), unansweredDataset);
        // The dataset exists now. If the case fails, saving again must not create a second one.
        setDatasetChoice(target);
        void cache.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
      }
      const result = await saveNewCase(target, draft(ready), unanswered.current);
      if (agent) rememberDataset(agent, target);
      onSaved(result.revision, result.caseId, true);
    } catch (cause) {
      setProblem({ text: cause instanceof Error ? cause.message : "The case could not be saved. Try again.", ...(cause instanceof CaseConflict ? { conflict: cause } : {}) });
    } finally { setBusy(false); }
  }
  const openPicker = () => { if (full || readOnly) return; picked.current = false; pickerFocus.remember(); setPicking(true); };
  useRegisterShortcuts([
    { id: "case:add-check", keys: "a", scope: "Case editor", description: "Add a check", handler: openPicker },
    { id: "case:save", keys: "mod+s", scope: "Case editor", description: "Save the case", allowInInputs: true, handler: event => { event.preventDefault(); void save(); } },
  ], []);

  const offered = suggestions.filter(item => !reads.some(read => read.ok && JSON.stringify(read.rule) === JSON.stringify(item.rule)));
  const graded = reads.map(read => read.ok ? preview.resultOf(read.rule)?.status ?? null : null);
  // The path of a run that went wrong would ask for the same mistake.
  const wentWrong = suggestions.some(item => item.selected), pathOffered = (!!compared || !wentWrong) && !!(compared ?? snapshot)?.tools.length && !checks.some(check => check.rule.kind === "calls" && check.rule.extra === "forbid");
  const sameInput = !ownInput || !snapshot || snapshot.input === null || normalizeEvaluationInput(snapshot.input) === normalizeEvaluationInput(input);
  const checkCount = `${checks.length} of ${L.MAX_RULES}`;

  return <UnfinishedText.Provider value={reportUnfinished}><div ref={root} role="form" className="case-editor" aria-label={saved ? "Edit case" : "New case"} onInput={() => setProblem(null)}
    onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && root.current?.closest('[role="dialog"]')) { event.preventDefault(); void save(); } }}>
    <fieldset disabled={busy || readOnly} className="case-basics">
      <Field label="Case name"><Input ref={nameField} value={caseName} maxLength={L.MAX_NAME} placeholder="One refund for each order" aria-invalid={asked && !caseName.trim()} onChange={event => { setName(event.target.value); setProblem(null); }}
        /></Field>
      {!saved && <Field label="Dataset"><Select value={datasetId} onChange={event => { setDatasetChoice(event.target.value); setProblem(null); }}>
        {datasets.map(item => <option key={item.id} value={item.id} disabled={item.caseCount >= L.MAX_CASES}>{item.name} · {item.caseCount >= L.MAX_CASES ? "full" : plural(item.caseCount, "case")}</option>)}
        <option value={NEW_DATASET}>New dataset…</option></Select></Field>}
      {!saved && datasetId === NEW_DATASET && <Field label="Dataset name"><Input value={datasetName} maxLength={L.MAX_NAME} placeholder="Support agent" onFocus={() => { setNaming(lookingUp || !agent && evidence.isLoading); }} onBlur={() => { setNaming(false); }} onChange={event => { setNewName(event.target.value); setProblem(null); }} /></Field>}
      <Field label="Source run"><Select value={runId} onChange={event => { setRunId(event.target.value); setSpanId(""); setGoodChoice(null); setProblem(null); if (!ownInput) setInput(""); setOwnInput(!event.target.value || ownInput && !!input.trim()); }}>
        <option value="">No run. I write the input myself</option>
        {runId && !runs.data?.some(item => item.id === runId) && <option value={runId}>{runGone ? "Deleted run" : snapshot?.runName ?? "This run"}</option>}
        {runs.data?.map(item => <option key={item.id} value={item.id}>{runOptionLabel(item)}</option>)}</Select></Field>
    </fieldset>
    {dataset && dataset.caseCount >= L.MAX_CASES && !saved && <p role="status" className="evaluation-notice">{dataset.name} has {L.MAX_CASES} cases, the maximum. Choose another dataset or create a new one.</p>}
    {linked?.toolSpanId && runId === linked.runId && snapshot && !linkedTool && <p role="alert" className="evaluation-alert">Run Phantom could not verify the tool in this link, so it suggests checks for the whole run.</p>}

    {evidence.isError && !(runGone && saved) && <div role="alert" className="evaluation-alert"><span>{runGone ? "This run was deleted or never existed on this machine. Choose another source run." : `The source run could not be read. ${evidence.error.message}`}</span>{!runGone && <Button variant="outline" size="sm" onClick={() => void evidence.refetch()}>Try again</Button>}</div>}

    <div className="case-pane-switch"><SegmentedControl label="Show" value={pane} onChange={setPane} options={[{ value: "checks", label: `Checks (${checks.length})` }, { value: "run", label: "From the run" }]} /></div>
    <div className="case-panes" data-pane={pane}>
      <section aria-label="From the run" className="case-pane case-pane-run">
        <h3>From the run</h3>
        {!runId ? <p className="evaluation-hint">Choose a source run to see its steps here and to test your checks on it.</p>
          : snapshot ? <><RunState snapshot={snapshot} sameInput={sameInput} /><RunEvidence snapshot={snapshot} onAdd={rule => add(rule, false)} disabled={busy || readOnly} /></>
            : evidence.isError ? runGone && saved ? <SavedCopy item={saved} /> : <p className="evaluation-hint">There is nothing to show from this run.</p>
              : <EvidenceSkeleton />}
      </section>
      <section aria-label="Checks" className="case-pane case-pane-checks">
        <div className="case-checks-head"><h3>Checks</h3><span className="evaluation-meta">{checkCount}</span></div>
        {!settled ? <p role="status" className="evaluation-hint">Looking for what went wrong in this run…</p>
          : !checks.length ? <p className="check-empty">Add at least one check. A case without checks cannot fail.</p> : null}
        {!!checks.length && <ol className="check-list">{checks.map((check, index) => <CheckSentence key={check.id} id={check.id} position={index + 1} rule={check.rule} read={reads[index]} snapshot={snapshot} facts={facts} disabled={busy || readOnly}
          result={reads[index].ok ? preview.resultOf(reads[index].rule) : null} waiting={!!snapshot && preview.waiting} editing={editing === check.id} showProblem={asked}
          onEdit={open => setEditing(open ? check.id : null)} onChange={rule => change(list => list.map(item => item.id === check.id ? { ...item, rule } : item))}
          onRemove={() => { change(list => list.filter(item => item.id !== check.id)); setAnnouncement("Check removed."); requestAnimationFrame(() => root.current?.querySelector<HTMLElement>("[data-add-check]")?.focus()); }} />)}</ol>}
        {!readOnly && <><Button type="button" variant="outline" data-add-check disabled={full || busy} aria-describedby={full ? reasonId : undefined} onClick={openPicker}><Plus aria-hidden="true" />Add check</Button>
          {full && <p id={reasonId} className="evaluation-hint">{L.MAX_RULES} of {L.MAX_RULES} used. Remove one to add another. One tool path covers up to {L.MAX_EXPECTED_CALLS} calls.</p>}</>}
        {preview.error && <p role="alert" className="check-preview-error">These checks could not be tested on the run. You can still save. <Button type="button" variant="link" onClick={preview.retry}>Try again</Button></p>}
        {!readOnly && settled && snapshot && !full && (!!offered.length || pathOffered) && <section aria-label="Suggested checks" className="check-suggestions"><h4>Suggested</h4>
          <ul>{pathOffered && <li><button type="button" disabled={busy} onClick={addPath}><Plus aria-hidden="true" /><span><strong>Use {compared ? "the good run’s" : "this run’s"} tool path</strong><small>{plural((compared ?? snapshot).tools.length, "call")}, in the same order, with the same arguments.</small></span></button></li>}
            {offered.map(item => <li key={JSON.stringify(item.rule)}><button type="button" disabled={busy} onClick={() => add(item.rule, false)}><Plus aria-hidden="true" /><span><strong>{checkSentence(item.rule)}</strong><small>{item.why}</small></span></button></li>)}</ul></section>}
        {!readOnly && snapshot && settled && <div className="case-good-run">
          {good.length || goodChoice ? <Field label="Compare with a good run"><Select value={goodId} onChange={event => setGoodChoice(event.target.value)}>
            <optgroup label="Passed with the same input">{good.map(item => <option key={item.runId} value={item.runId}>{runs.data?.find(entry => entry.id === item.runId) ? runOptionLabel(runs.data.find(entry => entry.id === item.runId)!) : item.runName}</option>)}</optgroup>
            <optgroup label="Other runs">{runs.data?.filter(item => item.id !== runId && !good.some(entry => entry.runId === item.id)).map(item => <option key={item.id} value={item.id}>{runOptionLabel(item)}</option>)}</optgroup></Select></Field>
            : <details><summary>Compare with a good run</summary><p className="evaluation-hint">No passing run with this input yet. Suggestions come from this run only.</p>
              <Field label="Good run"><Select value="" onChange={event => setGoodChoice(event.target.value)}><option value="">Choose a run</option>{runs.data?.filter(item => item.id !== runId).map(item => <option key={item.id} value={item.id}>{runOptionLabel(item)}</option>)}</Select></Field></details>}
          {goodSnapshot.isError && <p role="alert" className="check-problem">That run could not be read, so it is not used.</p>}
          {goodChoice && compared && snapshot.input !== null && compared.input !== snapshot.input && <p className="evaluation-hint">That run had another input, so some differences may be expected.</p>}</div>}
      </section>
    </div>

    <fieldset disabled={busy || readOnly} className="case-more">
      <details open={writesInput && !saved || undefined}><summary>Input{writesInput ? "" : " · from the run"}</summary><div className="space-y-3">
        {inputLost ? <p className="evaluation-hint">It is not clear what this run was asked, for example because several agents took part. Write it here. <a href={ONE_STEP_GUIDE} target="_blank" rel="noopener noreferrer">How to record it so that new runs can be checked</a></p>
          : !!runId && <label className="check-toggle"><input type="checkbox" checked={ownInput} onChange={event => { setOwnInput(event.target.checked); if (event.target.checked && !input) setInput(snapshot?.input ?? ""); }} />Use my own input instead of the run’s input</label>}
        {writesInput && <Field label="Input" hint="An experiment only grades runs with exactly this input. Line endings do not matter."><textarea ref={inputField} className="check-textarea" rows={3} value={input} aria-invalid={asked && inputLost && !input.trim()} onChange={event => { setInput(event.target.value); setProblem(null); }} /></Field>}
      </div></details>
      <details><summary>Tags, expected answer and response step</summary><div className="case-basics">
        <Field label="Tags" hint={`Up to ${L.MAX_TAGS}, separated by commas.`}><Input value={tags ?? savedTags.join(", ")} onChange={event => setTags(event.target.value)} placeholder="refunds, must-pass" /></Field>
        {runId && <ResponseSpanSelect runId={runId} value={spanId} onChange={setSpanId} label="Response step" />}
        <Field label="Expected answer" hint="What a good reply says. Shown beside the reply when you review a result, and to a model judge if its check asks for it."><textarea className="check-textarea" rows={3} value={answer} onChange={event => setAnswer(event.target.value)} /></Field>
      </div></details>
    </fieldset>

    <p role="status" className="sr-only">{announcement}</p>
    {!readOnly && <footer className="case-footer">
      {problem && <div className="evaluation-alert"><span role="alert">{problem.text}</span>{problem.conflict && <Button type="button" variant="outline" size="sm" onClick={() => void save(true)}>{problem.conflict.deleted ? "Add it back" : `Save over revision ${problem.conflict.latest.version}`}</Button>}</div>}
      <Verdict graded={graded} waiting={preview.waiting} snapshot={snapshot} failing={suggestions.some(item => item.selected)} />
      <div className="case-footer-actions"><Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button><Button type="button" loading={busy} disabled={busy || findingAgent || !!saved && !changed} onClick={() => void save()}>Save case</Button></div></footer>}
    <CheckPicker open={picking} onOpenChange={setPicking} onPick={option => { picked.current = true; setPicking(false); if (option.id === "path" && (compared ?? snapshot)?.tools.length) addPath(); else add(option.create(facts), true); }}
      onCloseAutoFocus={event => { if (picked.current) event.preventDefault(); else pickerFocus.onCloseAutoFocus(event); }} />
  </div></UnfinishedText.Provider>;
}

const SHOWN_WARNINGS = 2;
function RunState({ snapshot, sameInput }: { snapshot: Snapshot; sameInput: boolean }) {
  return <>{!snapshot.complete && <p className="evidence-note">This run has not finished. Checks may change.</p>}
    {(snapshot.redacted || snapshot.truncated) && <p className="evidence-note">Some of this run was {snapshot.redacted ? "redacted" : "shortened"}, so checks on those parts cannot decide anything.</p>}
    {snapshot.warnings.slice(0, SHOWN_WARNINGS).map(warning => <p key={warning} className="evidence-note">{warning}</p>)}
    {snapshot.warnings.length > SHOWN_WARNINGS && <details><summary>{plural(snapshot.warnings.length - SHOWN_WARNINGS, "more note")} on this capture</summary>{snapshot.warnings.slice(SHOWN_WARNINGS).map(warning => <p key={warning} className="evidence-note">{warning}</p>)}</details>}
    {!sameInput && <p className="evidence-note">This run had another input than your case. An experiment would not grade it.</p>}</>;
}
function SavedCopy({ item }: { item: DatasetCase }) {
  return <div className="evidence"><p className="evidence-note">The source run is gone. This case still works from its saved copy.</p>
    <section><h4>User</h4><p className="evidence-text">{item.input ?? "Not saved"}</p></section><section><h4>Response</h4><p className="evidence-text">{item.sourceOutput ?? "Not saved"}</p></section></div>;
}
function EvidenceSkeleton() {
  return <div role="status" className="evidence-skeleton"><span className="sr-only">Loading the source run…</span>{[60, 90, 75, 85].map(width => <span key={width} aria-hidden="true" style={{ width: `${width}%` }} />)}</div>;
}
/** What the checks say about the run, before anything is saved. A new case should catch the failure it came from. */
function Verdict({ graded, waiting, snapshot, failing }: { graded: ReadonlyArray<"pass" | "fail" | "inconclusive" | null>; waiting: boolean; snapshot: Snapshot | null; failing: boolean }) {
  if (!snapshot || !graded.length || graded.every(status => status === null)) return <p className="case-verdict" />;
  if (waiting) return <p className="case-verdict">Testing the checks on this run…</p>;
  const count = (status: string | null) => graded.filter(item => item === status).length, [fail, unknown, unfinished] = [count("fail"), count("inconclusive"), count(null)], total = graded.length - unfinished;
  const tail = `${unknown && fail ? ` ${unknown} could not be checked.` : ""}${unfinished ? ` ${plural(unfinished, "check")} still ${unfinished === 1 ? "needs" : "need"} something.` : ""}`;
  const text = fail ? `${fail} of ${total} ${total === 1 ? "check" : "checks"} failed on this run${failing ? ", as expected for a regression case" : ""}.`
    : unknown ? `${unknown} of ${total} ${total === 1 ? "check" : "checks"} could not decide anything on this run.`
      : failing ? "Every check passes on this run, so this case would not have caught the failure." : `${total === 1 ? "The check passes" : `All ${total} checks pass`} on this run.`;
  return <p role="status" className="case-verdict" data-tone={!fail && (failing || unknown) ? "warning" : undefined}>{text}{tail}</p>;
}
