import { describe, expect, test } from "bun:test";
import { toolRegression, toolRegressionAction } from "../app/src/components/evaluations/tool-regression";
import type { SpanActionContext } from "../app/src/components/run-detail/span-actions";
import { snapshotRun } from "../src/evaluations/snapshot";
import { evaluateRule } from "../src/evaluations/rules";
import { parseRule } from "../src/evaluations/validation";
import type { Snapshot, SnapshotSpan } from "../src/evaluations/protocol";

const params = new URLSearchParams({ runId: "trace", toolSpanId: "call" });
const root = {
  id: "root", run_id: "trace", span_type: "AGENT_ROOT", name: "Shop", status: "OK",
  input_payload: "Issue a refund.", output_payload: "Done.", start_time_ms: 1, end_time_ms: 8, attributes: null,
} satisfies SnapshotSpan;
const call = {
  ...root, id: "call", parent_span_id: "root", span_type: "TOOL_CALL", status: "ERROR", name: "ai.toolCall",
  input_payload: '{"privateOrderId":123}', output_payload: null, attributes: '{"ai.toolCall.name":"issue_refund"}', start_time_ms: 2, end_time_ms: 6,
} satisfies SnapshotSpan;
const captured = (changes: Partial<SnapshotSpan> = {}) => snapshotRun({ id: "trace" }, [root, { ...call, ...changes }]);

describe("tool regression drafts", () => {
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

  test("uses the normalized tool identity and flags the original failure without copying arguments", () => {
    const source = captured();
    const draft = toolRegression(params, source)!;
    expect(draft.toolName).toBe("issue_refund");
    expect(draft.caseName).toBe("Require issue_refund");
    expect(draft.href).toBe("/runs/trace/span/call");
    expect(draft.failed).toBe(true);
    expect(JSON.stringify(draft)).not.toContain("privateOrderId");
    const rules = draft.rules.map(parseRule);
    expect(rules.map(rule => evaluateRule(rule, source).status)).toEqual(["pass", "fail"]);
    expect(rules.map(rule => evaluateRule(rule, captured({ status: "OK" })).status)).toEqual(["pass", "pass"]);
    expect(rules.map(rule => evaluateRule(rule, snapshotRun({ id: "trace" }, [root])).status)).toEqual(["fail", "pass"]);
    const name = "x".repeat(128);
    expect(toolRegression(params, captured({ name, attributes: null }))?.caseName).toBe(name);
  });

  test("ignores conflicting link identities, stale sources and ambiguous or withheld evidence", () => {
    const source = captured();
    for (const query of ["runId=trace", "toolSpanId=call", "runId=other&toolSpanId=call", "runId=trace&toolSpanId=root",
      "runId=trace&toolSpanId=call&toolSpanId=call", "runId=trace&runId=other&toolSpanId=call"]) {
      expect(toolRegression(new URLSearchParams(query), source)).toBeNull();
    }
    const tool = source.tools[0];
    for (const patch of [
      { redacted: true }, { truncated: true }, { complete: false }, { toolsComplete: false },
      { input: null }, { tools: [tool, tool] }, { tools: [] },
      ...["", " ", " misleading", "foo\nbar", "Unavailable", "[REDACTED]", "x".repeat(129)].map(name => ({ tools: [{ ...tool, name }] })),
    ] satisfies Partial<Snapshot>[]) {
      expect(toolRegression(params, { ...source, ...patch })).toBeNull();
    }
    expect(toolRegression(params, captured({ input_payload: '{"password":"never disclose this"}' }))).toBeNull();
  });
});
