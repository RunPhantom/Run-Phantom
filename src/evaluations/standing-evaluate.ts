import type { Database } from "bun:sqlite";
import { normalizeStoredSpan } from "../spans/normalize";
import { captureCompletion } from "../spans/normalized";
import { structurallyEqual } from "../verification/predicates";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";
import { judgeEvidence } from "./judge-request";
import { loadSnapshot } from "./loader";
import { EVALUATION_LIMITS as L, type RuleResult, type Snapshot, type StandingRule, type Status } from "./protocol";
import { evaluateRule } from "./rules";
import { endingGap } from "./run-ending";
import { REVIEW_VERSION, reviewByFacts, UNREAD } from "./standing-review";
import type { RunHead } from "./standing-runs";
import { EvaluationError } from "./validation-primitives";

/** `asks` is set while only a model can decide. */
export interface StandingOutcome { status: Status; notFinished: boolean; checks: RuleResult[]; asks?: true }
/** The rules of a check are stored once, with the check, so the results leave them out. */
export type RunEvidence = { snapshot: Snapshot } | { problem: string; notFinished: boolean };

/** Reading happens on the daemon's own thread, so one huge run may not hold up the runs that are arriving. */
const MAX_READ_BYTES = 8 * 1024 * 1024;
const NOT_FINISHED = "The run did not record its end, so later steps may be missing.";

function endUnverified(db: Database, runId: string): boolean {
  const roots = db.query(`SELECT CASE WHEN octet_length(attributes)<=${L.MAX_PAYLOAD_BYTES} THEN attributes END attributes FROM spans
    WHERE run_id=? AND parent_span_id IS NULL AND span_type='AGENT_ROOT'`).all(runId) as Array<{ attributes: string | null }>;
  return roots.some(({ attributes }) => {
    try { return captureCompletion(normalizeStoredSpan({ name: "", span_type: "AGENT_ROOT", input_payload: null, output_payload: null, attributes }).normalized.capture) !== null; }
    catch { return true; }
  });
}

/** Null when the run is not the agent's own, which only its snapshot can say. */
export function readRunEvidence(db: Database, run: RunHead): RunEvidence | null {
  if (!run.finished) return { problem: NOT_FINISHED, notFinished: true };
  if (endUnverified(db, run.id)) return { problem: "This capture cannot show whether the run finished.", notFinished: true };
  try {
    const snapshot = loadSnapshot(run.id, undefined, { remainingSpans: L.MAX_SPANS, remainingBytes: MAX_READ_BYTES });
    return snapshot.origin === "promptRun" ? null : { snapshot };
  } catch (error) {
    if (!(error instanceof EvaluationError)) throw error;
    return { problem: error.status === 413 ? "This run is too large to check as it arrives. Check it in an experiment." : "The steps of this run could not be read.", notFinished: false };
  }
}

const unanswered = (rule: StandingRule, reason: string): RuleResult => ({ status: "inconclusive", source: "code", evaluatorVersion: rule.kind === "review" ? REVIEW_VERSION : evaluatorVersion(rule), score: null, reason, actual: null, expected: null, spanIds: [], redacted: false, truncated: false });
const notAsked = (rule: StandingRule) => unanswered(rule, "The model was not asked, because another check already decided this run.");
/** Whether a model may be asked, and so whether limits are needed. */
const asksModel = (rule: StandingRule): boolean => rule.kind === "rubric" || rule.kind === "review" && rule.askModel;
/** The same answer for every rule, for a run that no rule could be applied to. */
export function refusedOutcome(rules: readonly StandingRule[], reason: string, notFinished = false): StandingOutcome {
  return { status: "inconclusive", notFinished, checks: rules.map(rule => unanswered(rule, reason)) };
}
/** Whether no other check can pass this run while a judge can still fail it, because it broke off or a part of it was not recorded. */
function onlyFails(rule: StandingRule, { snapshot }: { snapshot: Snapshot }): boolean {
  if (rule.kind !== "rubric" || evaluatorVersion(rule) !== EVIDENCE_RUBRIC_EVALUATOR_VERSION) return false;
  const evidence = judgeEvidence(rule, snapshot, snapshot.input);
  return evidence.gap === null && (evidence.missing !== undefined || endingGap(snapshot) !== null);
}
/** The evaluator is the one experiments use. Only a run that ended can pass or fail. */
export function evaluateStanding(rules: readonly StandingRule[], evidence: RunEvidence): StandingOutcome {
  if ("problem" in evidence) return refusedOutcome(rules, evidence.problem, evidence.notFinished);
  const checks = rules.map(rule => {
    if (rule.kind === "rubric") return notAsked(rule);
    if (rule.kind === "review") return reviewByFacts(evidence.snapshot.runId);
    const result = evaluateRule(rule, evidence.snapshot);
    return structurallyEqual(result.expected, rule) ? { ...result, expected: null } : result;
  });
  // Nobody pays for an answer that cannot change the result.
  const broken = rules.some(rule => onlyFails(rule, evidence));
  const asks = rules.some(asksModel) && rules.every((rule, index) => rule.kind === "rubric" || checks[index].status === "pass" || broken && checks[index].status === "inconclusive" || rule.kind === "review" && checks[index].status !== "fail" && checks[index].actual !== UNREAD);
  return { status: decided(checks), notFinished: false, checks, ...(asks ? { asks } : {}) };
}
export const decided = (checks: readonly RuleResult[]): Status => checks.some(check => check.status === "fail") ? "fail" : checks.every(check => check.status === "pass") ? "pass" : "inconclusive";
