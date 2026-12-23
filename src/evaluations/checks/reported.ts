import type { CheckModule, ReportedRule } from "../protocol";
import { EvaluationError } from "../validation-primitives";
import { NOT_AVAILABLE } from "./pending";

export const reportedCheck: CheckModule<ReportedRule> = {
  kind: "reported", version: "reported:1",
  parse() { throw new EvaluationError(NOT_AVAILABLE); },
  evaluate: () => ({ status: "inconclusive", reason: NOT_AVAILABLE }),
  label: ({ name, minScore }) => `Reported by your code: ${name}${minScore === undefined ? "" : `, score at least ${minScore}`}`,
  schema: { type: "object", required: ["kind", "name"], additionalProperties: false, properties: {
    kind: { const: "reported" }, name: { type: "string", minLength: 1, maxLength: 128 }, minScore: { type: "number", minimum: 0, maximum: 1 }, checkerVersion: { type: "string", minLength: 1, maxLength: 64 },
  } },
};
