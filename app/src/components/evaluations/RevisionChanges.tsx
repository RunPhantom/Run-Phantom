import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { canUndo, isSame, restoredCases, revisionChanges, type CaseChange, type ChangeField } from "../../../../src/evaluations/revision-changes";
import type { DatasetCase, DatasetRevision } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { casePath } from "../../pages/evaluations/legacy-path";
import { plural } from "../../utils/helpers";
import { wordDiff } from "../playground/word-diff";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { message } from "./outcome";
import { checkChanges, listChanges } from "./revision-text";

const FIELD_NAMES: Readonly<Record<ChangeField, string>> = { name: "Name", input: "Input", expectedAnswer: "Expected answer", tags: "Tags", rules: "Checks", source: "Source run", key: "Stable key" };

function Removed({ text }: { text: string }) { return <del><span className="sr-only">Removed: </span>{text}</del>; }
function Added({ text }: { text: string }) { return <ins><span className="sr-only">Added: </span>{text}</ins>; }
function Texts({ before, after }: { before: string; after: string }) {
  const parts = useMemo(() => wordDiff(before, after), [before, after]);
  // Texts without a common word, and texts too long to compare word by word, come back as one removed and one added part.
  if (before && after && !parts.some(part => part.kind === "same")) return <><p>Shown as a whole, the old text first and then the new one.</p>
    <div className="revision-diff" tabIndex={0} role="group" aria-label="Changed text"><p><Removed text={before} /></p><p><Added text={after} /></p></div></>;
  return <p className="revision-diff" tabIndex={0} role="group" aria-label="Changed text">{parts.map((part, index) => part.kind === "same" ? <span key={index}>{part.text}</span>
    : part.kind === "added" ? <Added key={index} text={part.text} /> : <Removed key={index} text={part.text} />)}</p>;
}
function Lines({ removed, added }: { removed: readonly string[]; added: readonly string[] }) {
  return <ul>{removed.map((text, index) => <li key={`gone ${index}`}><Removed text={text} /></li>)}{added.map((text, index) => <li key={`new ${index}`}><Added text={text} /></li>)}</ul>;
}
function Checks({ before, after }: { before: DatasetCase; after: DatasetCase }) {
  const { removed, added, details, reordered } = checkChanges(before.rules, after.rules);
  return <div className="space-y-2">{(!!removed.length || !!added.length) && <Lines removed={removed} added={added} />}
    {details.map((item, index) => <div key={index}><p>{item.sentence}: a detail changed.</p><Texts before={item.before} after={item.after} /></div>)}
    {reordered && <p>The order of the checks changed.</p>}</div>;
}
function sourceText(before: DatasetCase, after: DatasetCase): string {
  if (!after.sourceRunId) return "No longer linked to a run";
  if (!before.sourceRunId) return "Now linked to a run";
  if (before.sourceRunId !== after.sourceRunId || before.sourceSpanId !== after.sourceSpanId) return "Linked to another run or step";
  return before.sourceOutput === after.sourceOutput ? "The same run and response, saved again" : "The same run, with another saved response";
}
function FieldChange({ field, before, after, alone }: { alone: boolean; field: ChangeField; before: DatasetCase; after: DatasetCase }) {
  return <div><dt className={alone ? "sr-only" : undefined}>{FIELD_NAMES[field]}</dt><dd>
    {field === "rules" ? <Checks before={before} after={after} /> : field === "tags" ? <Lines {...listChanges(before.tags, after.tags)} /> : field === "source" ? <p>{sourceText(before, after)}</p>
      : field === "input" && (before.input === null || after.input === null) ? <p>{after.input === null ? "The input is no longer available" : "The input was not available before"}</p>
      : <Texts before={before[field] ?? ""} after={after[field] ?? ""} />}
  </dd></div>;
}
/** Comparing long texts takes time, so it waits until someone opens the case. */
function CaseDetails({ change: { before, after, fields } }: { change: CaseChange }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>{fields.map(field => FIELD_NAMES[field]).join(", ")}</summary>
    {open && <dl>{fields.map(field => <FieldChange key={field} field={field} alone={fields.length === 1} before={before} after={after} />)}</dl>}</details>;
}

/**
 * For an older revision: what happened since, with a way back. For the latest one: what its last save did.
 * A save never overwrites a revision, so bringing something back only adds another one.
 */
