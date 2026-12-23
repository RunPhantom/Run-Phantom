import { getDrizzleDb } from "../db";
import { namesAnotherCall } from "./turn-evidence";
import { claimsOf, traceState, type GradedTrace } from "./late-steps";
import { loadSnapshot } from "./loader";
import { runProblem } from "./run-problems";
import { boundRuleResult, evaluateRule, evaluatorVersion } from "./rules";
import { executeFrozen, type EndpointDispatch } from "./executor";
import { registeredExecutionDispatcher } from "./execution-endpoint";
import { type ExecutionStore, type ExecutionAuthority } from "./execution-store";
import { EXECUTION_LIMITS as L, type DatasetExecution, type ExecutionAttempt, type ExecutionCase, type TraceState } from "./execution-protocol";
import type { TraceWait, WaitForTraces } from "./trace-wait";
import type { Snapshot } from "./protocol";
import { EvaluationError } from "./validation";
import { emptyReplyGap } from "./empty-reply";

const INCOMPLETE = "The recorded run is incomplete, partly hidden, or has another input than the case";

function unavailable(item: ExecutionCase, reason: string): ExecutionCase["grading"] {
  return { status: "inconclusive", runId: null, reason, checks: item.case.rules.map(rule => boundRuleResult({
    status: "inconclusive", source: rule.kind === "rubric" ? "llm" : "code", evaluatorVersion: evaluatorVersion(rule),
    score: null, reason, actual: null, expected: rule, spanIds: [], redacted: false, truncated: false,
  })) };
}
type Capture = { attempt: ExecutionAttempt; runId: string | null; snapshot: Snapshot | null; reason: string;
  /** Set once the trace belongs to this attempt alone, also when it is too incomplete to grade here. */
  attributed?: { snapshot: Snapshot; state: TraceState } };
/** A trace that provably came from this case's own call, frozen in the moment it was graded. */
export interface CapturedCase { caseId: string; snapshot: Snapshot; graded: GradedTrace }
export interface CoordinatorOptions {
  signal?: AbortSignal; dispatch?: EndpointDispatch; refusal?: () => string | null; callTimeoutMs?: number;
  /** Without it, only what had arrived when the agent replied is graded. */
  wait?: { waitMs: number; waitForTraces: WaitForTraces;
    /** Wait to the end, also when every trace already looks finished. */
    full?: boolean };
  /** Called in the same turn as the grading, so nothing can arrive in between. */
  captured?: (cases: CapturedCase[], problems: ReadonlyMap<string, string>) => void;
}

/** Whether the trace is whole, as far as its own steps can tell. An exporter that sends in batches may still hold the rest. */
function whole(runId: string): boolean {
  try { const { complete, toolsComplete } = loadSnapshot(runId); return complete && toolsComplete; } catch { return true; }
}
const FULL_WAIT_POLL_MS = 200;
export interface Settled { claims: Map<string, Set<string>>; conflicting: Set<string>; growing: Set<string> }
/** Starts after the last reply and never sends anything. Every run that ever claimed an attempt stays on record. */
export async function settleTraces(ids: string[], { waitMs, waitForTraces, full }: NonNullable<CoordinatorOptions["wait"]>, signal: AbortSignal, assertCurrent: () => void): Promise<Settled> {
  const deadline = performance.now() + waitMs, claims = new Map(ids.map(id => [id, new Set<string>()])), conflicting = new Set<string>();
  let quiet = new Map<string, TraceWait>(), latest: ReadonlyMap<string, TraceWait> = new Map();
  const same = (left: TraceWait | undefined, right: TraceWait) => !!left && left.runId === right.runId && left.updatedAt === right.updatedAt && left.spanCount === right.spanCount;
  for (;;) {
    latest = await waitForTraces(ids, { waitMs: Math.max(0, deadline - performance.now()), quietMs: L.TRACE_QUIET_MS, signal, assertCurrent });
    const settled = new Map<string, TraceWait>();
    for (const [id, item] of latest) {
      if (item.runId !== null) claims.get(id)!.add(item.runId);
      if (item.status === "conflicting") conflicting.add(id);
      // The last look can be too short to see another quiet time, but an unchanged trace has not lost the one it had.
      if (item.status === "settled" || same(quiet.get(id), item)) settled.set(id, item);
    }
    quiet = settled;
    const left = deadline - performance.now();
    if (left <= 0 || !full && [...settled.values()].every(item => whole(item.runId!))) break;
    // A conflict is an answer at once, so without this pause a full wait would ask again without end.
    if (full) await Bun.sleep(Math.min(FULL_WAIT_POLL_MS, left));
    signal.throwIfAborted();
  }
  return { claims, conflicting, growing: new Set([...latest].filter(([id, item]) => item.status === "unsettled" && !quiet.has(id)).map(([id]) => id)) };
}

