import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { EVALUATION_LIMITS } from "../../../../src/evaluations/protocol";
import { evaluationsApi, type DatasetRevision } from "../../api/evaluations";
import type { ReviewCheck } from "../../api/run-review";
import { useRuns } from "../../hooks/use-runs";
import { agentOf, datasetToOffer, rememberDataset, savedDraft } from "../evaluations/case-save";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";

const { MAX_CASES, MAX_RULES, MAX_NAME } = EVALUATION_LIMITS, NEW = "";

interface Saved { datasetId: string; datasetName: string; version: number; caseId: string; existed: boolean }
/** A run gets one case, and each finding adds a check to it. The same check is never added twice. */
async function save({ check, runId, datasetId, datasetName, caseName }: { check: ReviewCheck; runId: string; datasetId: string; datasetName: string; caseName: string }): Promise<Saved> {
  const revision = datasetId === NEW ? await evaluationsApi.createDataset(datasetName) : await evaluationsApi.revision(datasetId);
  const cases = revision.cases.map(savedDraft), own = cases.find(item => item.sourceRunId === runId), has = (rule: unknown) => own?.rules.some(other => JSON.stringify(other) === JSON.stringify(rule));
  const rules = check.rules.filter(rule => !has(rule));
  const result = (saved: DatasetRevision, existed: boolean): Saved => ({ datasetId: saved.datasetId, datasetName: saved.datasetName, version: saved.version, existed, caseId: saved.cases.find(item => item.sourceRunId === runId)!.id });
  if (own && !rules.length) return result(revision, true);
  if (own && own.rules.length + rules.length > MAX_RULES) throw new Error(`The case for this run already has ${own.rules.length} checks. A case holds ${MAX_RULES}.`);
  if (!own && cases.length >= MAX_CASES) throw new Error(`${revision.datasetName} already has ${MAX_CASES} cases, the most a dataset can hold. Choose another one.`);
  if (own) own.rules = [...own.rules, ...rules]; else cases.push({ name: caseName, sourceRunId: runId, tags: [], rules });
  return result(await evaluationsApi.saveRevision(revision.datasetId, revision.version, cases), false);
}

export function CreateCheck({ check, runId, title, onClose, onLeave, newTab, note }: { newTab: boolean; /** The finding is a note and no problem. */ note: boolean; check: ReviewCheck; runId: string; title: string; onClose: () => void; onLeave: () => void }) {
  const client = useQueryClient(), datasets = useQuery({ queryKey: ["evaluation-datasets"], queryFn: evaluationsApi.datasets });
  const [chosen, setChosen] = useState<string | null>(null), [typedName, setDatasetName] = useState<string | null>(null), [caseName, setCaseName] = useState(title.slice(0, MAX_NAME));
  const runs = useRuns(), run = runs.data?.find(item => item.id === runId), agent = run ? agentOf(run) : "", list = datasets.data ?? [];
  const target = chosen ?? datasetToOffer(agent, list, [...new Set(runs.data?.map(agentOf))]) ?? NEW, datasetName = typedName ?? (agent ? `${agent} cases`.slice(0, MAX_NAME) : "Problems from reviewed runs");
  const datasetId = useId(), newId = useId(), caseId = useId(), first = useRef<HTMLSelectElement>(null), done = useRef<HTMLParagraphElement>(null);
  const saving = useMutation({
    mutationFn: save,
    onSuccess: saved => {
      if (agent) rememberDataset(agent, saved.datasetId);
      void client.invalidateQueries({ queryKey: ["evaluation-datasets"] });
      void client.invalidateQueries({ queryKey: ["evaluations"] });
    },
  });
  const existing = useQuery({ queryKey: ["run-review", "case", target, runId], enabled: target !== NEW, queryFn: async () => (await evaluationsApi.revision(target)).cases.find(item => item.sourceRunId === runId)?.name ?? null });
  const own = target === NEW ? null : existing.data ?? null;
  const loaded = !datasets.isLoading && !runs.isLoading;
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
    <p className="run-review-meta">{check.usesJudge ? "A model decides this check each time it runs, which costs money." : `${note ? "This run fails it, so every run where this happens fails it." : `This run fails it, so it catches ${check.limit ? "this mistake" : "the same problem"} again.`}${check.limit ? ` ${check.limit}` : ""}`}</p>
    {!loaded ? <p role="status" className="run-review-muted">Loading datasets…</p> : <>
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
      <Button type="submit" size="sm" variant="primary" loading={saving.isPending} disabled={!loaded || target !== NEW && existing.isLoading || !caseName.trim() || target === NEW && !datasetName.trim()}>Save check</Button>
      <Button type="button" size="sm" variant="ghost" disabled={saving.isPending} onClick={onClose}>Cancel</Button>
    </div>
  </form>;
}
