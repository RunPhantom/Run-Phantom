import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { addToDataset, cellText, IMPORT_LIMITS, importDatasets, isShortAnswer, planImport, suggestColumns, type ColumnMatch, type ImportPlan, type ImportTable } from "../../../../src/evaluations/case-import";
import { caseReaders } from "../../../../src/evaluations/case-readers";
import { EVALUATION_LIMITS, type DatasetFileV2, type Rule } from "../../../../src/evaluations/protocol";
import { evaluationsApi, type DatasetRevision } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { executionApi } from "../../api/evaluations-d";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { DisabledReason, Field, Select } from "./field";
import { savedDraft } from "./case-save";
import { CheckPicker } from "./CheckPicker";
import { CheckSentence } from "./CheckSentence";
import { readCheck } from "./check-text";
import { UnfinishedText } from "./rule-forms/form";
import { runFacts } from "./run-facts";
import { useConfirmLoss, useUnsavedWork } from "./unsaved-work";

const FIELDS: ReadonlyArray<{ field: keyof ColumnMatch; label: string; none: string }> = [
  { field: "input", label: "Input", none: "Choose a column" }, { field: "name", label: "Case name", none: "Use the input" }, { field: "expectedAnswer", label: "Expected answer", none: "None" },
  { field: "tags", label: "Tags", none: "None" }, { field: "key", label: "Stable key", none: "Create from the name" },
];
const NO_RUN = runFacts();
/** "file" is what choosing another file drops. */
const BELONGS_TO = ["file"] as const;
/** Room for everything in a save that is not a case. */
const SAVE_FRAME_BYTES = 4096;
const SHOWN_ROWS = 3, SHOWN_PROBLEMS = 50;
const message = (cause: unknown) => cause instanceof Error ? cause.message : "Could not finish this.";
interface Outcome { plan: ImportPlan | null; datasets: DatasetFileV2[]; joining: ReturnType<typeof addToDataset> | null; problem: string }

