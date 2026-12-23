import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Button } from "../ui/button";
import { DisabledReason, Field, Select } from "./field";
import { SnapshotPreview, Verdict, measurement } from "./SnapshotPreview";
import { ruleLabel } from "./RuleEditor";
import { evaluationsApi, type Experiment, type Comparison, type ExperimentSummary } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { useReturnedToPlace } from "../../hooks/use-route-scroll";
import { useRunPhantomConnected } from "../../hooks/use-runphantom-ws";
import { plural } from "../../utils/helpers";
import { CaseReview } from "./CaseReview";
import { CaseOutcomes } from "../verification/RunOutcomes";
import { JudgeSpendSummary } from "./JudgeCost";
import { JudgeResult } from "./JudgeResult";
import { ReviewFilters } from "./ReviewFilters";
import { caseAfterReview, judgeCalibration, reviewBreakdown, type SamplePercent } from "./review-model";
import { HumanReview } from "./HumanReview";
import { useExperimentReview } from "./drafts";
import { percent } from "./overview-model";

function downloadReport(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function evidenceValue(value: unknown): string { if (value === null || value === undefined) return "Unavailable"; if (typeof value === "string") return value === "" ? "(Empty text)" : value; return JSON.stringify(value); }

export { StartExperiment, startBlocker } from "./StartExperiment";

const LATE_POLL_MS = 5000;
const statusWords = { queued: "queued", running: "running", completed: "completed", cancelled: "cancelled" } as const;

const deleted = (error: Error | null) => error instanceof ApiError && error.status === 404;

const judgeRule = (rule: Experiment["results"][number]["case"]["rules"][number] | undefined) => rule?.kind === "rubric" ? rule : undefined;

export function ExperimentResults({ experimentId, linkedCaseId: requested }: { experimentId: string; linkedCaseId: string }) {
  const queryClient = useQueryClient();
  const experiment = useQuery({
    queryKey: ["evaluations", "experiment", experimentId], queryFn: () => evaluationsApi.experiment(experimentId),
    retry: (failures, cause) => failures < 1 && !deleted(cause),
    // Later steps of an agent run take its result back, so a finished one is looked at again.
    refetchInterval: ({ state }) => deleted(state.error) ? false : !state.data || state.error || ["queued", "running"].includes(state.data.status) ? 1000 : state.data.batch ? LATE_POLL_MS : false,
  });
  const reviews = useQuery({ queryKey: ["evaluations", "reviews", experimentId], queryFn: () => evaluationsApi.reviews(experimentId) });
  const connected = useRunPhantomConnected();
  const wasConnected = useRef(connected);
  useEffect(() => {
    // A workspace clear broadcast while disconnected is never replayed, so ask whether the experiment still exists.
    if (connected && !wasConnected.current) {
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "experiment", experimentId] });
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "reviews", experimentId] });
    }
    wasConnected.current = connected;
  }, [connected, experimentId, queryClient]);
  const linkedCase = useRef<HTMLElement>(null);
  const ratingField = useRef<HTMLSelectElement>(null);
  const [sample, setSample] = useState<SamplePercent>(20);
  const [filter, setFilter] = useState("All cases");
  const { caseId, drafts, selectCase: setCaseId, setDraft, settleDraft, forget } = useExperimentReview(experimentId);
  const gone = deleted(experiment.error);
  useEffect(() => { if (gone) forget(); }, [gone, forget]);
  const found = !!requested && experiment.data?.results.some(row => row.caseId === requested);
  const returned = useReturnedToPlace();
  useEffect(() => {
    if (!found || returned()) return;
    setFilter("All cases");
    const frame = requestAnimationFrame(() => {
      linkedCase.current?.focus({ preventScroll: true });
      linkedCase.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [found, requested, returned]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function perform(work: () => Promise<void>) { setBusy(true); setError(""); try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update experiment."); } finally { setBusy(false); } }
  if (experiment.isLoading) return <p role="status" className="text-13">Loading experiment results…</p>;
  const data = experiment.data;
  if (experiment.error && (!data || gone)) return <p role="alert" className="text-13 text-rp-danger">{experiment.error.message}</p>;
  if (!data) return null;
  const active = data.status === "queued" || data.status === "running";
  const summary = reviewBreakdown(data.id, data.results, reviews.data ?? [], sample);
  const ready = data.status === "completed" && !!reviews.data && !reviews.error;
  const group = ready ? summary.groups.get(filter) : undefined;
  const visible = group ? data.results.filter(row => group.has(row.caseId)) : data.results;
  // Forget an emptied group, or it would hide the other cases again the moment one case rejoins it.
  if (ready && !group && filter !== "All cases") setFilter("All cases");
  function reviewCase(id: string) {
    setCaseId(id);
    requestAnimationFrame(() => {
      ratingField.current?.focus({ preventScroll: true });
      ratingField.current?.scrollIntoView({ block: "center" });
    });
  }
  return <section aria-label="Experiment results" className="rp-fade-rise space-y-4 border-t border-rp-line-muted pt-6">
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{data.name}</h2><div className="flex items-center gap-3"><span role="status" className="rp-meta capitalize">{statusWords[data.status]}</span><Verdict status={data.verdict} /></div></div>
    <p className="text-13 text-rp-ink-muted">{data.datasetName} · revision {data.datasetVersion} · {data.summary.pass} / {plural(data.summary.total, "case")} passed ({percent(data.summary.passRate)}) · {data.summary.fail} failed · {data.summary.inconclusive} could not be graded.</p>
    {data.results.some(result => result.checks.some(check => check.source === "llm")) && <JudgeSpendSummary spend={data.summary.judgeSpend} localCalls={data.results.flatMap(result => result.checks).filter(check => check.sent && !check.usage).length} />}
    {experiment.error && <p role="alert" className="text-13 text-rp-danger">These results could not be refreshed. {experiment.error.message}</p>}
    {(error || data.error) && <p role="alert" className="text-13 text-rp-danger">{error || data.error}</p>}
    {notice && <p role="status" className="text-13">{notice}</p>}
    <div className="flex flex-wrap gap-2">
      {(["json", "junit"] as const).map(format => <Button key={format} size="sm" variant="outline" disabled={busy} title="Lists each case result. The report fails unless every case passed. Prompts, responses and grader explanations stay on this machine." onClick={() => void perform(async () => {
        const blob = await evaluationsApi.report(data.id, format);
        downloadReport(blob, `evaluation-${data.id}.${format === "junit" ? "junit.xml" : "json"}`);
        setNotice("Report downloaded. It fails unless every case passed.");
      })}>Download {format === "junit" ? "JUnit" : "JSON"} report</Button>)}
      {active && <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(async () => { await evaluationsApi.cancel(data.id); await experiment.refetch(); setNotice("Cancelling. Checks that already finished keep their result; the rest are marked inconclusive."); })}>Cancel experiment</Button>}
    </div>
    {requested && !found && !active && <p role="alert" className="evaluation-alert">The linked case is unavailable in this experiment.</p>}
    {ready && <ReviewFilters summary={summary} calibration={judgeCalibration(data.results, summary.latest)}
      total={data.results.length} filter={group ? filter : "All cases"} onFilter={setFilter}
      sample={sample} disabled={busy} onSample={next => { setSample(next); setFilter(`${next}% sample`); }} />}
    {visible.map(result => {
      const latestReview = summary.latest.get(result.caseId);
      const linked = result.caseId === requested;
      return <article key={result.caseId} ref={linked ? linkedCase : undefined} tabIndex={-1}
        aria-label={`${result.caseName}: ${result.status}`} className="evaluation-result space-y-3 border-t border-rp-line pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">{result.caseName}</h3>
          <div className="flex flex-wrap items-center gap-3">
            <Verdict status={result.status} />
            {ready && <Button size="sm" variant="outline" disabled={busy} aria-label={`Review case ${result.caseName}`}
              onClick={() => reviewCase(result.caseId)}>Review</Button>}
          </div>
        </div>
      {result.inputMatch !== "match" && <p className="text-13 text-rp-warning">{result.inputMatch === "mismatch" ? "Input mismatch: candidate and reference inputs differ. No model judge was called for this case." : "Input unavailable: exact comparison is impossible. No model judge was called for this case."}</p>}
      {result.inputMatch !== "match" && <details><summary className="rp-disclosure cursor-pointer text-13">Compare the case input with the run input</summary><dl className="mt-2 space-y-2 text-13"><div><dt className="font-medium">Case input</dt><dd className="whitespace-pre-wrap break-words">{result.case.input ?? "Unavailable"}</dd></div><div><dt className="font-medium">Run input</dt><dd className="whitespace-pre-wrap break-words">{result.snapshot.input ?? "Unavailable"}</dd></div></dl></details>}
      <ol className="space-y-3">{result.checks.map((check, index) => <li key={index} className="space-y-2 rounded-md border border-rp-line p-3 text-13"><div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium" title={`Evaluator ${check.evaluatorVersion}`}>{check.source === "llm" ? "Model grader" : "Code check"}</span><span className={`font-mono text-11 uppercase tracking-[0.08em] ${check.status === "pass" ? "text-rp-success" : check.status === "fail" ? "text-rp-danger" : "text-rp-warning"}`}>{check.status}</span></div><p className="break-words">{result.case.rules[index] ? ruleLabel(result.case.rules[index]) : "Retained check"}</p><p className="break-words text-rp-ink-muted">{check.reason}</p><p aria-label={check.source === "llm" ? "Model judge score" : "Code check score"}>Score: {measurement(check.score)}</p>{check.source === "llm" && <JudgeResult check={check} rule={judgeRule(result.case.rules[index])} runId={result.runId} running={data.status === "queued" || data.status === "running"} />}{(check.redacted || check.truncated) && <p className="text-rp-warning">{check.redacted ? "Sensitive values were redacted. " : ""}{check.truncated ? "Some expected or actual text was cut short." : ""}</p>}<details><summary className="cursor-pointer">Expected and actual values</summary><dl className="mt-2 space-y-2"><div><dt className="font-medium">Expected</dt><dd className="whitespace-pre-wrap break-words">{evidenceValue(check.expected)}</dd></div><div><dt className="font-medium">Actual</dt><dd className="whitespace-pre-wrap break-words">{evidenceValue(check.actual)}</dd></div></dl></details>{check.spanIds.map((spanId, at) => <Link key={spanId} className="mr-3 inline-block" to={`/runs/${encodeURIComponent(result.runId)}/span/${encodeURIComponent(spanId)}`}>Open step {at + 1}</Link>)}</li>)}</ol>
      {result.inputMatch === "match" && result.snapshot.runId === result.runId && <CaseOutcomes runId={result.runId} capturedAt={result.snapshot.capturedAt} />}
      <details><summary className="rp-disclosure cursor-pointer text-13">Candidate run details</summary><div className="mt-3"><SnapshotPreview snapshot={result.snapshot} title="Candidate run details" /></div></details>
      <p className="break-words text-13 text-rp-ink-muted">Latest human review: {reviews.error ? "Unavailable"
        : !reviews.data ? "Loading…" : latestReview
          ? `${latestReview.rating === "pass" ? "Pass" : "Fail"}${latestReview.note ? ` — ${latestReview.note}` : ""}` : "Not reviewed"}</p>
    </article>; })}
    <HumanReview cases={data.results} visible={visible} selected={caseId} onSelect={setCaseId} drafts={drafts} onDraft={setDraft} onSettled={settleDraft} ratingRef={ratingField}
      busy={busy} active={active} reviews={reviews.data} error={reviews.error} onRetry={() => void reviews.refetch()}
      onSave={async (id, draft) => {
        setBusy(true); setNotice(""); setError("");
        try {
          await evaluationsApi.review(data.id, id, draft.rating, draft.note);
          const { data: latest = [] } = await reviews.refetch();
          if (!group) return id;
          const remaining = reviewBreakdown(data.id, data.results, latest, sample).groups.get(filter);
          const next = caseAfterReview(visible.map(row => row.caseId), remaining, id);
          if (next) setCaseId(next);
          return next;
        } finally { setBusy(false); }
      }} />
  </section>;
}

type CaseChange = Comparison["cases"][number]["change"];
const changeLabel: Record<CaseChange, string> = { regression: "Regressions", improvement: "Improvements", unchanged: "Unchanged", inconclusive: "Inconclusive" };

export function compareBlocker(baseline: string, candidate: string): string | null {
  if (!baseline || !candidate) return "Choose a baseline and a candidate experiment.";
  if (baseline === candidate) return "Choose two different experiments.";
  return null;
}

export interface ComparisonSelection {
  /** An experiment ID, or "approved" for the approved baseline of the candidate's dataset. */
  baseline: string; candidate: string; dataset: string; caseId: string; change: CaseChange | "all";
}

export function CompareExperiments({ experiments, selection, onSelect }: {
  experiments: ExperimentSummary[]; selection: ComparisonSelection; onSelect: (next: ComparisonSelection, replace: boolean) => void;
}) {
  const reasonId = useId();
  const approved = selection.baseline === "approved", linkedBaseline = approved ? "" : selection.baseline;
  const [baseline, setBaseline] = useState(linkedBaseline);
  const [candidate, setCandidate] = useState(selection.candidate);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const filter = selection.change;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const completed = experiments.filter(experiment => experiment.status === "completed" && (!selection.dataset || experiment.datasetId === selection.dataset));
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  async function downloadComparison(result: Comparison) {
    const current = ++generation.current;
    setBusy(true); setError("");
    try {
      const blob = await evaluationsApi.report(result.candidateId, "markdown", result.baselineId);
      if (current === generation.current) downloadReport(blob, "runphantom-comparison.md");
    } catch (cause) {
      if (current === generation.current) setError(cause instanceof Error ? cause.message : "Could not download this comparison.");
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  async function compare(left: string, right: string) {
    const current = ++generation.current;
    setBusy(true); setError(""); setComparison(null);
    try { const result = await evaluationsApi.compare(left, right); if (current === generation.current) setComparison(result); }
    catch (cause) { if (current === generation.current) setError(cause instanceof Error ? cause.message : "Comparison failed."); }
    finally { if (current === generation.current) setBusy(false); }
  }
  const live = !!comparison && !busy && experiments.some(item => !!item.batch && (item.id === comparison.baselineId || item.id === comparison.candidateId));
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      const current = generation.current;
      evaluationsApi.compare(comparison.baselineId, comparison.candidateId).then(next => {
        if (current === generation.current) setComparison(shown => JSON.stringify(shown) === JSON.stringify(next) ? shown : next);
      }, () => { /* The last known comparison stays, and the next look may succeed. */ });
    }, LATE_POLL_MS);
    return () => clearInterval(timer);
  }, [live, comparison]);
  useEffect(() => {
    setBaseline(linkedBaseline); setCandidate(selection.candidate);
    if (compareBlocker(linkedBaseline, selection.candidate)) { generation.current++; setComparison(null); setError(""); setBusy(false); }
    else void compare(linkedBaseline, selection.candidate);
  }, [linkedBaseline, selection.candidate]);
  function submit() {
    // The effect above compares a new pair once the address names it, so Back and a shared link show the same result.
    const same = baseline === linkedBaseline && candidate === selection.candidate;
    if (same) void compare(baseline, candidate);
    onSelect({ ...selection, baseline, candidate, change: "all" }, same);
  }
  const choices = (value: string) => <>
    {value && !completed.some(item => item.id === value) && <option value={value}>{experiments.find(item => item.id === value)?.name ?? `Outside the current list · ${value}`}</option>}
    {completed.map(item => <option key={item.id} value={item.id}>{item.name} · r{item.datasetVersion}</option>)}
  </>;
  const blocker = compareBlocker(baseline, candidate);
  const shown = comparison?.cases.filter(item => filter === "all" || item.change === filter) ?? [];
  const name = (id: string) => experiments.find(item => item.id === id)?.name ?? id;
  const datasetName = selection.dataset && (experiments.find(item => item.datasetId === selection.dataset)?.datasetName ?? "an unavailable dataset");
  return <section aria-label="Experiment comparison" className="space-y-4">
    <p className="text-13 text-rp-ink-muted">Choose two finished experiments with the same dataset revision and rule versions.</p>
    {approved && <p role="status" className="evaluation-meta">This dataset has no approved baseline. Choose the experiment to compare against.</p>}
    {datasetName && <p className="evaluation-meta">Only experiments on <strong>{datasetName}</strong>. <Button variant="link" size="sm" onClick={() => onSelect({ ...selection, dataset: "" }, true)}>Show every dataset</Button></p>}
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Compare baseline"><Select value={baseline} disabled={busy} onChange={event => { setBaseline(event.target.value); setComparison(null); setError(""); }}><option value="">Choose baseline</option>{choices(baseline)}</Select></Field>
      <Field label="Compare candidate"><Select value={candidate} disabled={busy} onChange={event => { setCandidate(event.target.value); setComparison(null); setError(""); }}><option value="">Choose candidate</option>{choices(candidate)}</Select></Field>
    </div>
    <div className="space-y-2"><Button disabled={!!blocker || busy} aria-describedby={blocker ? reasonId : undefined} onClick={submit}>{busy && !comparison ? "Comparing…" : "Compare experiments"}</Button><DisabledReason id={reasonId} reason={blocker} /></div>
    {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}{comparison && <div aria-label="Comparison results" className="space-y-3 text-13">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p role="status">Regressions: {comparison.summary.regressions} · Improvements: {comparison.summary.improvements} · Unchanged: {comparison.summary.unchanged} · Inconclusive: {comparison.summary.inconclusive}</p>
      <Button size="sm" variant="outline" loading={busy} title="Export all cases and measured changes without names, prompts or responses." onClick={() => void downloadComparison(comparison)}>Download Markdown</Button>
    </div>
    <div role="group" aria-label="Show cases" className="evaluation-filter-chips">{(["all", "regression", "improvement", "unchanged", "inconclusive"] as const).map(value => <button key={value} type="button" aria-pressed={filter === value} onClick={() => onSelect({ ...selection, change: value }, true)}>{value === "all" ? `All ${comparison.cases.length}` : `${changeLabel[value]} ${comparison.summary[value === "regression" ? "regressions" : value === "improvement" ? "improvements" : value]}`}</button>)}</div>
    <p className="evaluation-meta">{name(comparison.baselineId)} → {name(comparison.candidateId)}. Deltas are candidate minus baseline.</p>
    {!shown.length ? <p className="evaluation-meta">No cases in this group.</p> : <CaseReview cases={shown} baseline={comparison.baselineId} candidate={comparison.candidateId}
      selected={selection.caseId} onSelect={caseId => onSelect({ ...selection, caseId }, true)} />}
  </div>}</section>;
}
