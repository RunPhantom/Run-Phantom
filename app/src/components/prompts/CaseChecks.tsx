import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { judgeNotRun } from "../../../../src/evaluations/checks";
import { evaluationsApi, type Rule, type RuleResult, type Status } from "../../api/evaluations";
import { checkSentence, explainCheck } from "../evaluations/check-text";
import { Button } from "../ui/button";
import { Field, Select } from "../ui/input";
import { Verdict } from "./Verdict";
import "./prompt-runs.css";

export interface CheckedAnswer { title: string; status: Status; checks: RuleResult[] }
export const checksVerdict = (checks: readonly RuleResult[]): Status => checks.some(check => check.status === "fail") ? "fail" : checks.length && checks.every(check => check.status === "pass") ? "pass" : "inconclusive";
/** New answers bring a new panel. The case stays, because people change a prompt and check it again. */
let remembered = { datasetId: "", caseId: "" };
/** Applies the checks of one saved case to answers that are on screen. The result is worked out when asked for and never saved. */
export function CaseChecks({ apply }: { apply: (rules: Rule[]) => Promise<CheckedAnswer[]> }) {
  const id = useId(), [{ datasetId, caseId }, select] = useState(remembered);
  const choose = (next: typeof remembered) => { remembered = next; select(next); };
  const datasets = useQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets });
  const usable = (datasets.data ?? []).filter(item => item.caseCount > 0), chosen = usable.find(item => item.id === datasetId) ?? usable[0];
  const revision = useQuery({ queryKey: ["evaluations", "revision", chosen?.id, chosen?.latestVersion], queryFn: () => evaluationsApi.revision(chosen!.id, chosen!.latestVersion), enabled: !!chosen });
  const cases = revision.data?.cases ?? [], item = cases.find(entry => entry.id === caseId) ?? cases[0], rules = item?.rules ?? [];
  const gone = !!datasetId && !!chosen && chosen.id !== datasetId ? "The dataset" : !!caseId && !!item && item.id !== caseId ? "The case" : null;
  const checked = useMutation({ mutationFn: (selected: { caseId: string; rules: Rule[] }) => apply(selected.rules) });
  const current = checked.variables?.caseId === item?.id ? checked.data : undefined, labels = checked.variables?.rules ?? [];
  return <section className="prompt-checks" aria-labelledby={`${id}-title`}>
    <header><h3 id={`${id}-title`}>Apply checks</h3><p>Use the checks of a saved case on {current && current.length > 1 ? "these answers" : "the answers above"}. Nothing is saved and no model is called.</p></header>
    {datasets.isPending ? <p role="status" className="prompt-muted">Loading datasets…</p>
      : datasets.isError ? <p role="alert" className="prompt-notice" data-tone="danger">Could not load your datasets. {datasets.error.message}</p>
      : !chosen ? <p className="prompt-muted">You have no saved cases yet. <Link to="/evaluations/datasets">Create a dataset</Link> with at least one check, then come back.</p>
      : <>
        <div className="prompt-form-row">
          <Field label="Dataset" htmlFor={`${id}-dataset`}><Select id={`${id}-dataset`} value={chosen.id} onChange={event => choose({ datasetId: event.target.value, caseId: "" })}>{usable.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</Select></Field>
          <Field label="Case" htmlFor={`${id}-case`}><Select id={`${id}-case`} value={item?.id ?? ""} disabled={!item} onChange={event => choose({ datasetId: chosen.id, caseId: event.target.value })}>{cases.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</Select></Field>
        </div>
        {gone && <p role="status" className="prompt-notice" data-tone="warning">{gone} that you used before is gone, so another one is shown.</p>}
        {revision.isError && <p role="alert" className="prompt-notice" data-tone="danger">Could not load the cases. {revision.error.message}</p>}
        {!!rules.length && <ul className="prompt-check-list" aria-label="Checks of this case">{rules.map((rule, index) => <li key={index}>{checkSentence(rule)}</li>)}</ul>}
        <div className="prompt-actions"><Button size="lg" variant="outline" loading={checked.isPending} disabled={!item} onClick={() => { choose({ datasetId: chosen.id, caseId: item.id }); checked.mutate({ caseId: item.id, rules }); }}>Apply {rules.length === 1 ? "1 check" : `${rules.length} checks`}</Button></div>
        {checked.isError && <p role="alert" className="prompt-notice" data-tone="danger">The checks could not be applied. {checked.error.message}</p>}
        <div aria-live="polite">{current && <div className="prompt-checked">{current.map((answer, column) => <article key={column} aria-label={`Checks for ${answer.title}`}>
          <header><h4>{answer.title}</h4><Verdict status={answer.status} /></header>
          <ul>{answer.checks.map((check, index) => <li key={index}><Verdict status={check.status} /><div><strong>{checkSentence(labels[index])}</strong><p>{labels[index].kind === "rubric" ? judgeNotRun(labels[index]) : explainCheck(labels[index], check)}</p></div></li>)}</ul>
        </article>)}</div>}</div>
      </>}
  </section>;
}
