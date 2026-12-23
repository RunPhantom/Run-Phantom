import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { evaluationsApi, type DatasetCaseDraft, type DatasetRevision } from "../../api/evaluations";
import type { ReviewCheck } from "../../api/run-review";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";

const NEW = "", MAX_CASES = 50, MAX_RULES = 8, MAX_NAME = 128, LAST = "runphantom:run-review-dataset";
const remembered = () => { try { return localStorage.getItem(LAST) ?? NEW; } catch { return NEW; } };
const remember = (id: string) => { try { localStorage.setItem(LAST, id); } catch { /* The choice is only a convenience. */ } };

/** Every field of a saved case goes back unchanged, so adding one check never alters another case. */
const draftOf = ({ id, name, input, sourceRunId, sourceSpanId, tags, rules, key, expectedAnswer }: DatasetRevision["cases"][number]): DatasetCaseDraft => ({
  id, name, tags, rules, ...(input === null ? {} : { input }), ...(sourceRunId ? { sourceRunId } : {}), ...(sourceSpanId ? { sourceSpanId } : {}), ...(key === undefined ? {} : { key }), ...(expectedAnswer === undefined ? {} : { expectedAnswer }),
});

interface Saved { datasetId: string; datasetName: string; version: number; caseId: string; existed: boolean }
/** A run gets one case, and each finding adds a check to it. The same check is never added twice. */
async function save({ check, runId, datasetId, datasetName, caseName }: { check: ReviewCheck; runId: string; datasetId: string; datasetName: string; caseName: string }): Promise<Saved> {
  const revision = datasetId === NEW ? await evaluationsApi.createDataset(datasetName) : await evaluationsApi.revision(datasetId);
  const cases = revision.cases.map(draftOf), own = cases.find(item => item.sourceRunId === runId), has = (rule: unknown) => own?.rules.some(other => JSON.stringify(other) === JSON.stringify(rule));
  const rules = check.rules.filter(rule => !has(rule));
  const result = (saved: DatasetRevision, existed: boolean): Saved => ({ datasetId: saved.datasetId, datasetName: saved.datasetName, version: saved.version, existed, caseId: saved.cases.find(item => item.sourceRunId === runId)!.id });
  if (own && !rules.length) return result(revision, true);
  if (own && own.rules.length + rules.length > MAX_RULES) throw new Error(`The case for this run already has ${own.rules.length} checks. A case holds ${MAX_RULES}.`);
  if (!own && cases.length >= MAX_CASES) throw new Error(`${revision.datasetName} already has ${MAX_CASES} cases, the most a dataset can hold. Choose another one.`);
  if (own) own.rules = [...own.rules, ...rules]; else cases.push({ name: caseName, sourceRunId: runId, tags: [], rules });
  return result(await evaluationsApi.saveRevision(revision.datasetId, revision.version, cases), false);
}

/** Escape puts the form away. The panel around it hears the key first and would close with everything that was typed. */
export const keepWhileEditing = (event: { preventDefault: () => void }) => { if (document.activeElement?.closest("form.run-review-create")) event.preventDefault(); };

export function CreateCheck({ check, runId, title, onClose, onLeave, newTab }: { newTab: boolean; check: ReviewCheck; runId: string; title: string; onClose: () => void; onLeave: () => void }) {
  const client = useQueryClient(), datasets = useQuery({ queryKey: ["evaluation-datasets"], queryFn: evaluationsApi.datasets });
  const [chosen, setChosen] = useState<string | null>(null), [datasetName, setDatasetName] = useState("Problems from reviewed runs"), [caseName, setCaseName] = useState(title.slice(0, MAX_NAME));
  const list = datasets.data ?? [], last = remembered(), target = chosen ?? (list.some(item => item.id === last) ? last : list[0]?.id ?? NEW);
  const datasetId = useId(), newId = useId(), caseId = useId(), first = useRef<HTMLSelectElement>(null), done = useRef<HTMLParagraphElement>(null);
  const saving = useMutation({
    mutationFn: save,
    onSuccess: saved => {
      remember(saved.datasetId);
      void client.invalidateQueries({ queryKey: ["evaluation-datasets"] });
      void client.invalidateQueries({ queryKey: ["evaluations"] });
    },
  });
  const existing = useQuery({ queryKey: ["run-review", "case", target, runId], enabled: target !== NEW, queryFn: async () => (await evaluationsApi.revision(target)).cases.find(item => item.sourceRunId === runId)?.name ?? null });
  const own = target === NEW ? null : existing.data ?? null;
  const loaded = !datasets.isLoading;
  useEffect(() => { if (loaded) first.current?.focus(); }, [loaded]);
  useEffect(() => { if (saving.isSuccess) done.current?.focus(); }, [saving.isSuccess]);

  if (saving.data) {
    const { datasetId: id, datasetName: name, version, caseId: saved, existed } = saving.data;
    return <div className="run-review-create"><p ref={done} tabIndex={-1} role="status">{existed ? `${name} already has this check.` : `Saved in ${name}, revision ${version}.`} <Link to={`/evaluations/datasets/${encodeURIComponent(id)}/cases/${encodeURIComponent(saved)}`} {...(newTab ? { target: "_blank", rel: "noreferrer" } : { onClick: onLeave })}>Open the case</Link></p></div>;
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!saving.isPending) saving.mutate({ check, runId, datasetId: target, datasetName: datasetName.trim(), caseName: caseName.trim() });
  };
  return <form className="run-review-create" aria-label={`Create a check: ${title}`} onSubmit={submit}
    onKeyDown={event => { if (event.key === "Escape" && !saving.isPending) { event.stopPropagation(); event.preventDefault(); onClose(); } }}>
    <p><strong>{check.sentence}</strong></p>
    <p className="run-review-meta">{check.usesJudge ? "A model decides this check each time it runs, which costs money." : `This run fails it, so it catches ${check.limit ? "this mistake" : "the same problem"} again.${check.limit ? ` ${check.limit}` : ""}`}</p>
    {datasets.isLoading ? <p role="status" className="run-review-muted">Loading datasets…</p> : <>
      <label htmlFor={datasetId}>Dataset</label>
      <Select id={datasetId} ref={first} value={target} disabled={saving.isPending} onChange={event => setChosen(event.target.value)}>
        {list.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}<option value={NEW}>New dataset</option></Select>
      {datasets.isError && <p role="alert" className="run-review-error">Your datasets could not be loaded. You can still make a new one.</p>}
      {target === NEW && <><label htmlFor={newId}>Name of the new dataset</label><Input id={newId} value={datasetName} maxLength={MAX_NAME} required disabled={saving.isPending} onChange={event => setDatasetName(event.target.value)} /></>}
      {own !== null ? <p className="run-review-muted">This run already has a case there. The check is added to <strong>{own}</strong>.</p>
        : <><label htmlFor={caseId}>Name of the case</label><Input id={caseId} value={caseName} maxLength={MAX_NAME} required disabled={saving.isPending} onChange={event => setCaseName(event.target.value)} /></>}
    </>}
    {saving.isError && <p role="alert" className="run-review-error">{saving.error.message || "The check was not saved."}</p>}
    <div className="run-review-actions">
      <Button type="submit" size="sm" variant="primary" loading={saving.isPending} disabled={datasets.isLoading || target !== NEW && existing.isLoading || !caseName.trim() || target === NEW && !datasetName.trim()}>Save check</Button>
      <Button type="button" size="sm" variant="ghost" disabled={saving.isPending} onClick={onClose}>Cancel</Button>
    </div>
  </form>;
}
