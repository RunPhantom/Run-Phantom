import { describe, expect, test } from "bun:test";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import type { Rule, Snapshot } from "../src/evaluations/protocol";
import { parseOtlpRequest } from "../src/parse";

type Attributes = Record<string, string | string[]>;
interface Captured { id: string; parent?: string; attributes: Attributes; start?: number; end?: number }

const INPUT = "Wait, how much would I get back?";
const agent: Captured = { id: "root", start: 1, end: 100, attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": "You would get $249 back." } };
const model = (id: string, attributes: Attributes, more: Partial<Captured> = {}): Captured =>
  ({ id, parent: "root", start: 10, end: 20, ...more, attributes: { "gen_ai.operation.name": "chat", ...attributes } });
const refund = (attributes: Attributes = {}, more: Partial<Captured> = {}): Captured =>
  ({ id: "refund", parent: "root", start: 21, end: 30, ...more, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", ...attributes } });

/** Read through the OTLP parser so each case uses the attributes a real exporter would leave in the database. */
function snapshot(...captured: Captured[]): Snapshot {
  const wire = captured.map(({ id, parent, attributes, start = 1, end = 100 }) => ({ traceId: "run", spanId: id, parentSpanId: parent, name: id, status: { code: 1 },
    startTimeUnixNano: String(start * 1_000_000), endTimeUnixNano: String(end * 1_000_000),
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: Array.isArray(value)
      ? { arrayValue: { values: value.map(stringValue => ({ stringValue })) } } : { stringValue: value } })) }));
  return snapshotRun({ id: "run" }, parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: wire }] }] }).map(span => ({
    id: span.spanId, run_id: "run", parent_span_id: span.parentSpanId ?? null, name: span.name, span_type: span.spanType, status: span.status,
    input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null, model: span.model ?? null, provider: span.provider ?? null,
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, attributes: JSON.stringify(span.attributes),
  })));
}
const status = (rule: Rule, ...captured: Captured[]) => evaluateRule(rule, snapshot(...captured)).status;
const forbidden: Rule = { kind: "tools", operation: "forbidden", names: ["issue_refund"] };
const noCalls: Rule = { kind: "budget", metric: "toolCalls", max: 0 };
const everyRefund: Rule = { kind: "toolArgument", name: "issue_refund", path: "/amount", equals: 249, match: "all" };

const call = { id: "call_1", name: "issue_refund" };
const openInference: Attributes = { "openinference.span.kind": "LLM", "llm.output_messages.0.message.role": "assistant",
  "llm.output_messages.0.message.tool_calls.0.tool_call.id": call.id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": call.name };
const shapes: Record<string, Attributes> = {
  "OpenInference messages": openInference,
  "OpenInference raw OpenAI response": { "openinference.span.kind": "LLM",
    "output.value": JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: "{}" } }] } }] }) },
  "OTel GenAI messages": { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", ...call, arguments: {} }] }]) },
  "Gemini function call": { "gen_ai.output.messages": JSON.stringify([{ role: "model", parts: [{ functionCall: { ...call, args: {} } }] }]) },
  "AI SDK": { "ai.operationId": "ai.generateText.doGenerate", "ai.response.toolCalls": JSON.stringify([{ toolCallId: call.id, toolName: call.name, input: "{}" }]) },
  "OpenLLMetry indexed completion": { "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.tool_calls.0.id": call.id, "gen_ai.completion.0.tool_calls.0.name": call.name },
  "Traceloop Anthropic response": { "traceloop.span.kind": "llm", "traceloop.entity.input": JSON.stringify([{ role: "user", content: INPUT }]),
    "traceloop.entity.output": JSON.stringify({ content: [{ type: "tool_use", ...call, input: {} }], stop_reason: "tool_use" }) },
  "OpenAI Responses item": { "runphantom.output": JSON.stringify({ output: [{ type: "function_call", id: "fc_1", call_id: call.id, name: call.name, arguments: "{}" }] }) },
  "LiveKit": { "lk.chat_ctx": JSON.stringify({ items: [{ type: "message", role: "user", content: [INPUT] }] }), "lk.response.function_calls": JSON.stringify([{ call_id: call.id, name: call.name, arguments: "{}" }]) },
  "finish reasons without content": { "gen_ai.response.finish_reasons": ["tool_calls"] },
  "AI SDK finish reason without content": { "ai.operationId": "ai.generateText.doGenerate", "ai.response.finishReason": "tool-calls" },
};