export function RevisionChanges({ revision, latestVersion, historical, onSaved }: {
  revision: DatasetRevision; latestVersion: number; historical: boolean; onSaved: (revision: DatasetRevision, message: string) => void;
}) {
  const { datasetId, version } = revision, otherVersion = historical ? latestVersion : version - 1, queryClient = useQueryClient();
  const [open, setOpen] = useState(false), [confirming, setConfirming] = useState(false), [busy, setBusy] = useState(""), [error, setError] = useState("");
  const all = useRef<HTMLButtonElement>(null), heading = useRef<HTMLHeadingElement>(null), alert = useRef<HTMLParagraphElement>(null);
  const other = useQuery({ queryKey: ["evaluations", "revision", datasetId, otherVersion], queryFn: () => evaluationsApi.revision(datasetId, otherVersion), enabled: otherVersion > 0 && (historical || open), staleTime: Infinity, retry: 1 });
  const older = historical ? revision : other.data, newer = historical ? other.data : revision;
  const changes = useMemo(() => older && newer && revisionChanges(older.cases, newer.cases), [older, newer]);
  const whole = useMemo(() => historical && !!older && !!newer && !isSame(revisionChanges(newer.cases, restoredCases(older.cases, newer.cases))), [historical, older, newer]);
  // The button that failed may be gone once the newest revision has loaded.
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);
  if (otherVersion < 1) return null;
  async function restore(text: (next: DatasetRevision) => string, caseIds?: string[]) {
    try {
      const next = await evaluationsApi.restoreRevision(datasetId, { version, expectedVersion: latestVersion, ...(caseIds ? { caseIds } : {}) });
      onSaved(next, `${text(next)} Saved as revision ${next.version}.`);
    } catch (cause) { void queryClient.invalidateQueries({ queryKey: ["evaluations"] }); throw cause; }
  }
  async function bringBack({ id, name }: DatasetCase, deleted: boolean) {
    setBusy(id); setError("");
    try { await restore(() => deleted ? `Brought back ${name}.` : `${name} is as it was in revision ${version}.`, [id]); } catch (cause) { setError(message(cause)); } finally { setBusy(""); }
  }
  const action = (item: DatasetCase, deleted: boolean) => { const label = deleted ? "Bring back" : "Undo changes";
    return historical && <Button size="sm" variant="outline" aria-label={`${label}: ${item.name}`} loading={busy === item.id} disabled={!!busy} onClick={() => void bringBack(item, deleted)}>{label}</Button>; };
  const row = (word: string, item: DatasetCase, at: number | "latest", button: ReturnType<typeof action>, change?: CaseChange) => <li key={`${word} ${item.id}`}>
    <div className="revision-change-head"><span className="revision-change-kind">{word}{historical && " since"}</span><Link to={casePath(datasetId, item.id, at)}>{item.name}</Link>{button}</div>
    {change && <CaseDetails change={change} />}
  </li>;
  const newerAt = historical || newer?.version === latestVersion ? "latest" : newer?.version ?? "latest";
  const body = other.isError ? <p role="alert">Could not load revision {otherVersion}. <Button variant="link" size="sm" onClick={() => void other.refetch()}>Try again</Button></p>
    : !changes || !older ? <p role="status">Loading the changes…</p>
    : isSame(changes) ? <p>The cases are the same in both revisions.</p>
    : <>
      <p>{[changes.added.length && `${changes.added.length} added`, changes.removed.length && `${changes.removed.length} deleted`, changes.changed.length && `${changes.changed.length} changed`, `${changes.unchanged} unchanged`].filter(Boolean).join(", ")}.{changes.reordered && " The order of the cases also changed."}</p>
      <ul className="revision-change-list" aria-label="Changed cases">
        {changes.removed.map(item => row("Deleted", item, older.version, action(item, true)))}
        {changes.changed.map(item => row("Changed", item.after, newerAt, canUndo(item) && action(item.after, false), item))}
        {changes.added.map(item => row("Added", item, newerAt, false))}
      </ul>
      {whole && <Button ref={all} size="sm" variant="outline" disabled={!!busy} onClick={() => setConfirming(true)}>Use revision {version} again</Button>}
    </>;
  const undone = changes?.changed.filter(canUndo).length ?? 0;
  return <section aria-label="Revision changes" className="revision-changes">
    {historical ? <><h2 ref={heading} tabIndex={-1}>From revision {version} to the latest, revision {latestVersion}</h2>{error && <p ref={alert} role="alert" tabIndex={-1} className="text-rp-danger">{error}</p>}{body}</>
      : <details onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}><summary>What changed in revision {version}</summary><div className="space-y-3">{body}</div></details>}
    <ConfirmDialog open={confirming} onOpenChange={setConfirming} tone="primary" title={`Use revision ${version} again?`} confirmLabel={`Save as revision ${latestVersion + 1}`} busyLabel="Saving…" returnFocus={() => all.current ?? heading.current}
      onConfirm={() => restore(() => `Revision ${version} is the latest again.`)}
      description={`The dataset gets the ${plural(revision.cases.length, "case")} of revision ${version}. ${changes?.added.length ? `${plural(changes.added.length, "case")} added since will not be in it. ` : ""}${undone ? `Changes to ${plural(undone, "case")} since then are undone. ` : ""}Every revision stays, so you can go back.`} />
  </section>;
}
