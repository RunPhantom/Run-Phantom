import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { evaluationsApi, type Status } from "../../api/evaluations";
import { judgesApi, type JudgeAgreement, type JudgeTrial, type RubricRule } from "../../api/evaluations-b";
import { ApiError } from "../../api/request";
import { DisabledReason } from "../../components/evaluations/field";
import { CannotPass, ConsentFields, MissingPrompts, type JudgeAllowance } from "../../components/evaluations/JudgeConsentPanel";
import { ceilUsd, sentText, usd } from "../../components/evaluations/judge-text";
import { buildRubric, newRubricDraft, RubricForm, rubricLabel, type RubricDraft } from "../../components/evaluations/rule-forms/rubric";
import { judgeInputs } from "../../../../src/evaluations/judge-request";
import { evaluatorVersion } from "../../../../src/evaluations/evaluator-versions";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { ago, plural } from "../../utils/helpers";
import { EvaluationAlert, RefreshButton, useExperiments, useRefreshEvaluations } from "./data";
import { experimentPath, EXPERIMENTS_PATH, isExperimentId, JUDGE_TRIALS_PATH } from "./legacy-path";
import { useMounted } from "../../hooks/use-mounted";
import { useEvaluationWorkspace, WorkspaceNotice } from "./workspace";

const MAX_EXPERIMENTS = 20, MAX_CASES = 50;
const SKIPPED = { notReviewed: "without a human review", severalChecks: "with more than one check, because a review covers the whole case", evidenceUnavailable: "without the evidence this rubric needs", inputMismatch: "whose input differs from the run" } as const;
const VERDICTS: Record<Status, string> = { pass: "Passed", fail: "Failed", inconclusive: "Could not check" };
const STATES = { running: "Running", completed: "Completed", cancelled: "Stopped", interrupted: "Interrupted by a restart" } as const;

/** The value once it has stopped changing, so that typing does not ask for a preview per key. */
function useSettled<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => { const timer = setTimeout(() => setSettled(value), delay); return () => clearTimeout(timer); }, [value, delay]);
  return settled;
}

export function JudgeTrialPage() {
  const { trialId } = useParams();
  return trialId ? <TrialResult key={trialId} trialId={trialId} /> : <NewTrial />;
}

