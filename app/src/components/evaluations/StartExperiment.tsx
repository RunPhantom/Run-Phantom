import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { judgeResponseBytes } from "../../../../src/evaluations/judge-request";
import { normalizeEvaluationInput, type DatasetCase } from "../../../../src/evaluations/protocol";
import { isSampleRun } from "../../../../src/sample-runs";
import { PRICE_TABLE_AS_OF } from "../../../../src/pricing/list-prices";
import { evaluationsApi, type DatasetRevision, type Experiment, type Snapshot } from "../../api/evaluations";
import { executionApi } from "../../api/evaluations-d";
import { useRuns } from "../../hooks/use-runs";
import { ago, plural, runDisplayName, runQuestion } from "../../utils/helpers";
import type { Run } from "../../utils/types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { candidateChoices, judgePlan, registeredRunIds, selectionStatus, sourceRuns, verifiedCaptures, type Choices, type Selection } from "./candidate-model";
import type { ExperimentCandidates } from "./experiment-candidates";
import { runOutcome } from "./EvaluationOverview";
import { DisabledReason, Field, Select } from "./field";
import { judgeUsd } from "./JudgeCost";
import { JudgeConsentPanel, type JudgeAllowance } from "./JudgeConsentPanel";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "../../../../src/evaluations/evaluator-versions";
import { ResponseSpanSelect, SnapshotPreview } from "./SnapshotPreview";

const OPTION_LIMIT = 40;

export function startBlocker(cases: readonly DatasetCase[], name: string, assigned: (caseId: string) => boolean, needsConsent: boolean): string | null {
  if (!cases.length) return "Choose at least one case.";
  if (!cases.some(item => assigned(item.id))) return "Choose a run for at least one case.";
  if (!name.trim()) return "Name the experiment to start it.";
  if (needsConsent) return "Allow the model grader to receive the selected data before starting.";
  return null;
}

function checkSnapshot(item: DatasetCase, snapshot: Snapshot & { snapshotTag: string }): Selection["checked"] {
  const input = item.input === null || snapshot.input === null ? "unavailable"
    : normalizeEvaluationInput(item.input) === normalizeEvaluationInput(snapshot.input) ? "exact" : "different";
  return { input, responseBytes: input === "exact" ? judgeResponseBytes(snapshot) : null, snapshotTag: snapshot.snapshotTag };
}

function rosterFor(runs: readonly Run[]) {
  const updated = new Map(runs.map(run => [run.id, run.last_updated_at]));
  const rows = runs.map(run => ({
    id: run.id, name: runDisplayName(run), sample: isSampleRun(run), startedAt: run.started_at, updatedAt: run.last_updated_at,
    label: [run.id.slice(-6), runDisplayName(run), runQuestion(run), run.model, runOutcome(run), ago(run.started_at)].filter(Boolean).join(" · "),
    search: [run.id, run.name, run.display_name, run.event_name, run.input_preview, run.model].join(" ").toLowerCase(),
  }));
  const eligible = new Map(updated);
  for (const row of rows) if (row.sample) eligible.delete(row.id);
  return { rows, updated, eligible, byId: new Map(rows.map(row => [row.id, row])) };
}
type Roster = ReturnType<typeof rosterFor>;

function CandidateSelect({ item, choice, sources, selection, roster, visible, ready, onChange }: {
  item: DatasetCase; choice: Choices; sources: ReadonlySet<string>; selection?: Selection; roster: Roster; visible: Roster["rows"];
  ready: boolean; onChange: (id: string) => void;
}) {
  const id = useId();
  const status = selectionStatus(item, choice, selection, roster.byId, ready);
  const exact = new Set(choice.matches.filter(match => roster.updated.get(match.runId) === match.updatedAt).map(row => row.runId));
  const earlier = new Set(choice.earlier.map(row => row.runId)), undated = new Set(choice.undated.map(row => row.runId));
  const pinned = choice.matches.filter(match => exact.has(match.runId) && visible === roster.rows)
    .map(match => roster.byId.get(match.runId)!);
  const first = new Set(pinned.map(row => row.id));
  const options = [...pinned, ...visible.slice(0, OPTION_LIMIT).filter(row => !first.has(row.id))].slice(0, OPTION_LIMIT);
  const chosen = selection && roster.byId.get(selection.runId);
  if (chosen && !options.includes(chosen)) options.unshift(chosen);
  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
      <label className="text-13 font-semibold" htmlFor={id}><span className="sr-only">Candidate run for </span>{item.name}</label>
      <span id={id + "-status"} className={choice.suggestion && !selection ? "text-xs text-rp-blue" : "text-xs text-rp-ink-muted"}>{status}</span>
    </div>
    <Select id={id} aria-describedby={id + "-status"} value={selection?.runId ?? ""} onChange={event => onChange(event.target.value)}>
      <option value="">{visible.length ? "Choose a captured run" : "No matching runs"}</option>
      {selection && !chosen && <option value={selection.runId}>Unavailable · {selection.runId}</option>}
      {options.map(row => <option key={row.id} value={row.id}>
        {row.sample ? "Sample · " : sources.has(row.id) ? "Source · " : !exact.has(row.id) ? "" : earlier.has(row.id) ? "Earlier · " : undated.has(row.id) ? "Age unknown · " : "Exact · "}{row.label}
      </option>)}
    </Select>
  </div>;
}

