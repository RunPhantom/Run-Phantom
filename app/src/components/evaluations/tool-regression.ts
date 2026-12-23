import { ListChecks } from "lucide-react";
import { EVALUATION_LIMITS, UNAVAILABLE_EVIDENCE, type Rule, type Snapshot } from "../../../../src/evaluations/protocol";
import { redactText } from "../../../../src/verification/serialization";
import { traceSpanPath } from "../../utils/navigation";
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

// A link selects evidence. Only the daemon's snapshot can supply a tool name.
export function toolRegression(params: URLSearchParams, snapshot: Snapshot) {
  const runs = params.getAll("runId"), spans = params.getAll("toolSpanId");
  if (runs.length !== 1 || spans.length !== 1 || !usable(runs[0]) || !usable(spans[0]) || runs[0] !== snapshot.runId
    || !snapshot.complete || !snapshot.toolsComplete && !snapshot.modelCallMissing || snapshot.input === null || snapshot.redacted || snapshot.truncated) return null;
  const matches = snapshot.tools.filter(tool => tool.spanId === spans[0]);
  if (matches.length !== 1) return null;
  const { spanId, name, error } = matches[0];
  if (!usable(name) || name === "Unavailable") return null;
  const rules: Rule[] = [{ kind: "tools", operation: "required", names: [name] }, { kind: "errors", max: 0 }];
  const suggested = `Require ${name}`;
  const caseName = suggested.length <= EVALUATION_LIMITS.MAX_NAME ? suggested : name;
  return { toolName: name, caseName, failed: error, rules, href: traceSpanPath("/runs", snapshot.runId, spanId) };
}
