import { plural } from "./checks/parsing";
import type { RuleResult } from "./protocol";
import { loadReviewEvidence } from "./run-review/evidence";
import { reviewFacts } from "./run-review/facts";
import { REVIEW_QUESTIONS } from "./run-review/questions";
import type { AiReview, ReviewFinding } from "./run-review/types";
import { EvaluationError } from "./validation-primitives";

/** A result of a review has the title of its first problem in `actual`, or the area that could not be checked. */
export const REVIEW_VERSION = "review:1";
/** The question that closes the gap when facts could not compare the reply with anything. */
const HAS_SOURCE = REVIEW_QUESTIONS.find(question => question.id === "supported-claims")!.met;

const answer = (status: RuleResult["status"], reason: string, source: RuleResult["source"] = "code"): RuleResult =>
  ({ status, source, evaluatorVersion: REVIEW_VERSION, score: null, reason, actual: null, expected: null, spanIds: [], redacted: false, truncated: false });
function failed([first, ...more]: readonly ReviewFinding[], source: RuleResult["source"]): RuleResult {
  return { ...answer("fail", `${first.title}. ${first.detail}${more.length ? ` And ${plural(more.length, "more problem")}.` : ""}`, source), actual: first.title, spanIds: first.steps.map(step => step.spanId) };
}

/** What Review run finds without a model. */
export function reviewByFacts(runId: string): RuleResult {
  let facts: ReturnType<typeof reviewFacts>;
  try { facts = reviewFacts(loadReviewEvidence(runId)); }
  catch (error) { if (error instanceof EvaluationError) return answer("inconclusive", "The steps of this run could not be read."); throw error; }
  const problems = facts.findings.filter(finding => finding.level === "problem"), gaps = facts.areas.filter(area => area.state === "notChecked"), gap = gaps.find(area => area.area !== "claims") ?? gaps[0];
  if (problems.length) return failed(problems, "code");
  if (!facts.finished) return answer("inconclusive", "This run is still working.");
  return gap ? { ...answer("inconclusive", `No problem was found, but not everything could be checked. ${gap.text}`), actual: gap.area } : answer("pass", "No problem was found.");
}
/** `facts` found no problem. A problem that the model reported only once is not enough to fail a run. */
export function reviewByModel(facts: RuleResult, asked: { review: AiReview } | { reason: string }): RuleResult {
  if ("reason" in asked) return answer("inconclusive", asked.reason);
  const { findings, met, unconfirmed } = asked.review;
  if (findings.length) return unconfirmed ? answer("inconclusive", `The model reported a problem and could not be asked a second time. ${findings[0].title}.`, "llm") : failed(findings, "llm");
  if (!met.length) return answer("inconclusive", "The model could not answer any question about this run.", "llm");
  return facts.actual === "claims" && met.includes(HAS_SOURCE) ? answer("pass", "No problem was found.", "llm") : { ...facts, source: "llm" };
}
