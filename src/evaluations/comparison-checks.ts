import { ComparisonError } from "../prompts/comparison-protocol";
import type { ComparisonAttempt, ComparisonReceipt } from "../prompts/comparison-types";
import { promptId, PromptRegistryError } from "../prompts/protocol";
import { isReply, promptSnapshot } from "./prompt-reply";
import { EVALUATION_LIMITS as L, type ComparisonCheckResult, type Rule, type RuleResult, type Status } from "./protocol";
import { evaluateRule } from "./rules";
import { parseRule } from "./validation";
import { array, EvaluationError, fields, object } from "./validation-primitives";

const verdict = (checks: readonly RuleResult[]): Status => checks.some(check => check.status === "fail") ? "fail" : checks.every(check => check.status === "pass") ? "pass" : "inconclusive";
function checkAttempt(attempt: ComparisonAttempt, rules: readonly Rule[]): RuleResult[] {
  const reply = attempt.status === "completed" && isReply(attempt.payload) ? attempt.payload : null;
  const snapshot = promptSnapshot(reply, attempt.startedAt !== null && attempt.finishedAt !== null ? attempt.finishedAt - attempt.startedAt : null);
  return rules.map(rule => {
    const result = evaluateRule(rule, snapshot);
    if (result.status !== "inconclusive") return result;
    if (!reply) return { ...result, reason: "This model gave no answer to check" };
    return rule.kind === "rubric" ? { ...result, reason: "A model judge is not run here. Run the prompt on a dataset to use it." } : result;
  });
}
/** Worked out each time it is asked for. Nothing is stored and no model is called. */
export function checkComparison(value: unknown, read: (id: string) => ComparisonReceipt): ComparisonCheckResult {
  const body = object(value); fields(body, ["comparisonId", "rules"]);
  const rules = array(body.rules, "checks", L.MAX_RULES, 1).map(parseRule);
  let receipt: ComparisonReceipt;
  try { receipt = read(promptId(body.comparisonId)); }
  catch (cause) {
    if (cause instanceof ComparisonError || cause instanceof PromptRegistryError) throw new EvaluationError(cause.message, cause.status);
    throw cause;
  }
  if (receipt.tombstone) throw new EvaluationError("This comparison was removed", 409);
  return { attempts: receipt.attempts.map(attempt => {
    const checks = checkAttempt(attempt, rules);
    return { position: attempt.position, provider: attempt.provider, model: attempt.model, status: verdict(checks), checks };
  }) };
}
