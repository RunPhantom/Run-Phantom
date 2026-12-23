import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { isSame, revisionChanges, type CaseChange, type ChangeField } from "../../../../src/evaluations/revision-changes";
import type { DatasetCase, DatasetRevision } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { casePath } from "../../pages/evaluations/legacy-path";
import { plural } from "../../utils/helpers";
import { wordDiff } from "../playground/word-diff";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { checkSentence } from "./check-text";
import { message } from "./outcome";

const FIELD_NAMES: Readonly<Record<ChangeField, string>> = { name: "Name", input: "Input", expectedAnswer: "Expected answer", tags: "Tags", rules: "Checks", source: "Source run", key: "Stable key" };

function Texts({ before, after }: { before: string; after: string }) {
  const parts = wordDiff(before, after);
  // Two texts without a common word would run into each other on one line.
  if (!parts.some(part => part.kind === "same")) return <Lines before={before ? [before] : []} after={after ? [after] : []} same="" />;
  return <p className="revision-diff" tabIndex={0} role="group" aria-label="Changed text">{parts.map((part, index) => part.kind === "same" ? <span key={index}>{part.text}</span>
    : part.kind === "added" ? <ins key={index}><span className="sr-only">Added: </span>{part.text}</ins> : <del key={index}><span className="sr-only">Removed: </span>{part.text}</del>)}</p>;
}
/** What only one side has. A list may hold the same line twice. */
function without(list: readonly string[], other: readonly string[]): string[] {
  const rest = [...other];
  return list.filter(item => { const at = rest.indexOf(item); if (at < 0) return true; rest.splice(at, 1); return false; });
}
function Lines({ before, after, same }: { before: readonly string[]; after: readonly string[]; same: string }) {
  const gone = without(before, after), fresh = without(after, before);
  if (!gone.length && !fresh.length) return <p>{same}</p>;
  return <ul>{gone.map((text, index) => <li key={`gone ${index}`}><del><span className="sr-only">Removed: </span>{text}</del></li>)}{fresh.map((text, index) => <li key={`new ${index}`}><ins><span className="sr-only">Added: </span>{text}</ins></li>)}</ul>;
}
function FieldChange({ field, before, after, alone }: { alone: boolean; field: ChangeField; before: DatasetCase; after: DatasetCase }) {
  return <div><dt className={alone ? "sr-only" : undefined}>{FIELD_NAMES[field]}</dt><dd>
    {field === "rules" ? <Lines before={before.rules.map(checkSentence)} after={after.rules.map(checkSentence)} same="The order or a detail of the checks changed. Open both versions to compare them." />
      : field === "tags" ? <Lines before={before.tags} after={after.tags} same="The same tags" />
      : field === "source" ? <p>{after.sourceRunId ? "Points to another run or step" : "No longer linked to a run"}</p>
      : field === "key" ? <Texts before={before.key ?? ""} after={after.key ?? ""} />
      : field === "input" && (before.input === null || after.input === null) ? <p>{after.input === null ? "The input is no longer available" : "The input was not available before"}</p>
      : <Texts before={before[field] ?? ""} after={after[field] ?? ""} />}
  </dd></div>;
}

/**
 * For an older revision: what happened since, with a way back. For the latest one: what its last save did.
 * A save never overwrites a revision, so bringing something back only adds another one.
 */