function JudgePreview({ plan }: { plan: ReturnType<typeof judgePlan> }) {
  return <section aria-label="Model judge preview" className="space-y-2 rounded-md border border-rp-line bg-rp-canvas p-3 text-13">
    <div className="flex flex-wrap justify-between gap-1 font-medium">
      <h3>Up to {plural(plan.calls, "judge call")}</h3>
      <span className="rp-num">{plan.totalUsd === null ? "Estimate unavailable" : `Estimated ${judgeUsd(plan.totalUsd)}`}</span>
    </div>
    {plan.groups.map(row => <div key={row.provider + ":" + row.model} className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
      <span className="[overflow-wrap:anywhere]">{row.provider === "openai" ? "OpenAI" : "Anthropic"} · {row.model}</span>
      <span className="rp-num">{plural(row.calls, "call")} · {row.costUsd === null ? "Unavailable" : judgeUsd(row.costUsd)}</span>
    </div>)}
    <p className="text-xs leading-relaxed text-rp-ink-muted">{plan.totalUsd === null && "Preview each selected response. A missing price or incomplete evidence leaves the total unknown. "}
      Uses list prices from {PRICE_TABLE_AS_OF}, a conservative input estimate and the full output allowance. Actual charges may differ.</p>
  </section>;
}

const clock = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Which runs were chosen, in one glance: their names, and when they ran. */
function ChosenRuns({ rows }: { rows: Array<{ name: string; startedAt: number }> }) {
  if (!rows.length) return null;
  const names = new Map<string, number>(), times = rows.map(row => row.startedAt);
  for (const { name } of rows) names.set(name, (names.get(name) ?? 0) + 1);
  const first = Math.min(...times), last = Math.max(...times);
  return <>
    <p className="evaluation-meta">{[...names].slice(0, 3).map(([name, count]) => names.size > 1 ? `${name} (${count})` : name).join(", ")}{names.size > 3 && ` and ${names.size - 3} more`} · {first === last ? clock.format(first) : clock.formatRange(first, last)}</p>
    {names.size > 1 && <p className="evaluation-caution">These runs have {names.size} different names. Check that they come from the same version of your agent.</p>}
  </>;
}