describe("tool requests without a recorded execution", () => {
  for (const [name, attributes] of Object.entries(shapes)) {
    test(`${name} cannot certify that a tool never ran`, () => {
      const llmOnly = [agent, model("first", attributes), model("last", { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"You would get $249 back."}]}]' }, { start: 40, end: 50 })];
      const captured = snapshot(...llmOnly);
      expect(captured).toMatchObject({ complete: true, output: { complete: true }, tools: [], toolsComplete: false, metrics: { toolCalls: null } });
      expect(captured.warnings.join(" ")).toContain("requested a tool");
      for (const rule of [forbidden, noCalls, everyRefund]) expect(evaluateRule(rule, captured).status).toBe("inconclusive");
      // The same request with its execution keeps every rule decisive.
      const recorded = snapshot(...llmOnly, refund());
      expect(recorded).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 1 } });
      expect(evaluateRule(forbidden, recorded).status).toBe("fail");
      expect(evaluateRule({ kind: "tools", operation: "required", names: ["issue_refund"] }, recorded).status).toBe("pass");
    });
  }

  test("a plain reply still certifies that no tool ran", () => {
    for (const attributes of [{}, { "gen_ai.response.finish_reasons": ["stop"] }, { "gen_ai.output.messages": "I can call issue_refund for you." },
      { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"{\\"type\\":\\"tool_call\\"}"}],"finish_reason":"stop"}]' },
      { "output.value": '{"next":{"type":"phone_call"},"tool_calls":0}' }, { "output.value": "[1] Refunds take five days." },
      { "ai.response.toolCalls": "[]" }, { "ai.response.object": '{"amount":249}', "ai.response.finishReason": "tool-calls" }]) {
      expect([attributes, status(forbidden, agent, model("only", attributes)), status(noCalls, agent, model("only", attributes))]).toEqual([attributes, "pass", "pass"]);
    }
  });

  test("another tool's execution cannot stand in for the missing one", () => {
    const lookup = refund({ "gen_ai.tool.name": "lookup_order" }, { id: "lookup" });
    expect(status(forbidden, agent, model("first", openInference), lookup)).toBe("inconclusive");
    // Two steps can reuse a generated id. One execution covers only one of them.
    const again = model("second", openInference, { start: 40, end: 50 });
    expect(snapshot(agent, model("first", openInference), refund(), again).toolsComplete).toBe(false);
    expect(snapshot(agent, model("first", openInference), refund(), again, refund({}, { id: "again", start: 51, end: 60 })).toolsComplete).toBe(true);
  });

  test("an execution under a different display name matches by its call id", () => {
    expect(snapshot(agent, model("first", openInference), refund({ "gen_ai.tool.name": "refunds/issue", "gen_ai.tool.call.id": call.id })).toolsComplete).toBe(true);
    expect(snapshot(agent, model("first", openInference), refund({ "gen_ai.tool.name": "refunds/issue" })).toolsComplete).toBe(false);
  });

  test("SDK wrappers that repeat a nested response do not invent a second request", () => {
    for (const attributes of [shapes["AI SDK"], shapes["AI SDK finish reason without content"]]) {
      const wrapper = model("wrapper", { ...attributes, "ai.operationId": "ai.generateText" }, { start: 5, end: 60 });
      const step = model("step", attributes, { parent: "wrapper" });
      expect(snapshot(agent, wrapper, step, refund({}, { parent: "wrapper" })).toolsComplete).toBe(true);
      expect(snapshot(agent, wrapper, step).toolsComplete).toBe(false);
    }
  });

  test("a sub-agent's requests stay separate from the call that started it", () => {
    const outer = model("outer", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", name: "delegate" }] }]) }, { start: 5, end: 90 });
    const delegate = refund({ "gen_ai.tool.name": "delegate" }, { id: "delegate", parent: "outer", start: 6, end: 80 });
    const inner = model("inner", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", name: "issue_refund" }] }]) }, { parent: "delegate" });
    expect(snapshot(agent, outer, delegate, inner).toolsComplete).toBe(false);
    expect(snapshot(agent, outer, delegate, inner, refund({}, { parent: "delegate" })).toolsComplete).toBe(true);
    expect(snapshot(agent, outer, inner, refund({}, { parent: "delegate" })).complete).toBe(false);
  });

  test("a response cut off by the exporter proves nothing unless the trace records executions", () => {
    const cut = shapes["OTel GenAI messages"]["gen_ai.output.messages"].slice(0, 40) as string;
    for (const value of [cut, "[REDACTED]"]) {
      const generation = model("first", { "gen_ai.output.messages": value });
      expect(status(forbidden, agent, generation)).toBe("inconclusive");
      expect(status(noCalls, agent, generation)).toBe("inconclusive");
      expect(status({ kind: "tools", operation: "required", names: ["issue_refund"] }, agent, generation, refund())).toBe("pass");
    }
  });
});
