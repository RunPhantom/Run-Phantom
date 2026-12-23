import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { importDatasets, planImport, suggestColumns, type ColumnMatch, type ImportPlan, type ImportTable } from "../../../../src/evaluations/case-import";
import { caseReaders } from "../../../../src/evaluations/case-readers";
import { EVALUATION_LIMITS, type DatasetFileV2, type Rule } from "../../../../src/evaluations/protocol";
import type { DatasetRevision } from "../../api/evaluations";
import { executionApi } from "../../api/evaluations-d";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { DisabledReason, Field, Select } from "./field";
import { useReturnFocus } from "../../hooks/use-return-focus";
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
const SHOWN_ROWS = 3, SHOWN_PROBLEMS = 50;
const text = (value: unknown) => typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);
const message = (cause: unknown) => cause instanceof Error ? cause.message : "Could not finish this.";
interface Outcome { plan: ImportPlan | null; datasets: DatasetFileV2[]; problem: string }

/** Two steps after a file is chosen: match its columns, then check every line. Nothing is saved before the last button. */
export function ImportCases({ fileName, table, onCancel, onImported }: { fileName: string; table: ImportTable; onCancel: () => void; onImported: (revisions: DatasetRevision[]) => void }) {
  const [match, setMatch] = useState<Partial<ColumnMatch>>(() => suggestColumns(table.columns));
  const [contains, setContains] = useState(true), [drafts, setDrafts] = useState<Array<{ id: number; rule: Rule }>>([]);
  const [picking, setPicking] = useState(false), [editing, setEditing] = useState<number | null>(null), nextId = useRef(0), picked = useRef(false), pickerFocus = useReturnFocus();
  const [unfinished, setUnfinished] = useState<ReadonlySet<string>>(new Set());
  const reportUnfinished = useCallback((id: string, on: boolean) => setUnfinished(previous => { const next = new Set(previous); if (on) next.add(id); else next.delete(id); return next; }), []);
  const [name, setName] = useState(() => fileName.replace(/\.[^.]+$/, "").slice(0, 100));
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  // Datasets that were saved before a later one failed. Trying again continues after them.
  const [saved, setSaved] = useState<DatasetRevision[]>([]);
  const heading = useRef<HTMLHeadingElement>(null), reasonId = useId();
  useEffect(() => { heading.current?.focus(); }, []);
  const confirmLoss = useConfirmLoss();
  useUnsavedWork(true, "file and its checks", BELONGS_TO);
  const answerCheck = contains && match.expectedAnswer !== undefined, checkCount = drafts.length + Number(answerCheck);

  const rules = useMemo((): { rules: Rule[]; problem: string } => {
    const built: Rule[] = [];
    for (const [index, { rule }] of drafts.entries()) {
      const read = readCheck(rule);
      if (!read.ok) return { rules: [], problem: `Check ${index + 1}: ${read.problem}` };
      built.push(read.rule);
    }
    return { rules: built, problem: unfinished.size ? "Text in a check is not added yet. Add it or clear it." : "" };
  }, [drafts, unfinished]);
  const { plan, problem } = useMemo((): { plan: ImportPlan | null; problem: string } => {
    if (match.input === undefined) return { plan: null, problem: "Choose the column that holds the input." };
    if (!checkCount) return { plan: null, problem: "Add at least one check. A case without checks cannot fail." };
    if (rules.problem) return { plan: null, problem: rules.problem };
    try { return { plan: planImport(table, match as ColumnMatch, { containsExpectedAnswer: answerCheck, rules: rules.rules }, caseReaders), problem: "" }; }
    catch (cause) { return { plan: null, problem: message(cause) }; }
  }, [table, match, answerCheck, checkCount, rules]);
  const outcome = useMemo((): Outcome => {
    if (!plan) return { plan, datasets: [], problem };
    if (!plan.ready.length) return { plan, datasets: [], problem: "No line of this file can become a case." };
    if (!name.trim()) return { plan, datasets: [], problem: "Name the dataset." };
    try { return { plan, datasets: importDatasets(name.trim(), plan.ready.map(item => item.case), caseReaders), problem: "" }; }
    catch (cause) { return { plan, datasets: [], problem: message(cause) }; }
  }, [plan, problem, name]);
  const { datasets } = outcome, ready = plan?.ready.length ?? 0, rejected = plan?.rejected ?? [], locked = saved.length > 0;

  async function run() {
    if (busy || outcome.problem) return;
    setBusy(true); setError("");
    const done = [...saved];
    try {
      for (const dataset of datasets.slice(done.length)) { done.push(await executionApi.importFile(dataset)); setSaved([...done]); }
      onImported(done);
    } catch (cause) {
      const reason = /already uses this key/.test(message(cause)) ? "A dataset with this name was already prepared for a file. Choose another name." : message(cause);
      setError(done.length ? `${done.length} of ${datasets.length} datasets were saved. ${reason} You can continue with the rest.` : reason);
    } finally { setBusy(false); }
  }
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
        {used.length > 0 && <div className="evaluation-import-rows" role="region" aria-label="First lines of the file" tabIndex={0}><table>
          <thead><tr>{used.map(({ field, label }) => <th key={field} scope="col">{label}</th>)}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.line}>{used.map(({ field }) => <td key={field}><span>{text(row.cells.get(match[field]!)) || "—"}</span></td>)}</tr>)}</tbody>
        </table></div>}
        <div className="space-y-3">
          <h3>Checks for every imported case</h3>
          {match.expectedAnswer !== undefined && <label className="evaluation-consent"><input type="checkbox" checked={contains} onChange={event => setContains(event.target.checked)} /><span>The response contains the expected answer. A line without an answer uses only the other checks.</span></label>}
          <UnfinishedText.Provider value={reportUnfinished}>{drafts.length > 0 && <ol className="check-list">{drafts.map(({ id, rule }, index) => <CheckSentence key={id} id={String(id)} position={index + 1} rule={rule} read={readCheck(rule)} result={null} waiting={false} snapshot={null} facts={NO_RUN}
            editing={editing === id} showProblem={false} onEdit={open => setEditing(open ? id : null)} onChange={next => setDrafts(drafts.map(item => item.id === id ? { id, rule: next } : item))} onRemove={() => setDrafts(drafts.filter(item => item.id !== id))} />)}</ol>}</UnfinishedText.Provider>
          <Button variant="outline" size="sm" disabled={checkCount >= EVALUATION_LIMITS.MAX_RULES} onClick={() => { picked.current = false; pickerFocus.remember(); setPicking(true); }}>Add a check</Button>
          <CheckPicker open={picking} onOpenChange={setPicking} onPick={option => { const id = nextId.current++; picked.current = true; setPicking(false); setDrafts([...drafts, { id, rule: option.create(NO_RUN) }]); setEditing(id); }}
            onCloseAutoFocus={event => { if (picked.current) event.preventDefault(); else pickerFocus.onCloseAutoFocus(event); }} />
        </div>
      </fieldset>
    </section>
    <section aria-labelledby="import-check" className="evaluation-panel space-y-4">
      <h2 id="import-check">Check and import</h2>
      {plan && <p role="status" className="text-13 font-medium">{ready} ready · {rejected.length} rejected</p>}
      {rejected.length > 0 && <div className="space-y-2"><ul className="evaluation-batch-cases" aria-label="Rejected lines" tabIndex={0}>{rejected.slice(0, SHOWN_PROBLEMS).map(({ line, reason }) => <li key={line}>Line {line}: {reason}</li>)}</ul>
        {rejected.length > SHOWN_PROBLEMS && <p className="evaluation-meta">{rejected.length - SHOWN_PROBLEMS} more lines are not shown.</p>}
        <p className="evaluation-meta">Rejected lines are left out. Correct the file and choose it again to include them.</p></div>}
      <Field label="Dataset name"><Input value={name} maxLength={128} disabled={locked && datasets.length > 1} onChange={event => setName(event.target.value)} /></Field>
      {datasets.length > 1 && <p className="evaluation-caution">This file has {ready} cases. A dataset holds {EVALUATION_LIMITS.MAX_CASES}, so they become {datasets.length} datasets, in the order of the file.</p>}
      {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button loading={busy} disabled={!!outcome.problem} aria-describedby={outcome.problem ? reasonId : undefined} onClick={() => void run()}>{locked ? `Import the remaining ${plural(datasets.length - saved.length, "dataset")}` : `Import ${plural(ready, "case")}${datasets.length > 1 ? ` as ${datasets.length} datasets` : ""}`}</Button>
        <Button variant="ghost" onClick={() => confirmLoss(BELONGS_TO, onCancel)}>Choose another file</Button>
        <DisabledReason id={reasonId} reason={!busy && outcome.problem} />
      </div>
    </section>
  </fieldset>;
}
