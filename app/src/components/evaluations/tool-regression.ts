import { ListChecks } from "lucide-react";
import { EVALUATION_LIMITS, UNAVAILABLE_EVIDENCE } from "../../../../src/evaluations/protocol";
import { redactText } from "../../../../src/verification/serialization";
import type { SpanAction } from "../run-detail/span-actions";

function usable(value: string): boolean {
  return !!value && value !== "." && value !== ".." && value.length <= EVALUATION_LIMITS.MAX_NAME && value === value.trim()
    && !value.includes(String.fromCharCode(0)) && !/[\r\n]/.test(value) && !UNAVAILABLE_EVIDENCE.test(value) && redactText(value) === value;
}

export const toolRegressionAction: SpanAction = {
  id: "evaluations:tool-regression",
  label: "Create regression case",
  icon: ListChecks,
  when: ({ span, runId }) => span.span_type === "TOOL_CALL" && span.run_id === runId && usable(runId) && usable(span.id),
  run: ({ span, runId, navigate }) => navigate(`/evaluations/cases/new?${new URLSearchParams({ runId, toolSpanId: span.id })}`),
};
