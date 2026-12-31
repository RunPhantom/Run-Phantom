import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { evaluationsApi, type ExperimentSummary } from "../../api/evaluations";
import { experimentsApi } from "../../api/evaluations-c";
import type { GateEvidence } from "../../../../src/evaluations/gate";
import type { Assignment, Experiment, RegradePlan } from "../../../../src/evaluations/protocol";
import { useMounted } from "../../hooks/use-mounted";
import { useRegisterShortcuts } from "../../shell/commands";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { ApproveBaseline } from "./ApproveBaseline";
import { BaselinePicker } from "./BaselinePicker";
import { BaselineRunsDialog } from "./BaselineRunsDialog";
import { CaseReview } from "./CaseReview";
import { downloadReport } from "./Experiments";
import { ExperimentCodeChange } from "../fix-loop/CodeChange";
import { GateLine } from "./GateLine";
import { MeasuredChanges } from "./MeasuredChanges";
import { message } from "./outcome";
import { previousComparable } from "./overview-model";
import { consentOf, JudgeLimit, RegradeDialog, startingLimit } from "./RegradeDialog";
import { changedCases, CHANGES, CHANGE_LABELS, linkedCase, type Change } from "./results-model";
import { isActive, useBaselines, useRefreshExperiments, useRelease } from "./use-experiments";

export interface ComparisonSelection {
  /** An experiment ID, or "approved" for the approved baseline of the candidate's dataset. Empty follows the default. */
  baseline: string; candidate: string; dataset: string; caseId: string;
  /** Empty opens the first group that needs a person. */
  change: Change | "all" | "";
}

/** Grades the approved baseline on the candidate's revision. It starts by itself only when no model judge is involved. */
function PrepareBaseline({ approvedId, name, version, needsConsent, reason, experiments, onChanged }: { experiments: ExperimentSummary[]; approvedId: string; name: string; version: number; needsConsent: boolean; reason: string; onChanged: (running: boolean) => void }) {
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [typedCost, setCost] = useState<string | null>(null), [agreed, setAgreed] = useState(false), started = useRef(false), [regradeId, setRegradeId] = useState("");
  const regrade = experiments.find(item => item.id === regradeId), failed = regrade && (regrade.status === "cancelled" || regrade.error !== null) ? "The baseline regrade stopped before it finished." : "";
  const plan = useQuery({ queryKey: ["evaluations", "regrade-plan", approvedId, version], queryFn: ({ signal }) => experimentsApi.regradePlan(approvedId, { version }, signal), enabled: needsConsent, retry: 1 });
  const calls = plan.data?.judge.calls ?? 0, cost = typedCost ?? startingLimit(plan.data?.judge.maximumCostUsd), consent = needsConsent ? consentOf(calls, cost, agreed) : null;
  async function start() {
    setBusy(true); setError(""); setRegradeId("");
    try { const next = await experimentsApi.regrade(approvedId, { name: `${name} on r${version}`.slice(0, 128), version, mode: "rules", allowMissing: true, ...(consent ? { judgeConsent: consent } : {}) }); setRegradeId(next.id); onChanged(true); }
    catch (cause) { setError(message(cause)); setBusy(false); onChanged(false); }
  }
  const changed = useRef(onChanged);
  useEffect(() => { changed.current = onChanged; });
  useEffect(() => { if (failed) { setBusy(false); setError(failed); changed.current(false); } }, [failed]);
  useEffect(() => { if (needsConsent || started.current) return; started.current = true; void start(); });
  return <div className="prepare-baseline space-y-3" role="group" aria-label="Prepare the baseline">
    {!needsConsent && !error && <p role="status">Regrading the baseline from saved evidence. No agent and no model is called.</p>}
    {needsConsent && <><p>{reason}</p>{plan.data && <JudgeLimit calls={calls} targets={plan.data.judge.targets} estimate={plan.data.judge.estimatedCostUsd} maximum={plan.data.judge.maximumCostUsd} cost={cost} onCost={setCost} agreed={agreed} onAgreed={setAgreed} />}</>}
    {(error || plan.error) && <p role="alert" className="text-rp-danger">{error || plan.error?.message}</p>}
    {(needsConsent || error) && <Button size="sm" loading={busy} disabled={needsConsent && !consent} onClick={() => void start()}>{error ? "Try again" : "Regrade the baseline"}</Button>}
  </div>;
}