/** Two steps after a file is chosen: match its columns, then check every line. Nothing is saved before the last button. */
export function ImportCases({ fileName, table, target, onTarget, onCancel, onImported }: { fileName: string; table: ImportTable; target: string; onTarget: (id: string) => void; onCancel: () => void; onImported: (revisions: DatasetRevision[], added?: { count: number; already: number }) => void }) {
  const [match, setMatch] = useState<Partial<ColumnMatch>>(() => suggestColumns(table.columns, table.rows));
  const [answerMode, setAnswerMode] = useState<"contains" | "equals" | "none">("contains"), [drafts, setDrafts] = useState<Array<{ id: number; rule: Rule }>>([]);
  const [picking, setPicking] = useState(false), [editing, setEditing] = useState<number | null>(null), nextId = useRef(0), picked = useRef(false);
  const [unfinished, setUnfinished] = useState<ReadonlySet<string>>(new Set());
  const reportUnfinished = useCallback((id: string, open: boolean) => setUnfinished(before => { if (before.has(id) === open) return before; const next = new Set(before); if (open) next.add(id); else next.delete(id); return next; }), []);
  const [name, setName] = useState(() => fileName.replace(/\.[^.]+$/, "").slice(0, 100));
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  // Datasets that were saved before a later one failed. Trying again continues after them.
  const [saved, setSaved] = useState<DatasetRevision[]>([]);
  const heading = useRef<HTMLHeadingElement>(null), addButton = useRef<HTMLButtonElement>(null), reasonId = useId();
  useEffect(() => { heading.current?.focus(); }, []);
  const confirmLoss = useConfirmLoss();
  useUnsavedWork(true, "file and its checks", BELONGS_TO);
  const lists = useQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets });
  const targetRevision = useQuery({ queryKey: ["evaluations", "revision", target, undefined], queryFn: () => evaluationsApi.revision(target), enabled: !!target, refetchOnMount: "always", retry: 1 });
  const alert = useRef<HTMLParagraphElement>(null);
  // The button that failed may be disabled now.
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);
  const answerCheck = answerMode !== "none" && match.expectedAnswer !== undefined, checkCount = drafts.length + Number(answerCheck);

  const reads = useMemo(() => drafts.map(draft => readCheck(draft.rule)), [drafts]);
  const rules = useMemo((): { rules: Rule[]; problem: string } => {
    const wrong = reads.findIndex(read => !read.ok);
    if (wrong >= 0) return { rules: [], problem: `Finish check ${wrong + 1} or remove it.` };
    if (unfinished.size) return { rules: [], problem: "Finish the text you are typing in a check." };
    return { rules: reads.flatMap(read => read.ok ? [read.rule] : []), problem: "" };
  }, [reads, unfinished]);
  const { plan, problem } = useMemo((): { plan: ImportPlan | null; problem: string } => {
    if (match.input === undefined) return { plan: null, problem: "Choose the column that holds the input." };
    if (!checkCount) return { plan: null, problem: "Add at least one check. A case without checks cannot fail." };
    if (rules.problem) return { plan: null, problem: rules.problem };
    try { return { plan: planImport(table, match as ColumnMatch, { containsExpectedAnswer: answerCheck, exactAnswer: answerMode === "equals", rules: rules.rules }, caseReaders), problem: "" }; }
    catch (cause) { return { plan: null, problem: message(cause) }; }
  }, [table, match, answerCheck, answerMode, checkCount, rules]);
  const outcome = useMemo((): Outcome => {
    const stop = (reason: string): Outcome => ({ plan, datasets: [], joining: null, problem: reason });
    if (!plan) return stop(problem);
    if (!plan.ready.length) return stop("No line of this file can become a case.");
    const cases = plan.ready.map(item => item.case);
    try {
      if (!target) return name.trim() ? { plan, datasets: importDatasets(name.trim(), cases, caseReaders), joining: null, problem: "" } : stop("Name the dataset.");
      if (!targetRevision.data) return stop(targetRevision.isError ? "The chosen dataset could not be loaded. It may be deleted. Choose where to save the cases." : "Loading the chosen dataset…");
      const joining = addToDataset(targetRevision.data.cases, cases, match.key !== undefined);
      if (joining.added.length && new TextEncoder().encode(JSON.stringify({ cases: [...targetRevision.data.cases.map(savedDraft), ...joining.added] }, null, 2)).byteLength > EVALUATION_LIMITS.MAX_REQUEST - SAVE_FRAME_BYTES) return stop("With these cases the dataset is larger than 2 MiB, which is the most one save can hold. Import fewer cases or make a new dataset.");
      return joining.added.length ? { plan, datasets: [], joining, problem: "" } : { plan, datasets: [], joining, problem: joining.taken.length ? "No case of this file can be added." : "Every case of this file is already in the dataset." };
    } catch (cause) { return stop(message(cause)); }
  }, [plan, problem, name, target, targetRevision.data, targetRevision.isError, match.key]);
  const { datasets, joining } = outcome, ready = plan?.ready.length ?? 0, rejected = plan?.rejected ?? table.rejected, locked = saved.length > 0;

  const unanswered = useRef("");
  function hasAll(cases: DatasetRevision["cases"]): boolean {
    try { return !addToDataset(cases, plan!.ready.map(item => item.case), match.key !== undefined).added.length; } catch { return false; }
  }
  async function run() {
    if (busy || outcome.problem) return;
    setBusy(true); setError("");
    const done = [...saved];
    if (joining && targetRevision.data) {
      const { datasetId, version, cases } = targetRevision.data, result = { count: joining.added.length, already: joining.already + joining.taken.length };
      try { onImported([await evaluationsApi.saveRevision(datasetId, version, [...cases.map(savedDraft), ...joining.added])], result); }
      catch (cause) {
        const now = await targetRevision.refetch(), changed = cause instanceof ApiError && /^Dataset changed/.test(cause.message);
        if (!(cause instanceof ApiError)) unanswered.current = target;
        const complete = !now.isError && !!now.data && now.data.version > version && hasAll(now.data.cases);
        // An earlier try that got no answer may be the save that is there now.
        if (complete && unanswered.current === target) onImported([now.data!], result);
        else if (cause instanceof ApiError && !(changed && !now.isError)) setError(cause.message);
        else if (now.isError) setError("Run Phantom did not answer, so the cases may or may not be saved. Try again. Cases that are already there are not added twice.");
        else if (complete) setError("The dataset was saved elsewhere and now has every case of this file.");
        else setError(changed ? "The dataset was saved elsewhere, so nothing was added. It was read again. Check the count and add the cases again." : "Run Phantom did not answer, and nothing was added. Try again.");
      } finally { setBusy(false); }
      return;
    }
    try {
      for (const dataset of datasets.slice(done.length)) { done.push(await executionApi.importFile(dataset)); setSaved([...done]); }
      onImported(done);
    } catch (cause) {
      const reason = /already uses this key/.test(message(cause)) ? "A dataset with this name was already prepared for a file. Choose another name." : message(cause);
      setError(done.length ? `${done.length} of ${datasets.length} datasets were saved. ${reason} You can continue with the rest.` : reason);
    } finally { setBusy(false); }
  }
  const structured = answerCheck ? plan?.ready.filter(({ case: item }) => item.rules[0].kind === "jsonPath").length ?? 0 : 0;
  const short = answerMode === "contains" ? plan?.ready.filter(({ case: item }) => item.rules[0].kind !== "jsonPath" && item.expectedAnswer !== undefined && isShortAnswer(item.expectedAnswer)).length ?? 0 : 0;
  const rows = table.rows.slice(0, SHOWN_ROWS), used = FIELDS.filter(({ field }) => match[field] !== undefined);
  return <fieldset disabled={busy} className="min-w-0 space-y-6">
    <section aria-labelledby="import-match" className="evaluation-panel space-y-4">
      <div><h2 id="import-match" ref={heading} tabIndex={-1} className="evaluation-focus-title">Match columns</h2><p className="evaluation-meta">{fileName} · {plural(table.rows.length + table.rejected.length, "line")} with data</p></div>
      <fieldset disabled={locked} className="min-w-0 space-y-4">
        <div className="evaluation-run-options">{FIELDS.map(({ field, label, none }) => <Field key={field} label={label}>
          <Select value={match[field] === undefined ? "" : String(table.columns.indexOf(match[field]))} onChange={event => {
            const next = { ...match }; if (event.target.value) next[field] = table.columns[Number(event.target.value)]; else delete next[field]; setMatch(next);
          }}><option value="">{none}</option>{table.columns.map((column, index) => <option key={index} value={index}>{column}</option>)}</Select>
        </Field>)}</div>
        {match.input !== undefined && match.name === undefined && <p className="evaluation-meta">Names appear in reports. Without a column for them, each case is called after the start of its input.</p>}
        {!!table.leftOut && <p className="evaluation-meta">{plural(table.leftOut, "field")} inside objects {table.leftOut === 1 ? "is" : "are"} not offered, because a file can have at most {IMPORT_LIMITS.MAX_COLUMNS} columns.</p>}
        {used.length > 0 && <div className="evaluation-import-rows" role="region" aria-label="First lines of the file" tabIndex={0}><table>
          <thead><tr>{used.map(({ field, label }) => <th key={field} scope="col">{label}</th>)}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.line}>{used.map(({ field }) => <td key={field}><span>{cellText(row, match[field]!) || "—"}</span></td>)}</tr>)}</tbody>
        </table></div>}
        <div className="space-y-3">
          <h3>Checks for every imported case</h3>
          {match.expectedAnswer !== undefined && <><Field label="Check on the expected answer" hint={`${answerMode === "contains" ? "Whole words and numbers only, so 4 is not found in 14. " : ""}A line without an answer uses only the other checks.${structured ? ` ${plural(structured, "answer")} with fields ${structured === 1 ? "is" : "are"} compared as JSON instead, so that whole reply must be JSON.` : ""}`}><Select value={answerMode} onChange={event => setAnswerMode(event.target.value as typeof answerMode)}>
            <option value="contains">The response contains it</option><option value="equals">The response is exactly it</option><option value="none">No check</option></Select></Field>
            {short > 0 && <p className="evaluation-caution">{plural(short, "answer")} {short === 1 ? "is" : "are"} a number, a yes or no, or very short. A wrong reply can contain {short === 1 ? "it" : "them"} by accident, as “3 or 4” contains 4.</p>}</>}
          <UnfinishedText.Provider value={reportUnfinished}>{drafts.length > 0 && <ol className="check-list">{drafts.map(({ id, rule }, index) => <CheckSentence key={id} id={String(id)} position={index + 1} rule={rule} read={reads[index]} snapshot={null} facts={NO_RUN}
            result={null} waiting={false} showProblem={false} editing={editing === id} onEdit={open => setEditing(open ? id : null)} onChange={next => setDrafts(list => list.map(item => item.id === id ? { id, rule: next } : item))}
            onRemove={() => { setDrafts(list => list.filter(item => item.id !== id)); addButton.current?.focus(); }} />)}</ol>}</UnfinishedText.Provider>
          <Button ref={addButton} variant="outline" size="sm" disabled={checkCount >= EVALUATION_LIMITS.MAX_RULES} onClick={() => { picked.current = false; setPicking(true); }}>Add a check</Button>
          <CheckPicker open={picking} onOpenChange={setPicking} onPick={option => { const id = nextId.current++; picked.current = true; setPicking(false); setDrafts(list => [...list, { id, rule: option.create(NO_RUN) }]); setEditing(id); }}
            onCloseAutoFocus={event => { event.preventDefault(); if (!picked.current) addButton.current?.focus(); }} />
        </div>
      </fieldset>
    </section>
    <section aria-labelledby="import-check" className="evaluation-panel space-y-4">
      <h2 id="import-check">Check and import</h2>
      {plan && <p role="status" className="text-13 font-medium">{ready} ready · {rejected.length} rejected</p>}
      {rejected.length > 0 && <div className="space-y-2"><ul className="evaluation-batch-cases" aria-label="Rejected lines" tabIndex={0}>{rejected.slice(0, SHOWN_PROBLEMS).map(({ line, reason }) => <li key={line}>Line {line}: {reason}</li>)}</ul>
        {rejected.length > SHOWN_PROBLEMS && <p className="evaluation-meta">{rejected.length - SHOWN_PROBLEMS} more lines are not shown.</p>}
        <p className="evaluation-meta">Rejected lines are left out. Correct the file and choose it again to include them.</p></div>}
      {(!!target || !!lists.data?.length) && <Field label="Save to"><Select value={target} disabled={locked} onChange={event => { onTarget(event.target.value); setError(""); }}><option value="">A new dataset</option>{target && !lists.data?.some(item => item.id === target) && <option value={target}>{targetRevision.data?.datasetName ?? "The chosen dataset"}</option>}{lists.data?.map(item => <option key={item.id} value={item.id}>{item.name} ({plural(item.caseCount, "case")})</option>)}</Select></Field>}
      {joining && joining.already > 0 && <p className="evaluation-meta">{plural(joining.already, "case")} of this file {joining.already === 1 ? "is" : "are"} already in the dataset and will not be added again.</p>}
      {!!joining?.older && <p className="evaluation-caution">{joining.older} of these {joining.older === 1 ? "keeps" : "keep"} the check of an earlier import, which also finds 4 in 14. To change that, open the case and choose whole words and numbers.</p>}
      {!!joining?.taken.length && <p className="evaluation-caution [overflow-wrap:anywhere]">Left out, because this dataset already uses their stable keys for cases with other content: {joining.taken.slice(0, 10).join(", ")}{joining.taken.length > 10 && ` and ${joining.taken.length - 10} more`}. An import only adds cases.</p>}
      {!target && <Field label="Dataset name"><Input value={name} maxLength={128} disabled={locked && datasets.length > 1} onChange={event => setName(event.target.value)} /></Field>}
      {datasets.length > 1 && <p className="evaluation-caution">This file has {ready} cases. A dataset holds {EVALUATION_LIMITS.MAX_CASES}, so they become {datasets.length} datasets, in the order of the file.</p>}
      {error && <p ref={alert} role="alert" tabIndex={-1} className="text-13 text-rp-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button loading={busy} disabled={!!outcome.problem} aria-describedby={outcome.problem ? reasonId : undefined} onClick={() => void run()}>{target ? `Add ${plural(joining?.added.length ?? 0, "case")}` : locked ? `Import the remaining ${plural(datasets.length - saved.length, "dataset")}` : `Import ${plural(ready, "case")}${datasets.length > 1 ? ` as ${datasets.length} datasets` : ""}`}</Button>
        <Button variant="ghost" onClick={() => confirmLoss(BELONGS_TO, onCancel)}>Choose another file</Button>
        <DisabledReason id={reasonId} reason={!busy && outcome.problem} />
      </div>
    </section>
  </fieldset>;
}
