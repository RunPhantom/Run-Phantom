import { useEffect, useId, useRef, useState } from "react";
import { Link, NavigationType, useLocation, useNavigationType, useSearchParams } from "react-router-dom";
import { Plus, Search } from "lucide-react";
import { EVALUATION_LIMITS as L, type DatasetRevision } from "../../../../src/evaluations/protocol";
import { useRegisterShortcuts } from "../../shell/commands";
import { plural } from "../../utils/helpers";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Input, Select } from "../ui/input";
import { checksSummary, filterCases, firstLine, saveBulkEdit, type BulkEdit } from "./dataset-cases";
import { Field } from "./field";

export function DatasetCases({ revision, readOnly, caseHref, addHref, importHref, onSaved }: {
  revision: DatasetRevision; readOnly: boolean; caseHref: (caseId: string) => string; addHref: string; importHref: string; onSaved: (revision: DatasetRevision, message: string) => void;
}) {
  // The address follows the filters a moment later. Reading them back from it would lose what someone changes meanwhile.
  const [params, setParams] = useSearchParams(), linkedQuery = params.get("q") ?? "", linkedTag = params.get("tag") ?? "";
  const [{ query, tag }, setFilters] = useState({ query: linkedQuery, tag: linkedTag }), written = useRef<string | null>(null), { key: visit } = useLocation(), arrival = useNavigationType();
  useEffect(() => {
    // Filters only ever replace the address. Going back, forward or to another revision brings filters of its own.
    if (written.current === null || arrival !== NavigationType.Replace) { written.current = null; setFilters({ query: linkedQuery, tag: linkedTag }); }
    else if (written.current === `${linkedQuery}\n${linkedTag}`) written.current = null;
    // A change that was undone at once ends at the same address, so only the visit tells that it has arrived.
  }, [linkedQuery, linkedTag, visit, arrival]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set()), [edit, setEdit] = useState<BulkEdit | null>(null);
  const list = useRef<HTMLUListElement>(null), field = useId();
  const { cases, version } = revision, tags = [...new Set(cases.flatMap(item => item.tags))].sort((a, b) => a.localeCompare(b)), shown = filterCases(cases, query, tag);
  // A filter hides rows, and nobody should delete what they cannot see.
  const chosen = shown.filter(item => selected.has(item.id)), chosenTags = [...new Set(chosen.flatMap(item => item.tags))].sort((a, b) => a.localeCompare(b));
  const filter = (change: { query?: string; tag?: string }) => {
    const next = { query, tag, ...change };
    setFilters(next);
    written.current = `${next.query}\n${next.tag}`;
    setParams(previous => {
      const search = new URLSearchParams(previous);
      for (const [key, value] of [["q", next.query], ["tag", next.tag]]) if (value) search.set(key, value); else search.delete(key);
      return search;
    }, { replace: true, preventScrollReset: true, state: { keepControlFocus: true } });
  };
  const toggle = (id: string) => setSelected(previous => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next; });
  const links = () => [...list.current?.querySelectorAll<HTMLElement>("[data-case-link]") ?? []], focused = () => links().findIndex(link => link.closest("li")?.contains(document.activeElement));
  const move = (by: number) => { const all = links(), at = focused(); all[at < 0 ? by > 0 ? 0 : all.length - 1 : Math.min(Math.max(at + by, 0), all.length - 1)]?.focus(); };
  useRegisterShortcuts([
    { id: "dataset:next", keys: "j", scope: "Dataset", description: "Next case", when: () => !!list.current, handler: () => move(1) },
    { id: "dataset:previous", keys: "k", scope: "Dataset", description: "Previous case", when: () => !!list.current, handler: () => move(-1) },
    { id: "dataset:select", keys: "x", scope: "Dataset", description: "Select or clear the case", when: () => !readOnly && focused() >= 0, handler: () => { const id = links()[focused()]?.dataset.caseLink; if (id) toggle(id); } },
  ], []);

  if (!cases.length) return <section aria-label="Dataset cases" className="dataset-cases-empty"><h2>No cases yet</h2>
    <p>A case holds one input and the checks that a good run must pass. Start from a run that went wrong, so the same mistake is caught next time.</p>
    {readOnly ? <p className="evaluation-meta">This is an older revision. Choose the latest one to add cases.</p>
      : <div className="flex flex-wrap gap-2"><Button asChild><Link to={addHref}><Plus aria-hidden="true" />Add a case</Link></Button><Button asChild variant="outline"><Link to="/runs">Choose a run</Link></Button><Button asChild variant="outline"><Link to={importHref}>Import cases</Link></Button></div>}</section>;

  const full = cases.length >= L.MAX_CASES, all = shown.length > 0 && chosen.length === shown.length;
  return <section aria-label="Dataset cases" className="dataset-cases">
    <div className="dataset-cases-bar">
      <label className="dataset-search"><Search aria-hidden="true" /><span className="sr-only">Search cases</span><Input type="search" value={query} placeholder="Search cases" onChange={event => filter({ query: event.target.value })} /></label>
      {(tags.length > 0 || tag) && <Select aria-label="Tag" className="dataset-tag" value={tag} onChange={event => filter({ tag: event.target.value })}><option value="">All tags</option>{tag && !tags.includes(tag) && <option value={tag}>{tag}</option>}{tags.map(item => <option key={item} value={item}>{item}</option>)}</Select>}
      <span className="evaluation-meta" role="status">{query || tag ? `${shown.length} of ${plural(cases.length, "case")}` : `${plural(cases.length, "case")} of ${L.MAX_CASES}`}</span>
      {!readOnly && (full ? <span className="evaluation-meta dataset-add">This dataset has {L.MAX_CASES} cases, the maximum.</span> : <div className="dataset-add flex flex-wrap gap-2"><Button asChild variant="outline"><Link to={importHref}>Import cases</Link></Button><Button asChild variant="outline"><Link to={addHref}><Plus aria-hidden="true" />Add case</Link></Button></div>)}
    </div>
    {!readOnly && <div className="dataset-bulk" data-active={chosen.length > 0 || undefined}>
      <label className="check-toggle"><input type="checkbox" checked={all} ref={node => { if (node) node.indeterminate = chosen.length > 0 && !all; }} onChange={() => setSelected(all ? new Set() : new Set(shown.map(item => item.id)))} />{chosen.length ? `${chosen.length} selected` : "Select all"}</label>
      {!!chosen.length && <div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" onClick={() => setEdit({ kind: "addTag", tag: "" })}>Add tag</Button>
        {!!chosenTags.length && <Button variant="outline" size="sm" onClick={() => setEdit({ kind: "removeTag", tag: chosenTags[0] })}>Remove tag</Button>}
        <Button variant="destructive-outline" size="sm" onClick={() => setEdit({ kind: "delete" })}>Delete</Button></div>}</div>}
    {!shown.length ? <div className="evaluation-empty"><p>No cases match these filters.</p><Button variant="outline" onClick={() => filter({ query: "", tag: "" })}>Clear filters</Button></div>
      : <ul ref={list} className="dataset-rows" aria-label="Cases">{shown.map(item => <li key={item.id} data-selected={selected.has(item.id) || undefined}>
        {!readOnly && <input type="checkbox" aria-label={`Select ${item.name}`} checked={selected.has(item.id)} onChange={() => toggle(item.id)} />}
        <Link className="dataset-row-link" data-case-link={item.id} to={caseHref(item.id)}><strong>{item.name}</strong><span>{firstLine(item.input)}</span></Link>
        <span className="dataset-row-checks">{checksSummary(item.rules)}</span>
        <span className="dataset-row-tags">{item.tags.map((name, index) => <Badge key={index} tone="outline">{name}</Badge>)}</span></li>)}</ul>}
    <ConfirmDialog open={!!edit} onOpenChange={open => { if (!open) setEdit(null); }} tone={edit?.kind === "delete" ? "danger" : "primary"} confirmLabel={`Save as revision ${version + 1}`} busyLabel="Saving…"
      title={edit?.kind === "delete" ? `Delete ${plural(chosen.length, "case")}?` : edit?.kind === "addTag" ? `Add a tag to ${plural(chosen.length, "case")}` : `Remove a tag from ${plural(chosen.length, "case")}`}
      description={edit?.kind === "delete" ? "They stay in earlier revisions and in finished experiments." : "The change is saved as one new revision."}
      onConfirm={async () => {
        if (!edit) return;
        const change = edit.kind === "delete" ? edit : { ...edit, tag: edit.tag.trim() };
        if (change.kind !== "delete" && !change.tag) throw new Error("Enter a tag.");
        if (change.kind === "addTag" && change.tag.includes(",")) throw new Error("Add one tag at a time. A tag cannot contain a comma.");
        const next = await saveBulkEdit(revision.datasetId, new Set(chosen.map(item => item.id)), change);
        setSelected(new Set());
        onSaved(next, change.kind === "delete" ? `Deleted ${plural(chosen.length, "case")}. Saved as revision ${next.version}.` : `Saved ${plural(chosen.length, "case")} as revision ${next.version}.`);
      }}>
      {edit && edit.kind !== "delete" && <div className="mt-4">{edit.kind === "addTag" ? <Field label="Tag"><Input list={field} value={edit.tag} maxLength={64} onChange={event => setEdit({ kind: "addTag", tag: event.target.value })} /><datalist id={field}>{tags.map(item => <option key={item} value={item} />)}</datalist></Field>
        : <Field label="Tag"><Select value={edit.tag} onChange={event => setEdit({ kind: "removeTag", tag: event.target.value })}>{chosenTags.map(item => <option key={item} value={item}>{item}</option>)}</Select></Field>}</div>}
      {edit?.kind === "delete" && <ul className="mt-4 max-h-40 list-disc space-y-1 overflow-auto pl-5 text-13">{chosen.map(item => <li key={item.id}>{item.name}</li>)}</ul>}
    </ConfirmDialog>
  </section>;
}