export function ExperimentComparison({ experiments, selection, onSelect }: { experiments: ExperimentSummary[]; selection: ComparisonSelection; onSelect: (patch: Partial<ComparisonSelection>, replace: boolean) => void }) {
  const { candidate: candidateId, dataset } = selection, candidate = experiments.find(item => item.id === candidateId), refresh = useRefreshExperiments(), mounted = useMounted();
  const single = useQuery({ queryKey: ["evaluations", "experiment", candidateId], queryFn: ({ signal }) => evaluationsApi.experiment(candidateId, signal), enabled: !!candidateId && !candidate, retry: false });
  const [adding, setAdding] = useState(false), [regrading, setRegrading] = useState(false), full = useQuery({ queryKey: ["evaluations", "experiment", candidateId], queryFn: ({ signal }) => evaluationsApi.experiment(candidateId, signal), enabled: adding });
  const subject = candidate ?? single.data, baselines = useBaselines(subject?.datasetId ?? dataset), approved = (!baselines.error && baselines.data?.find(item => item.endedAt === null)) || null;
  const name = (id: string) => experiments.find(item => item.id === id)?.name ?? "the baseline";
  const previous = subject && previousComparable(subject, experiments), known = !subject || !!baselines.data || !!baselines.error;
  // Without a choice in the address: the approved baseline, else the last full result before this one.
  const wanted = selection.baseline || (approved && approved.experimentId !== candidateId ? "approved" : previous?.id ?? "");
  const fallback = selection.baseline === "approved" && known && !approved && !!previous, baseline = fallback ? previous.id : wanted;
  const [preparing, setPreparing] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false);
  const same = !!baseline && baseline === candidateId, release = useRelease(candidateId, baseline || undefined, !!candidateId && !!subject && known && !same, preparing || !!subject && isActive(subject.status), !!subject?.batch || !!experiments.find(item => item.id === baseline)?.batch);
  const view = release.data, waiting = view?.waiting ?? null, comparison = view?.comparison ?? null;
  useEffect(() => { setPreparing(false); setError(""); setNotice(""); setAdding(false); }, [baseline, candidateId]);
  useEffect(() => { if (view && !waiting) setPreparing(false); }, [view, waiting]);
  const cases = useMemo(() => comparison ? changedCases(comparison) : [], [comparison]), { change, hidden, missing } = linkedCase(cases, selection.caseId, selection.change), shown = cases.filter(item => change === "all" || item.change === change);
  const comparedId = view?.baselineId ?? "", before = useQuery({ queryKey: ["evaluations", "experiment", comparedId], queryFn: ({ signal }) => evaluationsApi.experiment(comparedId, signal), enabled: adding && !!comparedId });
  const source = view?.baselineId ? experiments.find(item => item.id === view.baselineId) : undefined, original = source?.derivedFrom?.experimentId ?? view?.baselineId ?? null;
  const plan = useQuery({ queryKey: ["evaluations", "regrade-plan", original, subject?.datasetVersion], queryFn: ({ signal }) => experimentsApi.regradePlan(original!, { version: subject!.datasetVersion }, signal), enabled: !!original && !!subject && !!source?.derivedFrom && original === approved?.experimentId, retry: false });
  const approvedRuns = useQuery({ queryKey: ["evaluations", "experiment", original], queryFn: ({ signal }) => evaluationsApi.experiment(original!, signal), enabled: adding && !!original });
  const planned = original === approved?.experimentId ? plan.data?.cases ?? [] : [];
  const settled = planned.filter(item => item.evidence === "needsRun" && !item.acceptsRun && comparison?.cases.some(row => row.caseId === item.caseId && row.baseline === "inconclusive"));
  const gaps = planned.filter(item => item.acceptsRun && comparison?.cases.some(row => row.caseId === item.caseId && row.baseline === "inconclusive") || item.evidence === "newCase" && comparison?.newCases?.some(row => row.caseId === item.caseId));
  // Every gap is filled, so only an added run can stand for a case that accepts one.
  const changeable = !gaps.length && planned.some(item => item.acceptsRun && comparison?.cases.some(row => row.caseId === item.caseId && row.baseline !== "inconclusive"));
  const passes = useMemo(() => subject?.batch ? experiments.filter(item => item.batch?.id === subject.batch!.id).sort((a, b) => a.batch!.pass - b.batch!.pass).map(item => item.id) : [candidateId], [subject, experiments, candidateId]);
  const runs = new Map(comparison?.runs?.map(item => [item.caseId, { pass: item.pass, total: item.pass + item.fail + item.inconclusive, needed: item.needed }]));
  const different = view && !waiting && !comparison && ["differentRevision", "differentCheckVersions", "partialBaseline", "caseList"].includes(view.evidence.comparisonProblem ?? "");
  useRegisterShortcuts(CHANGES.map((value, index) => ({ id: `compare:filter-${index + 1}`, keys: String(index + 1), scope: "Comparison", description: `Show ${CHANGE_LABELS[value].toLowerCase()}`, when: () => cases.some(item => item.change === value), handler: () => onSelect({ change: value, caseId: "" }, true) })), [cases]);

  async function perform(work: () => Promise<void>) { setBusy(true); setError(""); try { await work(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); } }
  const regradeOn = (id: string, version: number) => experimentsApi.regrade(id, { name: `${name(id)} on r${version}`.slice(0, 128), version, mode: "rules", allowMissing: true });
  async function latest() { return (await evaluationsApi.revision(subject!.datasetId)).version; }
  const regradeBoth = () => perform(async () => { const version = await latest(), before = await regradeOn(baseline, version), after = await regradeOn(candidateId, version); await refresh(); onSelect({ baseline: before.id, candidate: after.id, caseId: "", change: "" }, false); });
  const pick = (side: "baseline" | "candidate", id: string) => onSelect({ [side]: id, caseId: "", change: "" }, false);

  return <section aria-label="Experiment comparison" className="space-y-4 text-13">
    {dataset && <p className="evaluation-meta">Only experiments on <strong>{experiments.find(item => item.datasetId === dataset)?.datasetName ?? "an unavailable dataset"}</strong>. <Button variant="link" size="sm" onClick={() => onSelect({ dataset: "" }, true)}>Show every dataset</Button></p>}
    <BaselinePicker experiments={experiments} dataset={dataset} baseline={baseline} candidate={candidateId} approvedName={approved ? name(approved.experimentId) : null} onChange={pick} />
    {!candidateId && <p className="evaluation-empty-note">{experiments.length ? "Choose a candidate to see what changed. It is compared with the approved baseline, or with the experiment before it." : <>No experiments yet. <Link to="/evaluations/datasets">Open a dataset</Link> and start one.</>}</p>}
    {single.error && !candidate && <p role="alert" className="evaluation-alert">{single.error.message}</p>}
    {same && <p role="alert" className="results-warning">Choose two different experiments.</p>}
    {subject && known && !baseline && <p role="status" className="evaluation-meta">There is nothing to compare with yet. No approved baseline and no earlier full experiment on this revision.</p>}
    {fallback && <p role="status" className="evaluation-meta">No approved baseline yet. Comparing with the last finished experiment, {previous.name}.</p>}
    {release.isLoading && <p role="status">Comparing…</p>}
    {release.error && <div role="alert" className="evaluation-alert"><span>Could not load this comparison. Your experiments are safe. {release.error.message}</span><Button size="sm" variant="outline" onClick={() => void release.refetch()}>Try again</Button></div>}
    {error && <p role="alert" className="text-rp-danger">{error}</p>}{notice && <p role="status">{notice}</p>}
    {view && subject && !same && <div className="space-y-4">
      <GateLine key={`${candidateId}:${baseline}`} view={view} running={isActive(subject.status)} baseline={baseline || null} onOpenCase={caseId => onSelect({ caseId, change: "all" }, true)} />
      {view.outdated && !view.evidence.problems.includes("outdated") && <p className="results-warning">The dataset changed after this experiment. This compares results for the checks of revision {subject.datasetVersion}.</p>}
      {view.measured && <MeasuredChanges changes={view.measured} onOpenCase={caseId => onSelect({ caseId, change: "all" }, true)} />}
      {comparison && <ExperimentCodeChange baselineId={comparison.baselineId} candidateId={comparison.candidateId} />}
      {isActive(subject.status) && <p role="status">Waiting for {name(candidateId)} to finish. {subject.summary.pass + subject.summary.fail} of {plural(subject.summary.total, "case")} have a result.</p>}
      {waiting && approved && !view.outdated && (waiting.code === "needsRegrade" || waiting.code === "needsConsent") && <PrepareBaseline key={`${candidateId}:${waiting.code}`} approvedId={approved.experimentId} name={name(approved.experimentId)} version={subject.datasetVersion} needsConsent={waiting.code === "needsConsent"} reason={waiting.message} experiments={experiments} onChanged={running => { setPreparing(running); void refresh(); }} />}
      {(waiting?.code === "candidateOutdated" || view.evidence.problems.includes("outdated")) && <Button size="sm" onClick={() => setRegrading(true)}>Regrade this experiment</Button>}
      {different && baseline !== "approved" && <Button size="sm" loading={busy} onClick={() => void regradeBoth()}>Regrade both on the latest revision</Button>}
      <div className="flex flex-wrap items-center gap-2">
        {comparison && <Button size="sm" variant="outline" disabled={busy} title="Export all cases and measured changes without names, prompts or responses." onClick={() => void perform(async () => downloadReport(await evaluationsApi.report(comparison.candidateId, "markdown", baseline === "approved" ? "approved" : comparison.baselineId), "runphantom-comparison.md"))}>Download Markdown</Button>}
        <ApproveBaseline experiment={{ ...subject, failing: failing(view.evidence) }} problem={view.approval} onApproved={setNotice} />
      </div>
      {!!gaps.length && <p className="results-warning">{plural(gaps.length, "baseline case")} cannot be compared from saved evidence. <Button variant="link" size="sm" onClick={() => setAdding(true)}>Add baseline runs</Button></p>}
      {!!settled.length && <p className="results-warning">{plural(settled.length, "baseline case")} cannot be completed with another run, because the saved run already failed a check or was judged: {settled.map(item => item.caseName).join(", ")}. Start a new experiment with the baseline version and approve that one instead.</p>}
      {comparison && <div role="group" aria-label="Comparison results" className="space-y-3">
        <div role="group" aria-label="Show cases" className="evaluation-filter-chips">{(["all", ...CHANGES] as const).map(value => { const count = value === "all" ? cases.length : cases.filter(item => item.change === value).length;
          return (value !== "newCase" || !!count) && <button key={value} type="button" aria-pressed={change === value} onClick={() => onSelect({ change: value, caseId: "" }, true)}>{value === "all" ? "All" : CHANGE_LABELS[value]} {count}</button>; })}</div>
        {source?.derivedFrom && <p className="evaluation-meta">The baseline is {name(source.derivedFrom.experimentId)}, graded with revision {source.datasetVersion} from its saved runs.{changeable && <> <Button variant="link" size="sm" onClick={() => setAdding(true)}>Change added runs</Button></>}</p>}
        {missing && <p role="alert" className="evaluation-alert">The linked case is not part of this comparison.{shown.length > 0 && " Another case is shown."}</p>}
        {hidden && <p role="status" className="results-warning">The linked case, {hidden.caseName}, is hidden by this filter. <Button variant="link" size="sm" onClick={() => onSelect({ change: hidden.change }, true)}>Show it</Button></p>}
        {!shown.length ? <p className="evaluation-empty-note">No cases in this group.</p> : <CaseReview cases={shown} baseline={comparison.baselineId} candidate={candidateId} candidatePasses={passes} selected={selection.caseId} onSelect={caseId => onSelect({ caseId, change }, true)} runs={runs} onAddRun={gaps.length ? () => setAdding(true) : null} />}
      </div>}
    </div>}
    {regrading && subject && <RegradeDialog experiment={subject} mode="rules" onClose={() => setRegrading(false)} onStarted={next => { setRegrading(false); void refresh(); if (mounted()) onSelect({ candidate: next.id, caseId: "", change: "" }, false); }} />}
    {adding && (plan.error || full.error || before.error || approvedRuns.error) && <p role="alert" className="text-rp-danger">Could not load the baseline runs. {message(plan.error ?? full.error ?? before.error ?? approvedRuns.error)}</p>}
    {adding && plan.data && full.data && before.data && approvedRuns.data && <BaselineRunsDialog earlier={addedRuns(before.data, approvedRuns.data, plan.data)} plan={plan.data} name={`${name(plan.data.experimentId)} on r${plan.data.toVersion}`.slice(0, 128)} exclude={new Set(full.data.results.map(item => item.runId))} onClose={() => setAdding(false)} onDone={() => { setAdding(false); setPreparing(true); void refresh(); }} />}
  </section>;
}
const failing = (evidence: GateEvidence) => evidence.cases.filter(item => item.runs.some(run => run === "fail" || Array.isArray(run) && run.includes("fail"))).map(item => item.caseName);
/** The runs of a regraded baseline that its approved experiment does not have. */
function addedRuns(regraded: Experiment, approved: Experiment, plan: RegradePlan): Assignment[] {
  const own = new Map(approved.results.map(item => [item.caseId, item.runId])), open = new Set(plan.cases.filter(item => item.acceptsRun).map(item => item.caseId));
  return regraded.results.filter(item => open.has(item.caseId) && item.runId !== own.get(item.caseId))
    .map(({ caseId, runId, snapshot: { output } }) => ({ caseId, runId, ...(output.source === "selected" && output.spanId ? { outputSpanId: output.spanId } : {}) }));
}