function NewTrial() {
  const [params, setParams] = useSearchParams(), navigate = useNavigate(), workspace = useEvaluationWorkspace(), mounted = useMounted(), queryClient = useQueryClient();
  const experiments = useExperiments(), refresh = useRefreshEvaluations(), reasonId = useId();
  const trials = useQuery({ queryKey: ["evaluations", "judge-trials"], queryFn: ({ signal }) => judgesApi.trials(signal) });
  const completed = useMemo(() => (experiments.data ?? []).filter(item => item.status === "completed"), [experiments.data]);
  const chosen = useMemo(() => [...new Set((params.get("experiments") ?? "").split(",").filter(isExperimentId))].slice(0, MAX_EXPERIMENTS), [params]);
  const [edited, setEdited] = useState<RubricDraft | null>(null), [allowance, setAllowance] = useState<{ key: string; value: JudgeAllowance } | null>(null);
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState<{ message: string; key: string } | null>(null);
  const operation = useRef<{ key: string; id: string } | null>(null);
  const first = useQuery({ queryKey: ["evaluations", "experiment", chosen[0]], queryFn: ({ signal }) => evaluationsApi.experiment(chosen[0], signal), enabled: !!chosen[0], retry: false });
  const judged = first.data?.results.find(result => result.case.rules.length === 1 && result.case.rules[0].kind === "rubric");
  const saved = judged?.case.rules[0] as RubricRule | undefined;
  const starting = useMemo<RubricDraft>(() => { if (!saved) return newRubricDraft(); const { kind: _kind, ...rest } = saved; return { ...rest, threshold: String(saved.threshold) }; }, [saved]);
  const draft = edited ?? starting;
  const { rule, problem } = useMemo((): { rule: RubricRule | null; problem: string } => {
    try { return { rule: buildRubric(draft), problem: "" }; } catch (cause) { return { rule: null, problem: cause instanceof Error ? cause.message : "Complete the rubric." }; }
  }, [draft]);
  const selection = useMemo(() => rule && chosen.length ? { rule, experimentIds: chosen } : null, [rule, chosen]);
  const settled = useSettled(selection, 400), key = JSON.stringify(settled);
  const preview = useQuery({ queryKey: ["evaluations", "judge-trial-preview", key], queryFn: ({ signal }) => judgesApi.previewTrial(settled!, signal), enabled: !!settled, retry: false, gcTime: 0 });
  const current = settled === selection, data = current ? preview.data : undefined;
  // New reviews change the cases without changing the choices above, so permission belongs to exactly this answer.
  const consentKey = data ? JSON.stringify([key, data]) : "";
  const allowed = data && allowance?.key === consentKey ? allowance.value : null;
  const blocker = !chosen.length ? "Choose at least one experiment." : !rule ? problem : !data ? preview.isError ? "The cases could not be checked." : "Checking the reviewed cases…"
    : !data.eligible ? "None of these cases can be used." : data.eligible > MAX_CASES ? `A trial holds ${MAX_CASES} reviewed cases. Choose fewer experiments.` : data.blocked ? `${data.blocked}. Add a key in Settings.` : !allowed ? "Allow the judge calls before starting." : null;

  function choose(id: string, on: boolean) {
    const next = new URLSearchParams(params), ids = on ? [...chosen, id] : chosen.filter(item => item !== id);
    if (ids.length) next.set("experiments", ids.join(",")); else next.delete("experiments");
    setParams(next, { replace: true, preventScrollReset: true, state: { keepControlFocus: true } });
  }
  async function start() {
    if (blocker || busy || !settled || !allowed || !data) return;
    setBusy(true); setFailure(null);
    const { maxCalls, maxCostUsd } = allowed, request = { ...settled, selectionTag: data.selectionTag, judgeConsent: { maxCalls, maxCostUsd } }, requestKey = JSON.stringify(request);
    // A lost reply must not start the same paid work twice.
    if (operation.current?.key !== requestKey) operation.current = { key: requestKey, id: crypto.randomUUID() };
    try {
      const trial = await judgesApi.startTrial({ ...request, operationKey: operation.current.id });
      if (!workspace.isCurrent()) return;
      queryClient.setQueryData(["evaluations", "judge-trial", trial.id], trial);
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "judge-trials"] });
      if (mounted()) void navigate(`${JUDGE_TRIALS_PATH}/${encodeURIComponent(trial.id)}`);
    } catch (cause) {
      // Show the cases as they are now, and the message until they change again.
      const next = cause instanceof ApiError && cause.status === 409 ? (await preview.refetch()).data ?? data : data;
      if (!workspace.isCurrent()) return;
      setFailure({ message: cause instanceof Error ? cause.message : "The trial could not start.", key: JSON.stringify([key, next]) });
      setBusy(false);
    }
  }

  return <div className="evaluation-workspace">
    <PageHeader title="Try a rubric" className="evaluation-header" eyebrow={<Link to={EXPERIMENTS_PATH}>Experiments</Link>} actions={<RefreshButton disabled={experiments.isLoading} onRefresh={refresh} />} />
    <p className="evaluation-meta">Compare a changed judge check with the reviews that people wrote. Your datasets and saved results stay as they are.</p>
    <EvaluationAlert message={experiments.error?.message} onRefresh={refresh} />
    <WorkspaceNotice />
    {experiments.isLoading ? <p role="status" className="evaluation-meta">Loading experiments…</p>
      : !experiments.isLoadingError && !completed.length ? <div className="evaluation-empty"><p>Finish an experiment with a judge check and review some of its cases first.</p><Button asChild><Link to={EXPERIMENTS_PATH}>See experiments</Link></Button></div>
        : !!completed.length && <div className="judge-trial-grid">
          <section aria-labelledby="trial-rubric" className="evaluation-panel space-y-4">
            <h2 id="trial-rubric" className="text-sm font-semibold">Changed rubric</h2>
            {chosen[0] && first.isLoading ? <p role="status" className="evaluation-meta">Loading the rubric that was used…</p> : <>
              <p className="evaluation-meta">{saved ? `Starts from the check in ${first.data!.name}. Change it below.` : "Write the judge check that you want to try."}</p>
              <RubricForm draft={draft} onChange={setEdited} source={judged?.snapshot} expectedAnswer={judged?.case.expectedAnswer} />
              {edited && <Button type="button" size="sm" variant="ghost" onClick={() => setEdited(null)}>Undo all changes</Button>}
            </>}
          </section>
          <div className="space-y-6">
            <section aria-labelledby="trial-cases" className="evaluation-panel space-y-4">
              <h2 id="trial-cases" className="text-sm font-semibold">Reviewed cases</h2>
              <fieldset><legend className="rp-field-label mb-2">Take them from</legend><div className="judge-trial-experiments">{completed.map(item => <label key={item.id} className="judge-option">
                <input type="checkbox" checked={chosen.includes(item.id)} disabled={!chosen.includes(item.id) && chosen.length >= MAX_EXPERIMENTS} onChange={event => choose(item.id, event.target.checked)} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{item.name}<span className="block text-xs text-rp-ink-muted">{item.datasetName} · revision {item.datasetVersion} · {ago(item.createdAt)}</span></span></label>)}</div></fieldset>
              <div role="status" className="space-y-1 text-13">{data ? <><p className="font-medium">{plural(data.eligible, "reviewed case")} can be used</p>
                {data.skipped.map(({ reason, count }) => <p key={reason} className="text-rp-ink-muted">{plural(count, "case")} left out {SKIPPED[reason]}.</p>)}</> : <p className="text-rp-ink-muted">{chosen.length && rule && !preview.isError ? "Checking the reviewed cases…" : ""}</p>}</div>
              {preview.isError && current && <p role="alert" className="text-13 text-rp-danger">{preview.error.message}</p>}
              {data && rule && !data.blocked && data.eligible > 0 && data.eligible <= MAX_CASES && <div className="judge-consent">
                <p className="font-medium">{plural(data.calls, "judge call")}{rule.provider === "local" ? ", not priced" : data.estimatedCostUsd === null ? "" : `, at most ${usd(ceilUsd(data.estimatedCostUsd))}`}</p>
                <p className="text-xs text-rp-ink-muted">{rule.provider === "local" ? "Stays on this machine: " : "Sends "}{sentText(judgeInputs(rule, evaluatorVersion(rule)))}.</p>
                <CannotPass checks={data.cannotPass} />
                <MissingPrompts names={data.withoutSystemPrompt} />
                <ConsentFields key={consentKey} calls={data.calls} maximumCostUsd={data.estimatedCostUsd} targets={[{ provider: rule.provider, model: rule.model, sends: [] }]} onChange={value => { if (value) setFailure(null); setAllowance(value && { key: consentKey, value }); }} />
              </div>}
              {failure?.key === consentKey && <p role="alert" className="text-13 text-rp-danger">{failure.message}</p>}
              <div className="space-y-2"><Button loading={busy} disabled={!!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={() => void start()}>{data?.eligible ? `Judge ${plural(data.eligible, "case")}` : "Start trial"}</Button><DisabledReason id={reasonId} reason={!busy && blocker} /></div>
            </section>
          </div>
        </div>}
    {trials.isError ? <p role="alert" className="text-13 text-rp-danger">Earlier trials could not be loaded. {trials.error.message}</p> : !!trials.data?.length && <section aria-labelledby="trial-history" className="evaluation-panel mt-6 space-y-3">
      <h2 id="trial-history" className="text-sm font-semibold">Earlier trials</h2>
      <ul className="divide-y divide-rp-line-muted text-13">{trials.data.map(trial => <li key={trial.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
        <Link className="min-w-0 [overflow-wrap:anywhere]" to={`${JUDGE_TRIALS_PATH}/${encodeURIComponent(trial.id)}`}>{rubricLabel(trial.rule)}</Link>
        <span className="text-rp-ink-muted">{STATES[trial.status]} · agreed on {trial.before.agree} before, {trial.after.agree} after, of {trial.after.compared} · {ago(trial.createdAt)}</span></li>)}</ul>
    </section>}
  </div>;
}

const ROWS: ReadonlyArray<[keyof JudgeAgreement, string]> = [["agree", "Agrees with the review"], ["falsePass", "Wrong passes"], ["falseFail", "Wrong fails"], ["inconclusive", "Could not check"]];

function TrialResult({ trialId }: { trialId: string }) {
  const refresh = useRefreshEvaluations(), queryClient = useQueryClient(), [stopping, setStopping] = useState(false), [error, setError] = useState("");
  const query = useQuery({ queryKey: ["evaluations", "judge-trial", trialId], queryFn: ({ signal }) => judgesApi.trial(trialId, signal),
    retry: (failures, cause) => failures < 1 && !(cause instanceof ApiError && cause.status === 404), refetchInterval: ({ state }) => state.data?.status === "running" ? 1000 : false });
  const trial: JudgeTrial | undefined = query.data, missing = query.error instanceof ApiError && query.error.status === 404;
  const waiting = trial?.cases.filter(item => item.reason === "Not judged yet").length ?? 0, running = trial?.status === "running";
  async function stop() {
    setStopping(true); setError("");
    try { queryClient.setQueryData(["evaluations", "judge-trial", trialId], await judgesApi.cancelTrial(trialId)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The trial could not be stopped."); } finally { setStopping(false); }
  }
  const again = trial && `${JUDGE_TRIALS_PATH}?${new URLSearchParams({ experiments: [...new Set(trial.cases.map(item => item.experimentId))].join(",") })}`;
  return <div className="evaluation-workspace">
    <PageHeader title="Rubric trial" className="evaluation-header" eyebrow={<Link to={JUDGE_TRIALS_PATH}>Try a rubric</Link>}
      actions={trial && (running ? <Button variant="outline" loading={stopping} onClick={() => void stop()}>Stop</Button> : <Button asChild variant="outline"><Link to={again!}>Try another change</Link></Button>)} />
    {missing ? <div role="alert" className="evaluation-alert"><span>This trial was deleted or never existed on this machine.</span><Link to={JUDGE_TRIALS_PATH}>See all trials</Link></div>
      : query.isError ? <EvaluationAlert message={query.error.message} onRefresh={refresh} /> : !trial && <p role="status" className="evaluation-meta">Loading the trial…</p>}
    {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
    {trial && !missing && <div className="space-y-6">
      <section aria-label="Before and after" className="evaluation-panel space-y-4">
        <p role="status" className="text-13 font-medium">{running ? `${trial.cases.length - waiting} of ${plural(trial.cases.length, "case")} judged` : `${STATES[trial.status]}. ${plural(trial.cases.length, "reviewed case")}.`}</p>
        <table className="judge-table"><thead><tr><th scope="col"><span className="sr-only">Result</span></th><th scope="col">Saved check</th><th scope="col">Changed rubric</th></tr></thead>
          <tbody>{ROWS.map(([name, label]) => <tr key={name}><th scope="row">{label}</th><td data-number data-wrong={name.startsWith("false") && trial.before[name] > 0}>{trial.before[name]}</td>
            <td data-number data-wrong={name.startsWith("false") && trial.after[name] > 0}>{name === "inconclusive" ? trial.after[name] - (running ? waiting : 0) : trial.after[name]}{name === "inconclusive" && running && waiting ? ` · ${waiting} waiting` : ""}</td></tr>)}</tbody></table>
        <p className="evaluation-meta">These are the cases you tuned on, so expect a little worse on new ones. The trial changed nothing in your dataset. To keep the rubric, edit the check of a case and save a new revision.</p>
        <p className="evaluation-meta">{rubricLabel(trial.rule)}{trial.rule.provider === "local" ? ". Not priced." : `. Cost ${trial.costUsd === null ? "not reported" : usd(trial.costUsd)}${trial.costUnknownCalls ? `, and ${plural(trial.costUnknownCalls, "call")} without a reported cost` : ""}.`}</p>
        {trial.rule.requirements && <ol className="list-decimal space-y-1 pl-5 text-13">{trial.rule.requirements.map(item => <li key={item.id} className="[overflow-wrap:anywhere]">{item.text}</li>)}</ol>}
      </section>
      <section aria-labelledby="trial-rows" className="evaluation-panel space-y-3"><h2 id="trial-rows" className="text-sm font-semibold">Cases</h2>
        <div className="judge-table-scroll" role="region" aria-labelledby="trial-rows" tabIndex={0}><table className="judge-table judge-trial-cases"><thead><tr><th scope="col">Case</th><th scope="col">Review</th><th scope="col">Saved check</th><th scope="col">Changed rubric</th><th scope="col">Why</th></tr></thead>
          <tbody>{trial.cases.map(item => { const open = running && item.reason === "Not judged yet"; return <tr key={`${item.experimentId}:${item.caseId}`}><th scope="row"><Link to={experimentPath(item.experimentId, item.caseId)}>{item.caseName}</Link></th><td>{VERDICTS[item.human]}</td>
            <td data-wrong={item.before !== "inconclusive" && item.before !== item.human}>{VERDICTS[item.before]}</td><td data-wrong={!open && item.after !== "inconclusive" && item.after !== item.human}>{open ? "Waiting" : VERDICTS[item.after]}</td><td>{open ? "" : item.reason}</td></tr>; })}</tbody></table></div>
      </section>
    </div>}
  </div>;
}