/** The native runtime owns admission, the database lease and dispatch permissions. */
export async function coordinateExecution(id: string, token: string, store: ExecutionStore, authority: ExecutionAuthority,
  options: CoordinatorOptions = {}): Promise<DatasetExecution> {
  const db = getDrizzleDb().$client;
  const current = () => { authority.assertCurrent(); store.assertDatabase(getDrizzleDb().$client); };
  current();
  const frozen = store.get(id);
  if (!["queued", "running"].includes(frozen.status)) return frozen;
  if (frozen.status !== "queued") throw new EvaluationError("Execution is already owned by an active coordinator", 409);
  if (!frozen.cases.length || frozen.cases.length > L.MAX_CASES || frozen.cases.some(item => item.attempts.length < 1 || item.attempts.length > L.MAX_ATTEMPTS || item.case.rules.length < 1 || item.case.rules.length > 8)) throw new EvaluationError("Execution population is unavailable", 409);
  const { dispatch: endpoint, refusal } = options.dispatch ? { dispatch: options.dispatch, refusal: options.refusal }
    : registeredExecutionDispatcher(frozen.request.endpointName, frozen.id);
  const controller = new AbortController(), abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true }); if (options.signal?.aborted) abort();
  const preexisting = new Set<string>();
  // An agent may echo the identity as its event ID, its replay ID, or both. Two claims are enough to prove a conflict.
  const claims = (attemptId: string) => claimsOf(db, attemptId);
  const observedClaims = new Map<string, Set<string>>();
  const originals = new Set(frozen.cases.flatMap(item => item.case.sourceRunId === null ? [] : [item.case.sourceRunId]));
  const guarded: EndpointDispatch = async (...args) => {
    current();
    const attempt = args[2];
    if (claims(attempt.id).size) preexisting.add(attempt.id);
    const unsent = (notSent: string) => ({ status: "unavailable" as const, runId: null, actualCostUsd: null, notSent });
    // The ledger must not record a dispatch that the operator has already withdrawn.
    const refused = refusal?.() ?? null;
    if (refused !== null) return unsent(refused);
    if (!store.begin(frozen.id, attempt.id, token)) return unsent("The execution stopped or reached its time limit before this request was sent");
    const result = await endpoint(...args);
    current();
    observedClaims.set(attempt.id, claims(attempt.id));
    // The endpoint response cannot authorize a capture identity or a provider cost.
    return { ...result, runId: null };
  };
  try {
    const result = await executeFrozen(frozen, guarded, { signal: controller.signal, callTimeoutMs: options.callTimeoutMs, publish: value => {
      current();
      // Grade the entire bounded roster before the single terminal population commit.
      if (value.status === "running" && !store.publish(value, token)) controller.abort();
    } });
    current();
    const answered = result.cases.flatMap(item => item.attempts.filter(attempt => attempt.status === "transport_success").map(attempt => attempt.id));
    const settled = options.wait && options.wait.waitMs > 0 && result.status === "completed" && answered.length
      ? await settleTraces(answered, options.wait, controller.signal, current) : null;
    // From here to the end nothing waits, so no step can arrive between the decision and the record.
    current();
    const captures = new Map<string, Capture>(), counts = new Map<string, number>();
    const finalClaims = new Map<string, Set<string>>();
    // Count every exact claim before grading. A last-writer run event or replay map
    // must not leave a later case passing while an earlier conflicting case fails closed.
    for (const item of result.cases) for (const attempt of item.attempts) if (attempt.status === "transport_success") {
      current();
      finalClaims.set(attempt.id, claims(attempt.id));
      for (const runId of new Set([...finalClaims.get(attempt.id)!, ...observedClaims.get(attempt.id) ?? [], ...settled?.claims.get(attempt.id) ?? []])) counts.set(runId, (counts.get(runId) ?? 0) + 1);
    }
    for (const item of result.cases) for (const attempt of item.attempts) {
      const capture: Capture = { attempt, runId: null, snapshot: null, reason: "Dispatch did not supply a complete attributed capture" };
      captures.set(attempt.id, capture);
      if (attempt.status !== "transport_success" || result.status !== "completed" || controller.signal.aborted) continue;
      current();
      try {
        const final = finalClaims.get(attempt.id)!, observed = observedClaims.get(attempt.id)!;
        if (preexisting.has(attempt.id)) { capture.reason = "Capture identity existed before dispatch"; continue; }
        if (!final.size) { capture.reason = "No captured trace carries this attempt's replayRunId in runphantom.replay.run_id or runphantom.event.id"; continue; }
        const seen = new Set([...final, ...observed, ...settled?.claims.get(attempt.id) ?? []]);
        if (final.size > 1 || observed.size > 1 || settled && (seen.size > 1 || settled.conflicting.has(attempt.id))) { capture.reason = "This attempt's replayRunId appears in more than one captured trace"; continue; }
        const [runId] = final;
        if (settled?.growing.has(attempt.id)) { capture.reason = "New steps were still arriving when the wait ended"; continue; }
        if (!settled && !observed.size) { capture.reason = "The captured trace arrived after the agent responded"; continue; }
        const row = db.query("SELECT id,started_at FROM runs WHERE id=?").get(runId) as { id: string; started_at: number | null } | null;
        if (!row || !settled && !observed.has(runId)) { capture.reason = "The captured trace attribution changed after the agent responded"; continue; }
        capture.runId = row.id;
        if (originals.has(row.id)) { capture.reason = "The agent returned the run that the case was made from, not a new one"; continue; }
        const timing = db.query("SELECT count(*) n,min(start_time_ms) started,max(end_time_ms) ended FROM spans WHERE run_id=?").get(row.id) as { n: number; started: number | null; ended: number | null };
        if (attempt.startedAt === null || !Number.isSafeInteger(row.started_at) || row.started_at! < attempt.startedAt || !timing.n ||
          !Number.isSafeInteger(timing.started) || timing.started! < attempt.startedAt || !Number.isSafeInteger(timing.ended) || timing.ended! > Date.now()) {
          capture.reason = "The recorded times do not show that this run was made by this call"; continue;
        }
        if (namesAnotherCall(db, row.id, attempt.id)) { capture.reason = "Some steps in this trace name another call. Put only the steps of one call in a trace, and give them the replayRunId that was received."; continue; }
        const snapshot = loadSnapshot(row.id);
        capture.attributed = { snapshot, state: traceState(db, row.id)! };
        if (!snapshot.complete || !snapshot.output.complete || snapshot.redacted || snapshot.truncated || snapshot.input !== item.case.input) {
          capture.reason = snapshot.complete ? emptyReplyGap(snapshot.output) ?? INCOMPLETE : INCOMPLETE; continue;
        }
        capture.snapshot = snapshot;
      } catch { capture.reason = "The recorded run could not be read or is too large"; }
    }
    current();
    const frozenCases: CapturedCase[] = [];
    for (const item of result.cases) {
      const successful = item.attempts.find(attempt => attempt.status === "transport_success"), capture = successful ? captures.get(successful.id) : undefined;
      item.grading = unavailable(item, capture?.reason ?? "No finished call with a recorded run");
      if (!capture || capture.runId === null) continue;
      const alone = counts.get(capture.runId) === 1;
      if (capture.attributed && alone) frozenCases.push({ caseId: item.case.id, snapshot: capture.attributed.snapshot, graded: { runId: capture.runId, attemptId: capture.attempt.id, ...capture.attributed.state } });
      if (!capture.snapshot) continue;
      if (!alone) { item.grading = unavailable(item, "One captured run is attributed to multiple planned attempts"); continue; }
      const checks = item.case.rules.map(rule => {
        const result = evaluateRule(rule, capture.snapshot!);
        return rule.kind === "rubric" ? { ...result, source: "llm" as const, evaluatorVersion: evaluatorVersion(rule) } : result;
      });
      const status = checks.some(check => check.status === "fail") ? "fail" : checks.some(check => check.status === "inconclusive") ? "inconclusive" : "pass";
      item.grading = { status, checks, runId: capture.runId, reason: "Graded the complete fresh capture against frozen case rules", evidence: capture.attributed!.state };
      successful!.runId = capture.runId;
    }
    current();
    if (store.publish(result, token) && result.status === "completed") {
      const usable = new Set(frozenCases.map(item => item.caseId));
      options.captured?.(frozenCases, new Map(result.cases.filter(item => !usable.has(item.case.id)).map(item => [item.case.id, runProblem(item)])));
    }
    return store.get(id);
  } finally { options.signal?.removeEventListener("abort", abort); }
}
