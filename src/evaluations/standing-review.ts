import { plural } from "./checks/parsing";
import type { RuleResult } from "./protocol";
import { loadReviewEvidence } from "./run-review/evidence";
import { reviewFacts } from "./run-review/facts";
import { REVIEW_QUESTIONS } from "./run-review/questions";
import type { AiReview, ReviewFinding } from "./run-review/types";
import { EvaluationError } from "./validation-primitives";

/** A result of a review has the title of its first problem in `actual`, or what could not be checked: the questions that close every gap, or an area. */
export const REVIEW_VERSION = "review:1";
/** Whether the model answered every question that the facts left open. An area has no question, so nothing closes it. */
const closes = (open: string, met: readonly string[]): boolean => open.split(", ").every(id => { const question = REVIEW_QUESTIONS.find(item => item.id === id); return !!question && met.includes(question.met); });

const answer = (status: RuleResult["status"], reason: string, source: RuleResult["source"] = "code"): RuleResult =>
  ({ status, source, evaluatorVersion: REVIEW_VERSION, score: null, reason, actual: null, expected: null, spanIds: [], redacted: false, truncated: false });
function failed([first, ...more]: readonly ReviewFinding[], source: RuleResult["source"]): RuleResult {
  // The count differs from run to run, and Repeated errors groups by this.
  const problem = first.title.replace(/ failed \d+ times/, " failed").replace(/\b\d+ times\b/, "several times").replace(/\bfor \d+ of \S+ items/, "for some items");
  return { ...answer("fail", `${first.title}. ${first.detail}${more.length ? ` And ${plural(more.length, "more problem")}.` : ""}`, source), actual: problem, spanIds: first.steps.map(step => step.spanId) };
}

/** The review itself could not read the run, so a model is not asked either. */
export const unread = (): RuleResult => ({ ...answer("inconclusive", "The steps of this run could not be read."), actual: UNREAD });
export const UNREAD = "unread";
/** What Review run finds without a model. */
export function reviewByFacts(runId: string): RuleResult {
  let facts: ReturnType<typeof reviewFacts>;
  try { facts = reviewFacts(loadReviewEvidence(runId)); }
  catch (error) {
    // Other checks look at the same run, and a trace that nobody can read must not take their results along.
    if (!(error instanceof EvaluationError)) console.error("[runphantom] A run could not be reviewed.", error);
    return unread();
  }
  const problems = facts.findings.filter(finding => finding.level === "problem"), gaps = facts.areas.filter(area => area.state === "notChecked"), gap = gaps.find(area => !area.closedBy) ?? gaps[0];
  if (problems.length) return failed(problems, "code");
  if (!facts.finished) return answer("inconclusive", "This run is still working.");
  return gap ? { ...answer("inconclusive", `No problem was found, but not everything could be checked. ${gap.text}`), actual: gap.closedBy ? gaps.map(area => area.closedBy).join(", ") : gap.area } : answer("pass", "No problem was found.");
}
/** `facts` found no problem. A problem that the model reported only once is not enough to fail a run. */
export function reviewByModel(facts: RuleResult, asked: { review: AiReview } | { reason: string }): RuleResult {
  if ("reason" in asked) return answer("inconclusive", asked.reason);
  const { findings, met, unconfirmed } = asked.review;
  if (findings.length) return unconfirmed ? answer("inconclusive", `The model reported a problem and could not be asked a second time. ${findings[0].title}.`, "llm") : failed(findings, "llm");
  if (!met.length) return answer("inconclusive", "The model could not answer any question about this run.", "llm");
  return typeof facts.actual === "string" && closes(facts.actual, met) ? answer("pass", "No problem was found.", "llm") : { ...facts, source: "llm" };
}
