import { describe, expect, test } from "bun:test";
import { toolRegressionAction } from "../app/src/components/evaluations/tool-regression";
import type { SpanActionContext } from "../app/src/components/run-detail/span-actions";
import type { SnapshotSpan } from "../src/evaluations/protocol";

const root = {
  id: "root", run_id: "trace", span_type: "AGENT_ROOT", name: "Shop", status: "OK",
  input_payload: "Issue a refund.", output_payload: "Done.", start_time_ms: 1, end_time_ms: 8, attributes: null,
} satisfies SnapshotSpan;
const call = {
  ...root, id: "call", parent_span_id: "root", span_type: "TOOL_CALL", status: "ERROR", name: "ai.toolCall",
  input_payload: '{"privateOrderId":123}', output_payload: null, attributes: '{"ai.toolCall.name":"issue_refund"}', start_time_ms: 2, end_time_ms: 6,
} satisfies SnapshotSpan;

describe("the regression action on a tool step", () => {
  test("the action links a tool by exact identities only, including URL delimiters", () => {
    const runId = "a&runId=b", id = "x?y#z";
    let url = "";
    const context: SpanActionContext = {
      runId, spans: [], navigate: path => { url = String(path); },
      span: { ...call, id, run_id: runId, duration_ms: 4, model: null, provider: null, input_tokens: null, output_tokens: null },
    };
    expect(toolRegressionAction.when?.(context)).toBe(true);
    void toolRegressionAction.run(context);
    expect(url).toBe("/evaluations/cases/new?runId=a%26runId%3Db&toolSpanId=x%3Fy%23z");
    for (const span_type of ["AGENT_ROOT", "LLM_GENERATION", "RETRIEVAL", null]) {
      expect(toolRegressionAction.when?.({ ...context, span: { ...context.span, span_type } })).toBe(false);
    }
    for (const id of ["", ".", "..", "[REDACTED]", "password=private-value"]) {
      expect(toolRegressionAction.when?.({ ...context, span: { ...context.span, id } })).toBe(false);
    }
    expect(toolRegressionAction.when?.({ ...context, runId: "unrelated" })).toBe(false);
  });
});