export function RevisionChanges({ revision, latestVersion, historical, onSaved }: {
  revision: DatasetRevision; latestVersion: number; historical: boolean; onSaved: (revision: DatasetRevision, message: string) => void;
}) {
  const { datasetId, version } = revision, otherVersion = historical ? latestVersion : version - 1;
  const [open, setOpen] = useState(false), [confirming, setConfirming] = useState(false), [busy, setBusy] = useState(""), [error, setError] = useState(""), all = useRef<HTMLButtonElement>(null), queryClient = useQueryClient();
  const other = useQuery({ queryKey: ["evaluations", "revision", datasetId, otherVersion], queryFn: () => evaluationsApi.revision(datasetId, otherVersion), enabled: otherVersion > 0 && (historical || open), staleTime: Infinity, retry: 1 });
  if (otherVersion < 1) return null;
  const older = historical ? revision : other.data, newer = historical ? other.data : revision, changes = older && newer && revisionChanges(older.cases, newer.cases);
  async function restore(caseIds?: string[]) {
    try {
      const next = await evaluationsApi.restoreRevision(datasetId, { version, expectedVersion: latestVersion, ...(caseIds ? { caseIds } : {}) });
      onSaved(next, caseIds ? `Brought back ${revision.cases.find(item => item.id === caseIds[0])?.name ?? "the case"}. Saved as revision ${next.version}.` : `Revision ${version} is the latest again, saved as revision ${next.version}.`);
    } catch (cause) { void queryClient.invalidateQueries({ queryKey: ["evaluations"] }); throw cause; }
  }
  async function bringBack(id: string) { setBusy(id); setError(""); try { await restore([id]); } catch (cause) { setError(message(cause)); } finally { setBusy(""); } }
  const since = historical ? " since" : "";
  const action = (item: DatasetCase, label: string) => historical && <Button size="sm" variant="outline" aria-label={`${label}: ${item.name}`} loading={busy === item.id} disabled={!!busy} onClick={() => void bringBack(item.id)}>{label}</Button>;
  const row = (word: string, item: DatasetCase, at: number | "latest", label: string | null, change?: CaseChange) => <li key={`${word} ${item.id}`}>
    <div className="revision-change-head"><span className="revision-change-kind">{word}{since}</span><Link to={casePath(datasetId, item.id, at)}>{item.name}</Link>{label && action(item, label)}</div>
    {change && <details><summary>{change.fields.map(field => FIELD_NAMES[field]).join(", ")}</summary><dl>{change.fields.map(field => <FieldChange key={field} alone={change.fields.length === 1} field={field} before={change.before} after={change.after} />)}</dl></details>}
  </li>;
  const newerAt = historical || newer?.version === latestVersion ? "latest" : newer?.version ?? "latest";
  const body = other.isError ? <p role="alert">Could not load revision {otherVersion}. <Button variant="link" size="sm" onClick={() => void other.refetch()}>Try again</Button></p>
    : !changes || !older ? <p role="status">Loading the changes…</p>
    : isSame(changes) ? <p>The cases are the same in both revisions.</p>
    : <>
      <p>{[changes.added.length && `${changes.added.length} added`, changes.removed.length && `${changes.removed.length} deleted`, changes.changed.length && `${changes.changed.length} changed`, `${changes.unchanged} unchanged`].filter(Boolean).join(", ")}.{changes.reordered && " The order of the cases also changed."}</p>
      {error && <p role="alert" className="text-rp-danger">{error}</p>}
      <ul className="revision-change-list" aria-label="Changed cases">
        {changes.removed.map(item => row("Deleted", item, older.version, "Bring back"))}
        {changes.changed.map(item => row("Changed", item.after, newerAt, "Undo changes", item))}
        {changes.added.map(item => row("Added", item, newerAt, null))}
      </ul>
      {historical && <Button ref={all} size="sm" variant="outline" disabled={!!busy} onClick={() => setConfirming(true)}>Use revision {version} again</Button>}
    </>;
  return <section aria-label="Revision changes" className="revision-changes">
    {historical ? <><h2>From revision {version} to the latest, revision {latestVersion}</h2>{body}</>
      : <details onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}><summary>What changed in revision {version}</summary><div className="space-y-3">{body}</div></details>}
    {changes && <ConfirmDialog open={confirming} onOpenChange={setConfirming} tone="primary" title={`Use revision ${version} again?`} confirmLabel={`Save as revision ${latestVersion + 1}`} busyLabel="Saving…" returnFocus={() => all.current} onConfirm={() => restore()}
      description={`The dataset gets the ${plural(revision.cases.length, "case")} of revision ${version}. ${changes.added.length ? `${plural(changes.added.length, "case")} added since will not be in it. ` : ""}Every revision stays, so you can go back.`} />}
  </section>;
}