export interface CapturedRunsProps {
  revision: DatasetRevision; candidates?: ExperimentCandidates; name: string;
  /** Cases to grade. The others are listed as left out. */
  chosen: ReadonlySet<string>;
  /** The experiment to compare with. Its own runs, and anything older, are never offered. */
  baselineId?: string;
  onStarted: (experiment: Experiment) => void;
}
/** Grades runs that were captured already. It picks the newest matching run for each case and never calls the agent. */
export function StartExperiment({ revision, candidates: proposed, name, chosen, baselineId, onStarted }: CapturedRunsProps) {
  const runs = useRuns();
  const reasonId = useId();
  const [search, setSearch] = useState("");
  const [manual, setAssignments] = useState<Map<string, Selection> | null>(null);
  const [reviewing, setReviewing] = useState(!!proposed);
  const [preview, setPreview] = useState<{ caseId: string; snapshot: Snapshot } | null>(null);
  const [approval, setApproval] = useState<string | null>(null);
  const [allowance, setAllowance] = useState<{ key: string; value: JudgeAllowance } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const requested = useMemo(() => registeredRunIds(revision, proposed), [revision, proposed]);
  const candidates = useQuery({
    queryKey: ["evaluations", "candidates", revision.datasetId, revision.version, revision.hash, requested, baselineId],
    queryFn: async ({ signal }) => {
      if (!requested) return executionApi.candidates(revision.datasetId, revision.version, baselineId, signal);
      const [verified, current] = await Promise.all([
        evaluationsApi.verifyCaptures(revision, requested, signal), runs.refetch({ cancelRefetch: false }),
      ]);
      if (current.isError) throw current.error;
      return verified;
    },
    retry: false, gcTime: 0, staleTime: Infinity, refetchOnMount: requested ? "always" : true, enabled: !!revision.cases.length,
  });
  const report = candidates.isSuccess && (!requested || candidates.isFetchedAfterMount) && candidates.data.hash === revision.hash ? candidates.data : undefined;
  const roster = useMemo(() => rosterFor(runs.data ?? []), [runs.data]);
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query ? roster.rows.filter(row => row.search.includes(query)) : roster.rows;
  }, [roster, search]);
  const choices = useMemo(() => candidateChoices(revision, report, roster.eligible), [revision, report, roster]);
  const sources = useMemo(() => sourceRuns(revision), [revision]);
  const verified = useMemo(() => verifiedCaptures(revision, requested, report, roster.eligible), [revision, requested, report, roster]);
  // A manual edit, even clearing a field, always wins over a late handoff.
  const newest = useMemo(() => new Map(proposed ? [] : revision.cases.flatMap((item, index): Array<[string, Selection]> => {
    const match = choices[index].newest;
    return match ? [[item.id, { runId: match.runId, updatedAt: match.updatedAt, outputSpanId: "" }]] : [];
  })), [proposed, revision, choices]);
  const every: ReadonlyMap<string, Selection> = manual ?? verified ?? newest;
  const assignments = useMemo<Map<string, Selection>>(() => new Map([...every].filter(([id]) => chosen.has(id))), [every, chosen]);
  const cases = useMemo(() => revision.cases.filter(item => chosen.has(item.id)), [revision, chosen]);
  const fillable = cases.filter(item => newest.has(item.id) && !assignments.has(item.id)).length;
  const missing = cases.filter(item => !assignments.has(item.id)).length;
  const stale = Array.from(assignments.values()).some(row => roster.updated.get(row.runId) !== row.updatedAt);
  const evidence = useMemo(() => revision.cases.map((item, index) => {
    const selection = assignments.get(item.id);
    if (!selection || selection.updatedAt !== roster.updated.get(selection.runId)) return null;
    if (selection.checked) return selection.checked;
    if (selection.outputSpanId) return null;
    return choices[index].matches.find(row => row.runId === selection.runId && row.updatedAt === selection.updatedAt);
  }), [revision, choices, assignments, roster]);
  const plan = useMemo(() => {
    const graded = revision.cases.flatMap((item, index) => assignments.has(item.id) ? [{ item, bytes: evidence[index]?.responseBytes ?? null }] : []);
    return judgePlan({ ...revision, cases: graded.map(row => row.item) }, graded.map(row => row.bytes));
  }, [revision, assignments, evidence]);
  const approvalKey = JSON.stringify(evidence.map(row => row?.snapshotTag));
  // Judge checks that send more than the response ask for a limit, which then covers every judge check here.
  const assigned = useMemo(() => cases.filter(item => assignments.has(item.id)), [cases, assignments]), limited = assigned.some(item => item.rules.some(rule => evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION));
  const judged = useMemo(() => !limited || stale ? null : { datasetId: revision.datasetId, version: revision.version,
    assignments: assigned.map(item => { const { runId, outputSpanId, updatedAt } = assignments.get(item.id)!; return { caseId: item.id, runId, expectedUpdatedAt: updatedAt, ...(outputSpanId ? { outputSpanId } : {}) }; }) }, [limited, stale, revision, assigned, assignments]);
  const judgedKey = JSON.stringify(judged), allowed = judged && allowance?.key === judgedKey ? allowance.value : null;
  const allow = useCallback((value: JudgeAllowance | null) => setAllowance(value && { key: judgedKey, value }), [judgedKey]);
  const needsPreview = !limited && revision.cases.some((item, index) => assignments.has(item.id) && !evidence[index]?.snapshotTag &&
    item.rules.some(rule => rule.kind === "rubric"));
  const allowModelJudges = !stale && !needsPreview && approval === approvalKey;
  const blocker = stale ? "Preview changed runs or choose replacements before starting."
    : needsPreview ? "Preview each unverified response before approving judge calls."
    : startBlocker(cases, name, caseId => assignments.has(caseId), limited ? !allowed : !!plan.calls && !allowModelJudges);

  /** The list may be open only because nothing was chosen. It must not close under the reader who is choosing. */
  function choose(next: Map<string, Selection>) {
    setReviewing(true);
    update(next);
  }

  function update(next: Map<string, Selection>) {
    setAssignments(next);
    setPreview(null);
    setApproval(null);
    setError("");
  }

  function fill() {
    choose(new Map([...newest, ...every]));
  }

  async function perform(work: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try { await work(controller.signal); }
    catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not read the chosen runs.");
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function inspect(item: DatasetCase, selection: Selection) {
    void perform(async signal => {
      const snapshot = await evaluationsApi.snapshot(selection.runId, selection.outputSpanId || undefined, signal);
      if (signal.aborted) return;
      update(new Map(every).set(item.id, { ...selection, updatedAt: roster.updated.get(selection.runId)!, checked: checkSnapshot(item, snapshot) }));
      setPreview({ caseId: item.id, snapshot });
    });
  }

  function start() {
    if (blocker) return;
    void perform(async signal => {
      setApproval(null);
      const started = await evaluationsApi.start({
        datasetId: revision.datasetId, version: revision.version, name: name.trim(),
        assignments: revision.cases.flatMap((item, index) => {
          const selection = assignments.get(item.id);
          return selection ? [{ caseId: item.id, runId: selection.runId, expectedUpdatedAt: selection.updatedAt, expectedSnapshotTag: evidence[index]?.snapshotTag,
            ...(selection.outputSpanId ? { outputSpanId: selection.outputSpanId } : {}) }] : [];
        }),
        ...(assignments.size < revision.cases.length ? { allowMissing: true as const } : {}), ...(cases.length < revision.cases.length ? { caseIds: cases.map(item => item.id) } : {}),
        ...(limited ? { judgeConsent: { maxCalls: allowed!.maxCalls, maxCostUsd: allowed!.maxCostUsd }, ...(allowed!.reuse ? { reuseJudgeResults: true as const } : {}) } : plan.calls ? { allowModelJudges } : {}),
      }, signal);
      if (!signal.aborted) onStarted(started);
    });
  }

  const loading = candidates.isFetching || runs.isFetching;
  const chosenChoices = revision.cases.flatMap((item, index) => assignments.get(item.id)?.runId === choices[index].newest?.runId && assignments.has(item.id) ? [choices[index]] : []);
  const ambiguous = chosenChoices.filter(choice => choice.newer.length > 1).length, doubtful = chosenChoices.filter(choice => choice.newestInDoubt).length;
  let matchStatus: string;
  if (loading) matchStatus = requested ? "Checking selected captures…" : "Checking recent runs…";
  else if (runs.isError) matchStatus = "Could not load runs. Refresh to try again.";
  else if (requested && candidates.isError) matchStatus = "Could not verify the selected captures. Refresh or choose runs manually.";
  else if (proposed && !verified) matchStatus = "The captured runs no longer match this revision. Refresh or choose runs manually.";
  else if (verified) matchStatus = manual ? "Your manual selections take priority." : "Verified the captured runs for this revision. Review the selections before starting.";
  else if (!report) matchStatus = "Matching unavailable. Choose runs manually or refresh.";
  else {
    const samples = report.samples ? ` · ${plural(report.samples, "sample")} skipped` : "";
    const unavailable = report.unavailable ? ` · ${report.unavailable} unavailable` : "";
    matchStatus = `Checked ${report.hasMore ? "the latest " : ""}${plural(report.inspected, "run")}${samples}${unavailable}. Source runs, runs of the baseline and older runs are never chosen for you.`;
  }
  return <section aria-label="Start experiment" className="space-y-4 [overflow-wrap:anywhere]">
    <fieldset className="min-w-0 space-y-4" disabled={busy}>
      <div className="space-y-1">
        <p role="status" className="text-13 font-medium">{loading && !report ? "Looking for matching runs…" : `${assignments.size} of ${plural(cases.length, "case")} ${assignments.size === 1 ? "has" : "have"} a run`}</p>
        {!loading && !!report && !assignments.size && cases.length > 0 && <p className="evaluation-meta">No newer run has the same input as these cases. Run your agent with these inputs while it sends traces to Run Phantom, then refresh. You can also choose any run below.</p>}
        <ChosenRuns rows={[...assignments.values()].flatMap(({ runId }) => roster.byId.get(runId) ?? [])} />
        {!manual && ambiguous > 0 && <p className="evaluation-meta">{plural(ambiguous, "case")} {ambiguous === 1 ? "has" : "have"} more than one matching run. The newest is used.</p>}
        {doubtful > 0 && <p className="evaluation-caution">For {plural(doubtful, "case")}, a newer run could not be read, so the chosen run may not be the newest.</p>}
        {!loading && missing > 0 && assignments.size > 0 && <p className="evaluation-caution">{plural(missing, "case")} {missing === 1 ? "has" : "have"} no run. {missing === 1 ? "It" : "They"} will show as “Could not check” and block the release gate.</p>}
      </div>
      <details open={reviewing || !loading && !assignments.size} onToggle={event => setReviewing(event.currentTarget.open)}><summary>Review choices</summary><div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="evaluation-meta">Change the run or the response for any case.</span>
          <div className="flex items-center gap-1">
            <Button size="sm" variant="outline" disabled={loading || !fillable} onClick={fill}>Use newest runs{fillable > 0 && <span aria-hidden="true" className="text-rp-blue">({fillable})</span>}</Button>
            <Button size="icon" variant="ghost" aria-label="Refresh matches" title="Refresh matches" disabled={loading}
              onClick={() => { setApproval(null); if (!requested) void runs.refetch(); void candidates.refetch(); }}>
              <RefreshCw aria-hidden="true" className={loading ? "animate-spin motion-reduce:animate-none" : ""} />
            </Button>
          </div>
        </div>
        <p className="text-xs leading-relaxed text-rp-ink-muted" aria-live="polite">
          {matchStatus} Grading uses recorded responses without rerunning your agent.
        </p>
      </div>
      {roster.rows.length > OPTION_LIMIT && <Field label="Search captured runs" hint={`Showing ${Math.min(OPTION_LIMIT, visible.length)} of ${visible.length} results per case. Your selections stay visible.`}>
        <Input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Name, model or run ID" />
      </Field>}
      <div className="divide-y divide-rp-line border-y border-rp-line">
        {revision.cases.map((item, index) => {
          if (!chosen.has(item.id)) return null;
          const selection = assignments.get(item.id);
          return <div key={item.id} className="space-y-3 py-4">
            <CandidateSelect item={item} choice={choices[index]} sources={sources} selection={selection} roster={roster} visible={visible} ready={!!report}
              onChange={runId => {
                const next = new Map(every);
                if (runId) next.set(item.id, { runId, outputSpanId: "", updatedAt: roster.updated.get(runId)! });
                else next.delete(item.id);
                choose(next);
              }} />
            {selection && <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
              <div className="min-w-0 flex-[1_1_16rem]">
                <ResponseSpanSelect runId={selection.runId} value={selection.outputSpanId} label={`Response span for ${item.name}`}
                  onChange={outputSpanId => choose(new Map(every).set(item.id, { ...selection, outputSpanId, checked: undefined }))} />
              </div>
              <Button variant="outline" size="sm" className="sm:mt-6" aria-label={`Preview candidate for ${item.name}`}
                disabled={!roster.updated.has(selection.runId)} onClick={() => inspect(item, selection)}>Preview candidate</Button>
            </div>}
            {preview?.caseId === item.id && <SnapshotPreview snapshot={preview.snapshot} title="Candidate snapshot" />}
          </div>;
        })}
      </div>
      </details>
      {judged && <JudgeConsentPanel key={judgedKey} selection={judged} onChange={allow} />}
      {!limited && plan.calls > 0 && <>
        <JudgePreview plan={plan} />
        <label className="flex items-start gap-2 text-13 leading-relaxed">
          <input type="checkbox" className="mt-0.5" checked={allowModelJudges} disabled={stale || needsPreview || !assignments.size}
            onChange={event => setApproval(event.target.checked ? approvalKey : null)} />
          <span>Allow model judges to send selected trace data to the chosen providers
            <span className="mt-1 block text-xs text-rp-ink-muted">Each judge receives the case input, response and rubric using your saved key. You pay for these calls. Approval applies to this experiment only.</span>
          </span>
        </label>
      </>}
      {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={!!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={start}>{baselineId ? "Compare" : "Grade"} {plural(assignments.size, "run")}</Button>
        <DisabledReason id={reasonId} reason={!busy && blocker} />
        {busy && <p role="status" className="text-13">Reading the chosen runs…</p>}
      </div>
    </fieldset>
  </section>;
}
