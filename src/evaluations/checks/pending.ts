import type { CheckModule, NewCodeRule } from "../protocol";
import { EvaluationError } from "../validation-primitives";

export const NOT_AVAILABLE = "This check is not available yet";

/** Refused when saved. A rule that reaches the evaluator another way stays unknown, so it can never pass. */
export function pending<R extends NewCodeRule>(check: CheckModule<R>): CheckModule<R> {
  return { ...check, parse() { throw new EvaluationError(NOT_AVAILABLE); }, evaluate: () => ({ status: "inconclusive", reason: NOT_AVAILABLE }) };
}
