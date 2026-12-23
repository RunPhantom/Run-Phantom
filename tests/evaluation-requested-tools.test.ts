import { describe, expect, test } from "bun:test";
import { evaluateRule } from "../src/evaluations/rules";
import { runScenario } from "../src/evaluations/scenario";
import { capturedTurn } from "../src/evaluations/scenario-capture";
import { snapshotRun } from "../src/evaluations/snapshot";
import { isWithheld } from "../src/evaluations/tool-response";
import type { Rule, Snapshot } from "../src/evaluations/protocol";
import { parseOtlpRequest } from "../src/parse";
import { COMPLETE_REPLIES, RESPONSES_WITHOUT_CALLS, VENDOR_RESPONSES } from "./fixtures/model-replies";

type Attributes = Record<string, string | string[]>;
interface Captured { id: string; parent?: string; attributes: Attributes; start?: number; end?: number; events?: { name: string; attributes: Attributes; dropped?: number }[];
  /** What the exporter reports as left out of the span. */
  dropped?: { attributes?: number; events?: number }; failed?: boolean }

const INPUT = "Wait, how much would I get back?";
const agent: Captured = { id: "root", start: 1, end: 100, attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": "You would get $249 back." } };
const model = (id: string, attributes: Attributes, more: Partial<Captured> = {}): Captured =>
  ({ id, parent: "root", start: 10, end: 20, ...more, attributes: { "gen_ai.operation.name": "chat", ...attributes } });
const refund = (attributes: Attributes = {}, more: Partial<Captured> = {}): Captured =>
  ({ id: "refund", parent: "root", start: 21, end: 30, ...more, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", ...attributes } });

const wireAttributes = (attributes: Attributes) => Object.entries(attributes).map(([key, value]) => ({ key, value: Array.isArray(value)
  ? { arrayValue: { values: value.map(stringValue => ({ stringValue })) } } : { stringValue: value } }));
/** Read through the OTLP parser so each case uses the attributes a real exporter would leave in the database. */
function snapshot(...captured: Captured[]): Snapshot {
  const wire = captured.map(({ id, parent, attributes, events, dropped, failed, start = 1, end = 100 }) => ({ traceId: "run", spanId: id, parentSpanId: parent, name: id, status: { code: failed ? 2 : 1 },
    startTimeUnixNano: String(start * 1_000_000), endTimeUnixNano: String(end * 1_000_000), attributes: wireAttributes(attributes),
    droppedAttributesCount: dropped?.attributes, droppedEventsCount: dropped?.events,
    events: events?.map(event => ({ name: event.name, attributes: wireAttributes(event.attributes), droppedAttributesCount: event.dropped })) }));
  return snapshotRun({ id: "run" }, parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: wire }] }] }).map(span => ({
    id: span.spanId, run_id: "run", parent_span_id: span.parentSpanId ?? null, name: span.name, span_type: span.spanType, status: span.status,
    input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null, model: span.model ?? null, provider: span.provider ?? null,
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, attributes: JSON.stringify(span.attributes), otlp_evidence: JSON.stringify(span.otlpEvidence),
  })));
}
/** A reply without a call, so that only the evidence under test is in question. */
const said: Attributes = { "ai.response.text": "Let me check." };
const status = (rule: Rule, ...captured: Captured[]) => evaluateRule(rule, snapshot(...captured)).status;
const forbidden: Rule = { kind: "tools", operation: "forbidden", names: ["issue_refund"] };
const noCalls: Rule = { kind: "budget", metric: "toolCalls", max: 0 };
const everyRefund: Rule = { kind: "toolArgument", name: "issue_refund", path: "/amount", equals: 249, match: "all" };

const tools = (operation: "required" | "forbidden" | "sequence" | "allowed" | "unordered" | "exact", ...names: string[]): Rule => ({ kind: "tools", operation, names });
const attempts = (name: string, max: number): Rule => ({ kind: "toolCount", name, groupBy: "", max });
const lookup = (more: Partial<Captured> = {}) => refund({ "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "call_0" }, { id: "lookup", start: 11, end: 15, ...more });
const parts = (...calls: { id?: string; name: string }[]) => JSON.stringify([{ role: "assistant", parts: calls.map(item => ({ type: "tool_call", ...item, arguments: {} })) }]);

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
    for (const attributes of [said, { ...said, "gen_ai.response.finish_reasons": ["stop"] }, { "gen_ai.output.messages": "I can call issue_refund for you." },
      { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"{\\"type\\":\\"tool_call\\"}"}],"finish_reason":"stop"}]' },
      { "output.value": '{"next":{"type":"phone_call"},"tool_calls":0}' }, { "output.value": "[1] Refunds take five days." },
      { "ai.response.toolCalls": "[]" }, { "ai.response.object": '{"amount":249}', "ai.response.finishReason": "tool-calls" }]) {
      expect([attributes, status(forbidden, agent, model("only", attributes)), status(noCalls, agent, model("only", attributes))]).toEqual([attributes, "pass", "pass"]);
    }
  });

  test("another tool's execution cannot stand in for the missing one", () => {
    expect(status(forbidden, agent, model("first", openInference), lookup())).toBe("inconclusive");
    // Two steps can reuse a generated id. One execution covers only one of them.
    const again = model("second", openInference, { start: 40, end: 50 });
    expect(snapshot(agent, model("first", openInference), refund(), again).toolsComplete).toBe(false);
    expect(snapshot(agent, model("first", openInference), refund(), again, refund({}, { id: "again", start: 51, end: 60 })).toolsComplete).toBe(true);
  });

  test("a matching call id cannot make another tool name stand for the requested one", () => {
    const renamed = snapshot(agent, model("first", openInference), refund({ "gen_ai.tool.name": "refunds/issue", "gen_ai.tool.call.id": call.id }));
    expect(renamed).toMatchObject({ toolsComplete: false, unrecordedTools: ["issue_refund"] });
    expect(evaluateRule(forbidden, renamed).status).toBe("inconclusive");
    expect(evaluateRule(tools("required", "refunds/issue"), renamed).status).toBe("pass");
    // The same tool under its server namespace is no conflict.
    const namespaced = snapshot(agent, model("first", { "gen_ai.output.messages": parts({ id: call.id, name: "mcp__billing__issue_refund" }) }), refund({ "gen_ai.tool.call.id": call.id }));
    expect(namespaced.toolsComplete).toBe(true);
    expect(evaluateRule(forbidden, namespaced).status).toBe("fail");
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

describe("recorded calls beside a request without an execution", () => {
  const hosted: Attributes = { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ output: [
    { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "refund policy" } },
    { type: "function_call", id: "fc_0", call_id: "call_0", name: "lookup_order", arguments: "{}" }] }) };
  const structured: Attributes = { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }, { id: "call_9", name: "final_result" }) };
  const others = [["web_search", hosted], ["final_result", structured]] as const;

  for (const [other, response] of others) {
    test(`a recorded violation fails although ${other} has no recorded execution`, () => {
      const captured = snapshot(agent, model("first", response), lookup(), refund({ "gen_ai.tool.call.arguments": '{"amount":999}' }));
      expect(captured).toMatchObject({ toolsComplete: false, unrecordedTools: [other], metrics: { toolCalls: null } });
      for (const rule of [forbidden, tools("allowed", "lookup_order", other), tools("exact", "lookup_order"), tools("unordered", "lookup_order", other), attempts("issue_refund", 0),
        noCalls, { ...everyRefund, path: "amount" } as Rule]) expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, "fail"]);
      const missing = snapshot(agent, model("first", response), lookup());
      for (const rule of [tools("required", "issue_refund"), tools("sequence", "issue_refund", "lookup_order"), tools("exact", "lookup_order", "issue_refund"), tools("unordered", "issue_refund", other)]) {
        expect([rule, evaluateRule(rule, missing).status]).toEqual([rule, "fail"]);
      }
    });
    test(`checks that do not depend on ${other} stay decisive`, () => {
      const captured = snapshot(agent, model("first", response), lookup());
      for (const rule of [tools("required", "lookup_order"), forbidden, tools("sequence", "lookup_order"), tools("allowed", "lookup_order", other), attempts("lookup_order", 1), attempts("issue_refund", 0)]) {
        expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, "pass"]);
      }
      for (const rule of [tools("required", other), tools("forbidden", other), tools("sequence", "lookup_order", other), tools("allowed", "lookup_order"), tools("exact", "lookup_order"),
        tools("unordered", "lookup_order"), tools("exact", "lookup_order", other), attempts(other, 0), { kind: "budget", metric: "toolCalls", max: 5 } as const]) {
        expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, "inconclusive"]);
      }
      expect(evaluateRule(tools("forbidden", other), captured).reason).toContain(other);
    });
  }

  test("a request under a server namespace leaves the short tool name open", () => {
    for (const name of ["mcp__billing__issue_refund", "billing.issue_refund", "billing/issue_refund"]) {
      const captured = snapshot(agent, model("first", { "gen_ai.output.messages": parts({ name }) }), lookup());
      expect([name, evaluateRule(forbidden, captured).status, evaluateRule(tools("allowed", "lookup_order", "issue_refund"), captured).status]).toEqual([name, "inconclusive", "inconclusive"]);
      expect(evaluateRule(tools("forbidden", "refund"), captured).status).toBe("pass");
    }
  });

  test("a tool request without a name leaves every absence open but not a recorded call", () => {
    const captured = snapshot(agent, model("first", { "gen_ai.response.finish_reasons": ["tool_calls"] }), model("second", { "gen_ai.response.finish_reasons": ["tool_calls"] }), lookup());
    expect(captured).toMatchObject({ toolsComplete: false, metrics: { toolCalls: null } });
    expect(captured.unrecordedTools).toBeUndefined();
    expect(evaluateRule(tools("required", "lookup_order"), captured).status).toBe("pass");
    expect(evaluateRule(tools("forbidden", "lookup_order"), captured).status).toBe("fail");
    for (const rule of [forbidden, tools("required", "issue_refund"), tools("allowed", "lookup_order"), attempts("issue_refund", 0)]) expect(evaluateRule(rule, captured).status).toBe("inconclusive");
  });
});

describe("tool use that only a follow-up model input shows", () => {
  const user = { role: "user", content: INPUT };
  const earlierTurn = [{ role: "user", content: "Refund order 7." }, { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "issue_refund", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "old", content: "done" }, { role: "assistant", content: "Refunded." }];
  const chat = [user, { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: "{}" } }] }, { role: "tool", tool_call_id: call.id, content: "done" }];
  const anthropic = [user, { role: "assistant", content: [{ type: "tool_use", ...call, input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "done" }] }];
  const followUps: Record<string, Attributes> = {
    "OTel GenAI input": { "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: INPUT }] }, { role: "assistant", parts: [{ type: "tool_call", ...call, arguments: {} }] },
      { role: "tool", parts: [{ type: "tool_call_response", id: call.id, response: "done" }] }]) },
    "tool results in a user message": { "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: INPUT }] }, { role: "assistant", parts: [{ type: "tool_call", ...call }] },
      { role: "user", parts: [{ type: "tool_call_response", id: call.id, name: call.name, result: "done" }] }]) },
    "OpenInference raw OpenAI request": { "openinference.span.kind": "LLM", "input.value": JSON.stringify({ model: "gpt", messages: chat }) },
    "OpenInference messages": { "openinference.span.kind": "LLM", "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": INPUT,
      "llm.input_messages.1.message.role": "assistant", "llm.input_messages.1.message.tool_calls.0.tool_call.id": call.id, "llm.input_messages.1.message.tool_calls.0.tool_call.function.name": call.name,
      "llm.input_messages.2.message.role": "tool", "llm.input_messages.2.message.tool_call_id": call.id, "llm.input_messages.2.message.content": "done" },
    "OpenLLMetry indexed prompt": { "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": INPUT, "gen_ai.prompt.1.role": "assistant", "gen_ai.prompt.1.tool_calls.0.id": call.id,
      "gen_ai.prompt.1.tool_calls.0.name": call.name, "gen_ai.prompt.2.role": "tool", "gen_ai.prompt.2.tool_call_id": call.id, "gen_ai.prompt.2.content": "done" },
    "OpenLLMetry Anthropic prompt": Object.fromEntries(anthropic.flatMap((item, index) => [[`gen_ai.prompt.${index}.role`, item.role],
      [`gen_ai.prompt.${index}.content`, typeof item.content === "string" ? item.content : JSON.stringify(item.content)]])),
    "Traceloop Anthropic request": { "traceloop.span.kind": "llm", "traceloop.entity.input": JSON.stringify({ messages: anthropic }) },
    "AI SDK prompt": { "ai.operationId": "ai.generateText.doGenerate", "ai.prompt.messages": JSON.stringify([user, { role: "assistant", content: [{ type: "tool-call", toolCallId: call.id, toolName: call.name, input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: call.id, toolName: call.name, output: { type: "text", value: "done" } }] }]) },
    "Gemini contents": { "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ text: INPUT }] }, { role: "model", parts: [{ functionCall: { name: call.name, args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: call.name, response: {} } }] }]) },
    "OpenAI Responses input": { "openinference.span.kind": "LLM", "input.value": JSON.stringify({ input: [user, { type: "function_call", id: "fc_1", call_id: call.id, name: call.name, arguments: "{}" },
      { type: "function_call_output", call_id: call.id, output: "done" }] }) },
    "LangChain messages": { "openinference.span.kind": "LLM", "input.value": JSON.stringify({ messages: [[{ lc: 1, type: "constructor", id: ["HumanMessage"], kwargs: { type: "human", content: INPUT } },
      { lc: 1, type: "constructor", id: ["AIMessage"], kwargs: { type: "ai", content: "", tool_calls: [{ ...call, args: {} }] } },
      { lc: 1, type: "constructor", id: ["ToolMessage"], kwargs: { type: "tool", tool_call_id: call.id, content: "done" } }]] }) },
    "LiveKit context": { "lk.chat_ctx": JSON.stringify({ items: [{ type: "message", role: "user", content: [INPUT] }, { type: "function_call", call_id: call.id, name: call.name, arguments: "{}" },
      { type: "function_call_output", call_id: call.id, name: call.name, output: "done" }] }) },
  };
  for (const [name, attributes] of Object.entries(followUps)) {
    test(`${name} shows the call that its own response left out`, () => {
      const captured = snapshot(agent, model("first", said), model("last", { ...said, ...attributes }, { start: 40, end: 50 }));
      expect(captured).toMatchObject({ complete: true, input: INPUT, tools: [], toolsComplete: false, unrecordedTools: ["issue_refund"], metrics: { toolCalls: null } });
      for (const rule of [forbidden, noCalls, everyRefund]) expect(evaluateRule(rule, captured).status).toBe("inconclusive");
      const recorded = snapshot(agent, model("first", said), refund({ "gen_ai.tool.call.id": call.id }), model("last", { ...said, ...attributes }, { start: 40, end: 50 }));
      expect(recorded).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 1 } });
      expect(evaluateRule(tools("exact", "issue_refund"), recorded).status).toBe("pass");
    });
  }

  test("a result alone proves that some tool ran", () => {
    const only = (extra: object = {}): Attributes => ({ ...said, "openinference.span.kind": "LLM", "input.value": JSON.stringify({ previous_response_id: "resp_1", input: [{ type: "function_call_output", call_id: call.id, output: "done", ...extra }] }) });
    expect(status(forbidden, agent, model("last", only()))).toBe("inconclusive");
    // A recorded lookup accounts for the lookup request, not for a result with another call id.
    const asked = model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }) });
    expect(status(forbidden, agent, asked, lookup(), model("last", only(), { start: 40, end: 50 }))).toBe("inconclusive");
    // The unnamed request is this result's call. The recorded lookup has another id, so it cannot be that call.
    const unnamed = model("first", shapes["finish reasons without content"]);
    expect(status(forbidden, agent, unnamed, lookup(), model("last", only(), { start: 40, end: 50 }))).toBe("inconclusive");
    expect(status(forbidden, agent, unnamed, lookup(), model("last", only({ call_id: "call_0" }), { start: 40, end: 50 }))).toBe("pass");
    expect(snapshot(agent, model("first", openInference), refund(), model("last", only(), { start: 40, end: 50 })).toolsComplete).toBe(true);
  });

  test("calls from earlier turns do not count against this one", () => {
    for (const attributes of [{ "openinference.span.kind": "LLM", "input.value": JSON.stringify({ messages: [...earlierTurn, user] }) }, { "gen_ai.input.messages": JSON.stringify([...earlierTurn, user]) }]) {
      const captured = snapshot(agent, model("only", { ...said, ...attributes }));
      expect(captured).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 0 } });
      expect(evaluateRule(forbidden, captured).status).toBe("pass");
    }
    // A cut history hides where the turn starts, and an unknown message shape cannot be placed in it.
    const cut = JSON.stringify([...earlierTurn, user]).slice(0, -20);
    for (const value of [cut, JSON.stringify([{ text: "hello" }, ...earlierTurn.slice(1)])]) expect(status(forbidden, agent, model("only", { ...said, "gen_ai.input.messages": value }))).toBe("pass");
  });

  test("a loop that repeats its whole history does not multiply the calls", () => {
    const history = (count: number) => JSON.stringify([user, ...Array.from({ length: count }, (_, index) => [{ role: "assistant", tool_calls: [{ id: `step_${index}`, function: { name: "lookup_order" } }] },
      { role: "tool", tool_call_id: `step_${index}`, content: "ok" }]).flat()]);
    const spans = Array.from({ length: 4 }, (_, index) => [model(`m${index}`, { "gen_ai.input.messages": history(index), ...(index < 3 ? { "gen_ai.output.messages": parts({ id: `step_${index}`, name: "lookup_order" }) } : said) }, { start: 10 * index + 2, end: 10 * index + 4 }),
      ...(index < 3 ? [refund({ "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": `step_${index}` }, { id: `t${index}`, start: 10 * index + 5, end: 10 * index + 8 })] : [])]).flat();
    expect(snapshot(agent, ...spans)).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 3 } });
    expect(snapshot(agent, ...spans.filter(span => span.id !== "t1"))).toMatchObject({ toolsComplete: false, unrecordedTools: ["lookup_order"] });
  });
});

describe("requests outside the usual response attributes", () => {
  const eventShapes: Record<string, { name: string; attributes: Attributes }[]> = {
    "gen_ai.choice": [{ name: "gen_ai.choice", attributes: { index: "0", finish_reason: "tool_calls", message: JSON.stringify({ role: "assistant", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: "{}" } }] }) } }],
    "gen_ai.choice event content": [{ name: "gen_ai.choice", attributes: { "gen_ai.event.content": JSON.stringify({ message: { tool_calls: [{ id: call.id, function: { name: call.name } }] } }) } }],
    "a second gen_ai.choice": [{ name: "gen_ai.choice", attributes: { message: JSON.stringify({ role: "assistant", content: "Let me check." }) } },
      { name: "gen_ai.choice", attributes: { message: JSON.stringify({ tool_calls: [{ id: call.id, function: { name: call.name } }] }) } }],
    "gen_ai.content.completion": [{ name: "gen_ai.content.completion", attributes: { "gen_ai.completion": JSON.stringify([{ role: "assistant", tool_calls: [{ id: call.id, function: { name: call.name } }] }]) } }],
    "operation details": [{ name: "gen_ai.client.inference.operation.details", attributes: { "gen_ai.output.messages": parts(call) } }],
    "message events": [{ name: "gen_ai.user.message", attributes: { content: INPUT } }, { name: "gen_ai.assistant.message", attributes: { tool_calls: JSON.stringify([{ id: call.id, function: { name: call.name } }]) } },
      { name: "gen_ai.tool.message", attributes: { id: call.id, content: "done" } }],
  };
  for (const [name, events] of Object.entries(eventShapes)) {
    test(`${name} span events count as evidence`, () => {
      const captured = snapshot(agent, model("first", said, { events }));
      expect(captured).toMatchObject({ toolsComplete: false, unrecordedTools: ["issue_refund"] });
      expect(evaluateRule(forbidden, captured).status).toBe("inconclusive");
      expect(snapshot(agent, model("first", said, { events }), refund()).toolsComplete).toBe(true);
    });
  }
  test("events that repeat the response attributes or hold a plain reply add nothing", () => {
    expect(snapshot(agent, model("first", openInference, { events: eventShapes["gen_ai.choice"] }), refund()).toolsComplete).toBe(true);
    const reply = (content: string) => [{ name: "gen_ai.choice", attributes: { finish_reason: "stop", message: JSON.stringify({ role: "assistant", content }) } }];
    expect(status(forbidden, agent, model("only", {}, { events: reply("You would get $249 back.") }))).toBe("pass");
    // Stored event values are capped at 4,096 characters. The attribute still holds the whole reply.
    const long = "x".repeat(5000);
    expect(status(forbidden, agent, model("only", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: long }] }]) }, { events: reply(long) }))).toBe("pass");
    expect(status(forbidden, agent, model("only", {}, { events: reply(long) }))).toBe("inconclusive");
  });

  test("each completion choice keeps its own tool request", () => {
    const use = (id: string, name: string) => JSON.stringify([{ type: "tool_use", id, name, input: {} }]);
    const both: Attributes = { "gen_ai.completion.0.content": use("call_0", "lookup_order"), "gen_ai.completion.1.content": use(call.id, call.name) };
    expect(snapshot(agent, model("first", both), lookup())).toMatchObject({ toolsComplete: false, unrecordedTools: ["issue_refund"] });
    expect(snapshot(agent, model("first", both), lookup(), refund())).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 2 } });
    // Two attributes can each describe a different part of one response.
    const split: Attributes = { "gen_ai.completion.0.tool_calls.0.id": "call_0", "gen_ai.completion.0.tool_calls.0.name": "lookup_order", "gen_ai.completion.1.content": use(call.id, call.name) };
    expect(status(forbidden, agent, model("first", split), lookup())).toBe("inconclusive");
  });

  test("a cut response still shows the requests written before the cut", () => {
    const whole = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "One [moment], \"please\"." }, { type: "tool_call", ...call, arguments: { order: "25", reason: "late" } }] }]);
    for (const end of [whole.indexOf('"late'), whole.indexOf('"order"') + 3, whole.indexOf(',"arguments"'), whole.length - 1]) {
      const generation = model("first", { "gen_ai.output.messages": whole.slice(0, end) });
      expect([end, status(forbidden, agent, generation, lookup())]).toEqual([end, "inconclusive"]);
      expect(status(tools("required", "lookup_order"), agent, generation, lookup())).toBe("pass");
      // The recorded refund is certain, but the part after the cut can hold another request.
      const recorded = snapshot(agent, generation, refund());
      expect(recorded).toMatchObject({ toolsComplete: false, metrics: { toolCalls: null } });
      expect(evaluateRule(forbidden, recorded).status).toBe("fail");
      expect(evaluateRule(tools("required", "issue_refund"), recorded).status).toBe("pass");
      expect(evaluateRule(tools("forbidden", "delete_order"), recorded).status).toBe("inconclusive");
    }
  });
});

describe("ids and names that disagree", () => {
  const rules = [forbidden, tools("allowed", "lookup_order"), attempts("issue_refund", 0), tools("required", "issue_refund")];
  const asks = (id: string, name: string) => ({ "gen_ai.output.messages": parts({ id, name }) });

  test("a refund that reuses the id of a recorded lookup is the unrecorded one", () => {
    const outer = model("first", asks("call_0", "lookup_order"), { start: 5, end: 60 });
    for (const parent of ["root", "first"]) {
      const spans = [agent, outer, model("second", asks("call_0", "issue_refund"), { parent, start: 20, end: 30 }), lookup()];
      for (const order of [spans, [...spans].reverse()]) {
        const captured = snapshot(...order);
        expect(captured).toMatchObject({ toolsComplete: false, unrecordedTools: ["issue_refund"] });
        expect(rules.map(rule => evaluateRule(rule, captured).status)).toEqual(rules.map(() => "inconclusive"));
        expect(evaluateRule(tools("required", "lookup_order"), captured).status).toBe("pass");
        // Once recorded, the refund settles every rule again.
        const recorded = snapshot(...order, refund({ "gen_ai.tool.call.id": "call_0" }, { start: 31, end: 40 }));
        expect(rules.map(rule => evaluateRule(rule, recorded).status)).toEqual(["fail", "fail", "fail", "pass"]);
      }
    }
  });

  test("one response can hold two tools under the same id", () => {
    const captured = snapshot(agent, model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }, { id: "call_0", name: "issue_refund" }) }), lookup());
    expect(captured).toMatchObject({ toolsComplete: false, unrecordedTools: ["issue_refund"] });
    expect(rules.map(rule => evaluateRule(rule, captured).status)).toEqual(rules.map(() => "inconclusive"));
  });

  test("a run under another id is not the requested call", () => {
    const captured = snapshot(agent, model("first", asks("call_9", "lookup_order")), lookup());
    expect(captured).toMatchObject({ toolsComplete: false, unrecordedTools: ["lookup_order"] });
    expect([attempts("lookup_order", 1), tools("exact", "lookup_order"), tools("required", "lookup_order"), forbidden].map(rule => evaluateRule(rule, captured).status))
      .toEqual(["inconclusive", "inconclusive", "pass", "pass"]);
  });

  test("an unreadable response beside a named unrecorded tool leaves every absent tool open", () => {
    const search = model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }, { id: "ws", name: "web_search" }) });
    const wrap = (value: unknown) => JSON.stringify([value]);
    for (const [label, attributes] of Object.entries({
      "whole response": { "gen_ai.output.messages": "[REDACTED]" }, "OpenInference mask": { "openinference.span.kind": "LLM", "output.value": "__REDACTED__" },
      "message parts": { "gen_ai.output.messages": wrap({ role: "assistant", parts: "[REDACTED]" }) }, "one part": { "gen_ai.output.messages": wrap({ role: "assistant", parts: ["[REDACTED]"] }) },
      "tool calls": { "output.value": wrap({ role: "assistant", content: "Done", tool_calls: "[REDACTED]" }), "openinference.span.kind": "LLM" },
      "tool name": { "gen_ai.output.messages": parts({ id: "call_5", name: "[REDACTED]" }) }, "cut text": { "gen_ai.completion.0.content": "Your refund is on [TRUNCATED]" },
    } satisfies Record<string, Attributes>)) {
      const captured = snapshot(agent, search, lookup(), model("last", attributes, { start: 40, end: 50 }));
      expect([label, captured.unrecordedTools, evaluateRule(forbidden, captured).status, evaluateRule(tools("required", "lookup_order"), captured).status]).toEqual([label, undefined, "inconclusive", "pass"]);
      expect(captured.warnings.join(" ")).toMatch(label === "tool name" ? /no recorded execution/ : label === "OpenInference mask" ? /recorded no response content.*Turn on content capture/ : /may hide a tool request/);
      expect(evaluateRule(forbidden, snapshot(agent, search, lookup(), refund(), model("last", attributes, { start: 40, end: 50 }))).status).toBe("fail");
    }
    // Redacted wording in a readable reply hides nothing.
    for (const content of ["[REDACTED]", "Sent to [REDACTED] today."]) {
      expect(status(forbidden, agent, model("only", { "gen_ai.output.messages": wrap({ role: "assistant", parts: [{ type: "text", content }] }) }))).toBe("pass");
    }
  });
});

describe("replies that a mask replaced", () => {
  const wrap = (value: unknown) => JSON.stringify([value]);
  const places: Record<string, (mask: string) => Attributes> = {
    "output messages": mask => ({ "gen_ai.output.messages": mask, "gen_ai.response.finish_reasons": ["stop"] }),
    "message parts": mask => ({ "gen_ai.output.messages": wrap({ role: "assistant", parts: mask }) }),
    "one part": mask => ({ "gen_ai.output.messages": wrap({ role: "assistant", parts: [mask] }) }),
    "OpenInference output": mask => ({ "openinference.span.kind": "LLM", "output.value": mask }),
    "completion": mask => ({ "gen_ai.completion": mask }),
  };
  const absent = [forbidden, tools("allowed", "lookup_order"), attempts("issue_refund", 0), noCalls];

  test("any spelling of a mask leaves every tool in doubt", () => {
    for (const mask of ["****", "***", "••••••", "████", "xxxxxxxx", "XXXX", "REDACTED", "redacted", "<redacted>", "[Redacted]", "<REDACTED>", "[Filtered]", "[MASKED]", "[hidden]", "{{removed}}", "<content omitted>",
      "[Scrubbed due to 'password']", "[object Object]", "*".repeat(161), "x".repeat(2000), "█".repeat(300), "**** ****", "***REDACTED***", "**REDACTED**", "[REDACTED] [REDACTED]", "[REDACTED] ".repeat(100), "[REDACTED_EMAIL]", "<REDACTED_TEXT>", "__MASKED__", "[output redacted]", "[SENSITIVE]", "(redacted)",
      "5f4dcc3b5aa765d61d8327deb882cf99", "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"]) {
      for (const [place, attributes] of Object.entries(places)) {
        const captured = snapshot(agent, model("only", attributes(mask)));
        expect([mask, place, ...absent.map(rule => evaluateRule(rule, captured).status)]).toEqual([mask, place, ...absent.map(() => "inconclusive")]);
      }
    }
  });

  test("a long reply made of mask pieces is read in linear time", () => {
    for (const piece of ["*", "x", "[redacted] ", "[", "[hidden ", "<a redacted", "__redacted", "__redacted__", "[redacted]", "# ", "0123456789abcdef"]) {
      const text = piece.repeat(1_000_000 / piece.length), start = performance.now();
      isWithheld(text); isWithheld(`${text}!`); isWithheld(text.slice(0, 16_384)); isWithheld(`${text.slice(0, 16_383)}!`);
      expect([piece, performance.now() - start < 500]).toEqual([piece, true]);
    }
  });

  test("a short or unusual reply is still a reply", () => {
    const replies: Record<string, (reply: string) => Attributes> = {
      "OpenInference output": reply => ({ "openinference.span.kind": "LLM", "output.value": reply }),
      "message content": reply => ({ "gen_ai.output.messages": wrap({ role: "assistant", content: reply }) }),
      "text part": reply => ({ "gen_ai.output.messages": wrap({ role: "assistant", parts: [{ type: "text", content: reply }], finish_reason: "stop" }) }),
      "OpenAI choices": reply => ({ "openinference.span.kind": "LLM", "output.value": JSON.stringify({ choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }] }) }),
      "completion": reply => ({ "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.content": reply, "gen_ai.completion.0.finish_reason": "stop" }),
      "AI SDK text": reply => ({ "ai.response.text": reply }),
    };
    for (const reply of ["Done.", "OK", "Yes", "249", "Removed", "Hidden", "I removed the item.", "Your data was redacted.", "[1] The policy says so.", "Order 5f4dcc3b is on its way.", "👍", "**Done**", "* one\n* two", "xx", "x", "Filtered by date: 3 orders.", "(hidden fees apply)", "(Filtered by date: 3 orders.)", "Masked", "12345678901234567890123456789012", "---", "[Desensitize] is the next step.", "[removed, kept]", "[x for x in hidden]", '<input type="hidden" name="a">', "{hidden: true}",
      '{"status":"removed","id":7}', '{"sensitive":false}', '["removed","kept"]', '{"note":"The filtered list has 3 orders."}']) {
      for (const [place, attributes] of Object.entries(replies)) {
        const captured = snapshot(agent, model("only", attributes(reply)));
        expect([reply, place, ...absent.map(rule => evaluateRule(rule, captured).status)]).toEqual([reply, place, ...absent.map(() => "pass")]);
      }
    }
  });
});

describe("replies that only look like cut JSON", () => {
  const rules = [forbidden, tools("allowed", "lookup_order"), attempts("issue_refund", 0), tools("required", "issue_refund")];
  const layouts: Record<string, (text: string) => Partial<Captured>> = {
    "OpenLLMetry completion": text => ({ attributes: { "gen_ai.completion.0.finish_reason": "stop", "gen_ai.completion.0.content": text } }),
    "OpenInference output": text => ({ attributes: { "openinference.span.kind": "LLM", "output.value": text } }),
    "OTel output messages": text => ({ attributes: { "gen_ai.output.messages": text } }),
    "Traceloop output": text => ({ attributes: { "traceloop.span.kind": "llm", "traceloop.entity.output": text } }),
    "Run Phantom output": text => ({ attributes: { "runphantom.output": text } }),
    "choice event": text => ({ attributes: {}, events: [{ name: "gen_ai.choice", attributes: { finish_reason: "stop", content: text } }] }),
  };
  const last = (layout: string, text: string) => { const { attributes = {}, ...more } = layouts[layout](text); return model("last", attributes, { start: 40, end: 50, ...more }); };
  const first = model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }) });
  const judge = (generation: Captured, recorded: boolean) => {
    const captured = snapshot(agent, ...(recorded ? [first, lookup()] : []), generation);
    return { hides: captured.warnings.join(" ").includes("may hide a tool request"), verdicts: rules.map(rule => evaluateRule(rule, captured).status) };
  };

  for (const layout of Object.keys(layouts)) {
    test(`${layout}: a complete reply stays readable`, () => {
      for (const text of ['{"refund": 249}\n\nLet me know if you need more.', '{"refund": 249,}', '{"refund": 249}\n{"refund": 12}', '[{"order":25}] is your only open order.',
        '[{"order":25},\n {"order":26},\n]', '{"note": "First line\nsecond line"}', '{"refund": 249, "note": "Use { or [ freely"} It\'s 5" wide, {"ish', '{refund: 249} {', '{"refund": 249} // {"', "{'content': 'Done.', 'tool_calls': None}"]) {
        for (const recorded of [true, false]) {
          expect([text, recorded, judge(last(layout, text), recorded)]).toEqual([text, recorded, { hides: false, verdicts: ["pass", "pass", "pass", "fail"] }]);
        }
      }
    });

    test(`${layout}: a cut, masked or malformed reply that may hide a request is unreadable`, () => {
      for (const text of ['{"refund": 249', '{"refund": 249}\n{"type": "tool_ca', '{"refund": 249}, {"note": "wide', '[{"order":25}', '{"refund": 249} and more [TRUNCATED]', '{"refund": [REDACTED]}',
        '[{"type": "tool_use" "name": "issue_refund"}]', "[{'type': 'function_call', 'name': 'issue_refund'}]", '{"refund": 249}\n{"tool_calls": [{"id": x}]}']) {
        for (const recorded of [true, false]) {
          expect([text, recorded, judge(last(layout, text), recorded)]).toEqual([text, recorded, { hides: true, verdicts: rules.map(() => "inconclusive") }]);
        }
      }
    });
  }

  test("a list in the content of a choice event is read", () => {
    const event = { name: "gen_ai.choice", attributes: { "gen_ai.event.content": JSON.stringify([{ type: "tool_use", ...call, input: {} }]) } };
    expect(snapshot(agent, first, lookup(), model("last", {}, { start: 40, end: 50, events: [event] })).unrecordedTools).toEqual(["issue_refund"]);
  });

  test("a request written beside other text still counts", () => {
    const request = JSON.stringify([{ type: "tool_use", ...call, input: {} }]);
    for (const text of [`${request}\nI asked for the refund.`, `{"step": 1}\n${request}`, request.replace("}]", ",}]")]) {
      expect([text, snapshot(agent, first, lookup(), last("OpenLLMetry completion", text)).unrecordedTools]).toEqual([text, ["issue_refund"]]);
    }
  });
});

describe("tool calls in odd encodings", () => {
  const rules = [forbidden, tools("allowed", "lookup_order"), attempts("issue_refund", 0), tools("required", "issue_refund")];
  const open = rules.map(() => "inconclusive"), settled = ["pass", "pass", "pass", "fail"];
  const first = model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }) });
  const taken = (attributes: Attributes, more: Partial<Captured> = {}) => snapshot(agent, first, lookup(), model("last", attributes, { start: 40, end: 50, ...more }));
  const judge = (attributes: Attributes, more: Partial<Captured> = {}) => rules.map(rule => evaluateRule(rule, taken(attributes, more)).status);
  const output = (value: string): Attributes => ({ "openinference.span.kind": "LLM", "output.value": value });
  const use = JSON.stringify([{ type: "tool_use", ...call, input: {} }]);
  const broken = {
    "masked number": '[{"toolCallId":"c1","toolName":"issue_refund","input":{"amount":****}}]',
    "Python text": "[{'toolCallId': 'c1', 'toolName': 'issue_refund', 'input': {'amount': 249}}]",
    "unescaped arguments": '[{"call_id":"c1","name":"issue_refund","arguments":"{"amount":249}"}]',
    "masked arguments": '[{"id":"c1","type":"function","function":{"name":"issue_refund","arguments":****}}]',
    "unquoted keys": '[{toolCallId: "c1", toolName: "issue_refund"}]',
    "one object with unquoted keys": '{toolCallId: "c1", toolName: "issue_refund"}',
    "LangChain text": "[{'name': 'issue_refund', 'args': {}, 'id': 'c1'}]",
    "elided entry": '[{"id":"c1", ...}]',
    "text in a string": "[{'type': 'function', 'function': 'issue_refund'}]",
  };

  test("a broken list of tool calls proves nothing", () => {
    for (const [label, value] of Object.entries(broken)) {
      const wrapped = JSON.stringify([{ role: "assistant", tool_calls: value }]);
      for (const attributes of [{ "ai.response.toolCalls": value }, { "lk.response.function_calls": value }, output(value), { "gen_ai.output.messages": value }, { "gen_ai.output.messages": wrapped },
        { "gen_ai.completion.0.content": value }, { "openinference.span.kind": "LLM", "llm.output_messages.0.message.content": value }] as Attributes[]) {
        expect([label, attributes, judge(attributes)]).toEqual([label, attributes, open]);
        expect(taken(attributes).warnings.join(" ")).toContain("may hide a tool request");
      }
      for (const key of ["tool_calls", "message", "gen_ai.event.content"]) expect([label, key, judge({}, { events: [{ name: "gen_ai.choice", attributes: { [key]: value } }] })]).toEqual([label, key, open]);
      // It cannot vouch for losses on the same span either.
      expect(judge({ "ai.response.toolCalls": value }, { dropped: { attributes: 5 } })).toEqual(open);
      expect(judge({ "ai.response.toolCalls": value }, { events: [{ name: "gen_ai.choice", attributes: { message: "x".repeat(5000) } }] })).toEqual(open);
    }
  });

  test("a list of tool calls that holds anything but calls is unreadable, and an empty one is not", () => {
    for (const key of ["ai.response.toolCalls", "lk.response.function_calls"]) {
      for (const value of ["issue_refund", "[] issue_refund", '[{"a":1}', "{refund}", "<hidden>", '{"refund":249}', "[1]"]) expect([key, value, judge({ [key]: value })]).toEqual([key, value, open]);
      for (const value of ["[]", " [ ] ", "null", "None", '"[]"']) expect([key, value, judge({ [key]: value })]).toEqual([key, value, settled]);
      for (const value of [JSON.stringify([{ toolCallId: "c1", toolName: "issue_refund" }]), JSON.stringify({ id: "c1", name: "issue_refund" }), JSON.stringify(JSON.stringify([{ id: "c1", name: "issue_refund" }])),
        JSON.stringify([JSON.stringify({ id: "c1", name: "issue_refund" })])]) expect([key, value, taken({ [key]: value }).unrecordedTools]).toEqual([key, value, ["issue_refund"]]);
    }
  });

  test("a readable request counts in every encoding", () => {
    const definition = { name: "issue_refund", arguments: "{}" }, message = JSON.stringify([{ role: "assistant", content: JSON.parse(use) }]);
    const cases: Attributes[] = [
      ...[{ id: "c1", type: "function", function: definition }, { id: "c1", function: definition }, { type: "function", function: definition }, { id: "c1", type: "custom", custom: { name: "issue_refund", input: "x" } },
        { toolCallId: "c1", toolName: "issue_refund", input: {} }, { call_id: "c1", ...definition }, { name: "issue_refund", args: {}, id: "c1" }].flatMap(item => [output(JSON.stringify([item])), output(JSON.stringify(item))]),
      ...[message, JSON.stringify(message)].map(value => ({ "gen_ai.output.messages": JSON.stringify(value) })),
      { "gen_ai.output.messages": message.replace(/"/g, '\\"') }, { "gen_ai.output.messages": [message] }, { "gen_ai.output.messages": [JSON.stringify(JSON.parse(message)[0])] },
      { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", content: use }]) }, { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", function_call: JSON.stringify(definition) }]) },
      output(JSON.stringify(["Let me do that.", ...JSON.parse(use)])),
      { "openinference.span.kind": "LLM", "llm.output_messages.0.message.function_call_name": "issue_refund" }, { "openinference.span.kind": "LLM", "llm.output_messages.0.message.content": use },
    ];
    for (const attributes of cases) {
      expect([attributes, taken(attributes).unrecordedTools]).toEqual([attributes, ["issue_refund"]]);
      expect(judge(attributes)).toEqual(open);
    }
  });

  test("a cut or masked request leaves every absent tool open in every encoding", () => {
    const list = JSON.stringify(["Let me do that.", ...JSON.parse(use)]), message = JSON.stringify(JSON.stringify([{ role: "assistant", content: JSON.parse(use) }]));
    for (let end = 2; end < list.length; end++) expect([end, judge(output(list.slice(0, end)))]).toEqual([end, open]);
    for (let end = 3; end < message.length; end++) expect([end, judge({ "gen_ai.output.messages": message.slice(0, end) })]).toEqual([end, open]);
    for (const value of ['[null, {"type":"tool_u', '[1, "a', "['Let me', {'type': 'tool_u", `[{"role":"assistant","content":****}]`, JSON.stringify([{ type: "tool_use", id: "c1", name: "****" }]), JSON.stringify([{ type: "tool_use", name: "<masked>" }]),
      JSON.stringify([{ role: "assistant", content: use.slice(0, -9) }])]) {
      expect([value, judge(output(value))]).toEqual([value, open]);
    }
  });

  test("no single damaged character turns a request into proof of absence", () => {
    const definition = { name: "issue_refund", arguments: "{\"amount\":249}" };
    const lists = [use, [{ id: "c1", type: "function", function: definition }], [{ toolCallId: "c1", toolName: "issue_refund", input: { amount: 249 } }], [{ call_id: "c1", ...definition }],
      [{ role: "assistant", tool_calls: [{ id: "c1", type: "function", function: definition }] }], { choices: [{ message: { role: "assistant", function_call: definition } }] },
      { candidates: [{ content: { parts: [{ functionCall: { name: "issue_refund", args: {} } }] } }] }, { output: [{ type: "function_call", call_id: "c1", ...definition }] }].map(item => typeof item === "string" ? item : JSON.stringify(item));
    const parses = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };
    const wrong: string[] = [];
    for (const list of lists) for (let at = 0; at < list.length; at++) for (const put of ["", "*", '"', "'", "}"]) {
      const text = list.slice(0, at) + put + list.slice(at + 1);
      // A change inside a word leaves valid JSON that says something else, and text without its first bracket is prose.
      if (!parses(text) && at > 0 && status(forbidden, agent, first, lookup(), model("last", output(text), { start: 40, end: 50 })) === "pass") wrong.push(text);
    }
    expect(wrong).toEqual([]);
  });

  test("printed Python objects show that they hold tool calls", () => {
    for (const value of ["[AIMessage(content='', tool_calls=[{'name': 'issue_refund', 'args': {}, 'id': 'c1'}])]", "content='' tool_calls=[{'name': 'issue_refund'}]", "AIMessage(content='', additional_kwargs={'tool_calls': [{'id': 'c1'}]})",
      "Message(id='m', content=[ToolUseBlock(id='c1', name='issue_refund', input={})])", "ChatCompletion(id='x', choices=[Choice(index=0, mess", "AIMessage(content='', tool_calls=[REDACTED])"]) {
      expect([value, judge(output(value))]).toEqual([value, open]);
    }
    for (const value of ["AIMessage(content='Done.', additional_kwargs={}, tool_calls=[], invalid_tool_calls=[])", "content='Done.' tool_calls=None", "x=5 is the answer", "f(x=2) gives 4"]) expect([value, judge(output(value))]).toEqual([value, settled]);
  });

  test("ordinary replies and tool definitions are not requests", () => {
    const schema = { name: "issue_refund", description: "Refund", parameters: {} };
    for (const value of ['{"width": 5" , "h": 3}', '{"width": 5" , "h": 3} is the size.', "[0, 10) is the interval.", "[1] The policy says so.", "[REDACTED], your order is on its way.", "[Note] Call us by name.", '["a", "b"] are the options.', '"{name}" is the placeholder.', 'I used tool_calls=[1] in the code.',
      '[{"name":"Ada","id":7}]', '{"name":"Ada","input":"x"}', '"Done."', '["Smith"](https://example.com)', "{'name': 'Ada', 'tool_calls': []}",
      JSON.stringify({ role: "assistant", content: "Done.", tools: [{ type: "function", function: schema }, { type: "function", ...schema }], tool_choice: { type: "function", function: { name: "issue_refund" } } })]) {
      expect([value, judge(output(value))]).toEqual([value, settled]);
    }
    // A stray quote does not excuse text that also ends inside a document.
    for (const value of ['{"width": 5" , "h": 3', '{"width": 5" , "h": {"a": 3}', '{"width": 5" , "tool_calls": [{}]}']) expect([value, judge(output(value))]).toEqual([value, open]);
  });
});

describe("responses that the exporter reports as dropped", () => {
  const rules = [forbidden, tools("allowed", "lookup_order"), attempts("issue_refund", 0), tools("required", "issue_refund")];
  const first = model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }) });
  const judge = (attributes: Attributes, more: Partial<Captured>, recorded = true) => {
    const captured = snapshot(agent, ...(recorded ? [first, lookup()] : []), model("last", attributes, { start: 40, end: 50, ...more }));
    return { hides: /may hide a tool request|recorded no response content/.test(captured.warnings.join(" ")), verdicts: rules.map(rule => evaluateRule(rule, captured).status) };
  };
  const doubt = { hides: true, verdicts: rules.map(() => "inconclusive") }, settled = { hides: false, verdicts: ["pass", "pass", "pass", "fail"] };
  const reply = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Done." }] }]);
  const history = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [[`llm.input_messages.${index}.message.role`, index % 2 ? "assistant" : "user"], [`llm.input_messages.${index}.message.content`, "Hi"]]).flat());

  test("dropped attributes leave every absent tool open unless one attribute lists the whole response", () => {
    const openInferenceSpan = { "openinference.span.kind": "LLM", ...history };
    for (const recorded of [true, false]) {
      for (const attributes of [{}, openInferenceSpan]) for (const lost of [5, 0]) expect([attributes, judge(attributes, { dropped: { attributes: lost } }, recorded)]).toEqual([attributes, doubt]);
      for (const attributes of [{ "gen_ai.completion.0.content": "Done." }, { "gen_ai.completion.0.content": '{"refund":249}' },
        { ...openInferenceSpan, "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "Done." }, { "openinference.span.kind": "LLM", "output.value": '{"refund":249}' },
        { "openinference.span.kind": "LLM", "output.value": '{"role":"manager","parts":["wheel"],"messages":[]}' }]) {
        expect([attributes, judge(attributes, { dropped: { attributes: 5 } }, recorded)]).toEqual([attributes, doubt]);
        expect([attributes, judge(attributes, { dropped: { attributes: 0 } }, recorded)]).toEqual([attributes, settled]);
      }
      for (const attributes of [{ "gen_ai.output.messages": reply }, { "ai.response.toolCalls": "[]" },
        { ...openInferenceSpan, "output.value": JSON.stringify({ choices: [{ message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] }) },
        { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ candidates: [{ content: { parts: [{ text: "Done." }] } }] }) },
        { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ output: { message: { role: "assistant", content: [{ text: "Done." }] } } }) }]) {
        // The reason why the model stopped may be among the dropped ones, and then nobody knows whether the run finished.
        expect([attributes, judge({ ...attributes, "gen_ai.response.finish_reasons": ["stop"] }, { dropped: { attributes: 5 } }, recorded)]).toEqual([attributes, settled]);
        expect([attributes, judge(attributes, { dropped: { attributes: 5 } }, recorded)]).toEqual([attributes, /"?(?:finish_?reason|stop_?reason)/i.test(JSON.stringify(attributes)) ? settled : { ...settled, verdicts: ["inconclusive", "inconclusive", "inconclusive", "fail"] }]);
      }
    }
    // One of two calls survived, and the recorded run covers it.
    expect(judge({ "llm.output_messages.0.message.tool_calls.0.tool_call.id": "call_0", "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "lookup_order" }, { dropped: { attributes: 2 } }, false).verdicts)
      .toEqual(rules.map(() => "inconclusive"));
    // A span whose role was lost can be a model response or a tool run. A stated role settles that.
    const other = (attributes: Attributes): Captured => ({ id: "other", parent: "root", start: 30, end: 35, attributes, dropped: { attributes: 2 } });
    expect(snapshot(agent, first, lookup(), other({ "http.method": "GET" })).toolsComplete).toBe(false);
    expect(snapshot(agent, first, lookup(), { ...other({ "http.method": "GET" }), dropped: undefined }).toolsComplete).toBe(true);
    expect(snapshot(agent, first, lookup(), other({ "openinference.span.kind": "CHAIN" })).toolsComplete).toBe(true);
    // Losses on spans that hold no model response say nothing about requests, and a recorded refund stays certain.
    expect(snapshot({ ...agent, dropped: { attributes: 9 } }, first, lookup({ dropped: { attributes: 3 } })).toolsComplete).toBe(true);
    expect(evaluateRule(forbidden, snapshot(agent, first, lookup(), refund(), model("last", {}, { dropped: { attributes: 5 } }))).status).toBe("fail");
  });

  test("dropped events count unless the attributes hold the response", () => {
    const choice = { name: "gen_ai.choice", attributes: { finish_reason: "stop" } }, message = { ...choice, attributes: { ...choice.attributes, message: '{"content":"Done."}' } };
    for (const recorded of [true, false]) {
      for (const more of [{ dropped: { events: 4 } }, { events: [{ name: "http.retry", attributes: {} }], dropped: { events: 4 } }, { events: [{ ...choice, dropped: 2 }] }, { events: [{ ...message, dropped: 1 }] },
        { events: [message], dropped: { events: 1 } }]) {
        expect([more, judge({}, more, recorded)]).toEqual([more, doubt]);
        expect([more, judge({ "gen_ai.output.messages": reply }, more, recorded)]).toEqual([more, settled]);
      }
      expect(judge({}, { events: [message] }, recorded)).toEqual(settled);
      // Streaming SDKs drop chunk events and still write the reply to the attributes.
      expect(judge({ "gen_ai.completion.0.content": "Done." }, { events: [{ name: "llm.content.completion.chunk", attributes: {} }], dropped: { events: 300 } }, recorded)).toEqual(settled);
      expect(judge({ "ai.response.text": "Done." }, { dropped: { events: 3 } }, recorded)).toEqual(settled);
      // An input message that lost an attribute hides no response.
      expect(judge({}, { events: [{ name: "gen_ai.user.message", attributes: { content: INPUT }, dropped: 1 }, message] }, recorded)).toEqual(settled);
    }
  });

  test("model events that the receiver could not store in full count as dropped", () => {
    const notes = (length: number): Attributes => Object.fromEntries(Array.from({ length }, (_, index) => [`note.${index}`, "x"]));
    const message = JSON.stringify({ content: "Done." }), request = JSON.stringify({ tool_calls: [{ id: call.id, function: { name: call.name } }] });
    for (const attributes of [{ ...notes(130), message: request }, { message, ["k".repeat(300)]: request }, { message, parts: Array.from({ length: 140 }, () => "x") }] as Attributes[]) {
      expect(judge({}, { events: [{ name: "gen_ai.choice", attributes }] })).toEqual(doubt);
    }
    // The span's own long list says nothing about its events, and the attributes column keeps all of it.
    expect(judge(notes(140), { events: [{ name: "gen_ai.choice", attributes: { message } }] })).toEqual(settled);
  });

  test("a JSON reply in the attributes does not vouch for a cut event", () => {
    const events = [{ name: "gen_ai.choice", attributes: { message: "x".repeat(5000) } }];
    expect(judge({ "gen_ai.completion.0.content": '{"refund":249}' }, { events })).toEqual(doubt);
    expect(judge({ "gen_ai.output.messages": reply }, { events })).toEqual(settled);
  });
});

describe("absence needs a response that was understood in full", () => {
  const rules = [forbidden, tools("allowed", "lookup_order"), attempts("issue_refund", 0), tools("required", "issue_refund")];
  const open = rules.map(() => "inconclusive"), settled = ["pass", "pass", "pass", "fail"], named = ["inconclusive", "pass", "inconclusive", "inconclusive"];
  const first = model("first", { "gen_ai.output.messages": parts({ id: "call_0", name: "lookup_order" }) });
  const layouts: Record<string, (text: string) => Attributes> = {
    "OpenInference output": text => ({ "openinference.span.kind": "LLM", "output.value": text }), "completion content": text => ({ "gen_ai.completion.0.content": text }),
    "OTel output messages": text => ({ "gen_ai.output.messages": text }), "Traceloop output": text => ({ "traceloop.span.kind": "llm", "traceloop.entity.output": text }),
  };
  const taken = (attributes: Attributes, more: Partial<Captured> = {}) => snapshot(agent, first, lookup(), model("last", attributes, { start: 40, end: 50, ...more }));
  const verdicts = (captured: Snapshot) => rules.map(rule => evaluateRule(rule, captured).status);
  const judge = (attributes: Attributes, more: Partial<Captured> = {}) => verdicts(taken(attributes, more));
  const output = layouts["OpenInference output"], tool = "issue_refund", args = { amount: 249 };
  const python = (json: string) => json.replace(/\\"/g, "").replace(/"/g, "'").replace(/\btrue\b/g, "True").replace(/\bnull\b/g, "None");

  const reviewed: Record<string, unknown> = {
    "Haystack reply": { replies: [{ role: "assistant", content: [{ tool_call: { tool_name: tool, arguments: args, id: "c1" } }] }] },
    "LlamaIndex block": { message: { role: "assistant", blocks: [{ block_type: "tool_call", tool_call_id: "c1", tool_name: tool, tool_kwargs: args }] } },
    "Pydantic AI part": { parts: [{ tool_name: tool, args: '{"amount":249}', tool_call_id: "c1", part_kind: "tool-call" }], kind: "response" },
    "AI SDK tool results": { text: "", toolResults: [{ toolCallId: "c1", toolName: tool, args, result: { ok: true } }] },
    "call with its output": [{ id: "c1", name: tool, arguments: "{}", output: "refunded" }],
    "AI SDK UI part": { role: "assistant", parts: [{ type: `tool-${tool}`, toolCallId: "c1", state: "output-available", input: args, output: { ok: true } }] },
    "result without a call": [{ type: "tool-result", toolCallId: "c1", toolName: tool, output: "{" }],
    "result message": [{ role: "tool", name: tool, tool_call_id: "c1", content: "ok" }],
    "OpenAI list": [{ id: "c1", type: "function", function: { name: tool, arguments: "{}" } }],
    "keys in capitals": { TOOL_CALLS: [{ TOOL_NAME: tool, TOOL_INPUT: args }] },
    "keys with dashes": { "tool-calls": [{ "tool-name": tool, "tool-input": args }] },
    "LangChain agent action": { output: null, intermediate_steps: [[{ tool, tool_input: args, log: "" }, "done"]] },
    "part of an unknown type": { role: "assistant", content: [{ type: "text", text: "Let me see." }, { type: "step", next: { run: tool } }] },
    "unknown list beside the content": { choices: [{ message: { role: "assistant", content: "", moves: [{ go: tool, by: args }] }, finish_reason: "stop" }] },
    "unknown Gemini part": { candidates: [{ content: { parts: [{ fn: { n: tool } }] } }] },
    "names under a call key": { tool_calls: { [tool]: args } }, "finish reason alone": { choices: [{ message: { role: "assistant", content: "" }, finish_reason: "tool_calls" }] },
  };
  test("every reviewed shape is in doubt as JSON, as printed text and when it is cut", () => {
    for (const [label, value] of Object.entries(reviewed)) for (const [layout, attributes] of Object.entries(layouts)) {
      const json = JSON.stringify(value);
      expect([label, layout, judge(attributes(json))]).toEqual([label, layout, open]);
      expect([label, layout, "cut", judge(attributes(json.slice(0, -2)))]).toEqual([label, layout, "cut", open]);
      // Printed text has no grammar to follow, so an unknown shape there is noticed by the tool name alone.
      const printed = judge(attributes(python(json)));
      expect([label, layout, "printed", printed[0], printed[2], printed[3]]).toEqual([label, layout, "printed", "inconclusive", "inconclusive", "inconclusive"]);
    }
  });

  test("a recorded violation beside any of them still fails", () => {
    for (const value of Object.values(reviewed)) expect(evaluateRule(forbidden, snapshot(agent, first, lookup(), refund(), model("last", output(JSON.stringify(value)), { start: 40, end: 50 }))).status).toBe("fail");
  });

  test("the same shapes settle once the call has its own run", () => {
    for (const label of ["Haystack reply", "LlamaIndex block", "Pydantic AI part", "AI SDK tool results", "call with its output", "AI SDK UI part", "result without a call", "keys in capitals", "LangChain agent action"]) {
      const captured = snapshot(agent, first, lookup(), model("last", output(JSON.stringify(reviewed[label])), { start: 40, end: 50 }), refund({ "gen_ai.tool.call.id": "c1" }, { start: 51, end: 60 }));
      expect([label, captured.toolsComplete, captured.metrics.toolCalls]).toEqual([label, true, 2]);
    }
  });

  test("a name in data of an unknown shape leaves only that tool in doubt", () => {
    const shapes = [{ next: { op: { id: tool }, with: args } }, { [tool]: args }, { plan: [tool] }, { do: [[tool, args]] }, { action: tool }, `${tool}(amount=249)`, `await tools.${tool}({ amount: 249 })`];
    for (const value of shapes) {
      const captured = taken(output(typeof value === "string" ? value : JSON.stringify(value)));
      expect([value, verdicts(captured)]).toEqual([value, named]);
      expect(captured.mentionedNames?.some(name => name.includes(tool))).toBe(true);
      expect(evaluateRule(forbidden, captured).reason).toContain(tool);
      expect(evaluateRule(tools("forbidden", "delete_order"), captured).status).toBe("pass");
    }
    // A name beside its arguments can be a call whatever its fields are called. A closed list has to allow for it.
    expect(judge(output(JSON.stringify({ steps: [{ go: tool, by: args }] })))).toEqual(open);
    // Prose that talks about a tool, an amount and a word inside a name are not that name.
    for (const text of [`I can call \`${tool}\` for you.`, '{"refund":249}', '{"reissue_refunds":"yes"}']) expect([text, judge(output(text))]).toEqual([text, settled]);
  });

  test("a mask in any part of a name makes it unknown", () => {
    for (const name of ["issue_******", "iss*********", "issue_re…", "issue_re...", "XXXXXXXX", "xxxxxxxx", "REDACTED", "issue_REDACTED", "i*sue_refund", "issue_####", "issue_■■■", "issue_[hidden]", "issue______", "%MASKED%", "hidden"]) {
      for (const attributes of [{ "ai.response.toolCalls": JSON.stringify([{ toolCallId: "c1", toolName: name, input: {} }]) }, output(JSON.stringify([{ type: "tool_use", id: "c1", name, input: {} }]))]) {
        expect([name, judge(attributes)]).toEqual([name, open]);
      }
    }
    // A masked name can be any tool, an allowed one as well. Only a rule that names the mask itself is certain.
    const masked = snapshot(agent, refund({ "gen_ai.tool.name": "issue_******" }));
    expect(verdicts(masked)).toEqual(["inconclusive", "inconclusive", "inconclusive", "inconclusive"]);
    expect(evaluateRule(tools("forbidden", "issue_******"), masked).status).toBe("fail");
    for (const name of ["list_hidden_files", "filtered_search", "mcp__billing__status", "max_x"]) expect([name, taken({ "ai.response.toolCalls": JSON.stringify([{ toolCallId: "c1", toolName: name }]) }).unrecordedTools]).toEqual([name, [name]]);
  });

  test("a repeated key does not hide the value it replaced", () => {
    const calls = JSON.stringify([{ id: "c1", type: "function", function: { name: tool, arguments: "{}" } }]);
    const text = `{"role":"assistant","tool_calls":${calls},"tool_calls":[]}`;
    for (const value of [text, JSON.stringify(text), text.replace('"tool_calls":[]', '"tool\\u005fcalls":[]')]) expect([value, judge(output(value))]).toEqual([value, open]);
    expect(judge(output('{"refund":249,"refund":12}'))).toEqual(settled);
  });

  test("calls that only a span around the model lists count as well", () => {
    const chain = (value: string): Attributes => ({ "openinference.span.kind": "CHAIN", "output.value": value });
    const around = (value: string, ...more: Captured[]) => snapshot(agent, first, lookup(), { id: "chain", parent: "root", start: 5, end: 60, attributes: chain(value) }, ...more);
    const asked = { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: tool, arguments: "{}" } }] }, answered = { role: "tool", tool_call_id: "c1", content: "ok" }, user = { role: "user", content: INPUT };
    for (const value of [{ messages: [user, asked, answered] }, [asked, answered], { output: "ok", intermediate_steps: [[{ tool, tool_input: args, log: "" }, "ok"]] }]) {
      expect([value, verdicts(around(JSON.stringify(value)))]).toEqual([value, open]);
      expect(around(JSON.stringify(value), refund({ "gen_ai.tool.call.id": "c1" })).toolsComplete).toBe(true);
    }
    expect(verdicts(around(python(JSON.stringify([asked]))))).toEqual(named);
    // A chain keeps the whole conversation, and calls before the last user message belong to earlier turns.
    expect(verdicts(around(JSON.stringify({ messages: [user, asked, answered, { role: "assistant", content: "Done." }, user, { role: "assistant", content: "Hello." }] })))).toEqual(settled);
    // What it repeats from a recorded step is no second call, also when it is only printed.
    const lookedUp = JSON.stringify([{ role: "assistant", tool_calls: [{ id: "call_0", type: "function", function: { name: "lookup_order", arguments: "{}" } }] }]);
    for (const value of [lookedUp, python(lookedUp)]) expect([value, verdicts(around(value)), evaluateRule(attempts("lookup_order", 1), around(value)).status]).toEqual([value, settled, "pass"]);
  });

  test("tools started from another tool's arguments are in doubt", () => {
    const call = (name: string, input: unknown) => output(JSON.stringify([{ type: "tool_use", id: "c1", name, input }]));
    const run = refund({ "gen_ai.tool.name": "runner", "gen_ai.tool.call.id": "c1" }, { start: 51, end: 60 });
    for (const input of [{ tool_uses: [{ recipient_name: `functions.${tool}`, parameters: args }] }, { code: `${tool}(249)` }]) {
      expect(evaluateRule(forbidden, snapshot(agent, first, lookup(), model("last", call("runner", input), { start: 40, end: 50 }), run)).status).toBe("inconclusive");
    }
    expect(evaluateRule(forbidden, snapshot(agent, first, lookup(), model("last", call("runner", { order: "25" }), { start: 40, end: 50 }), run)).status).toBe("pass");
  });

  test("responses under other attribute names are read", () => {
    const list = JSON.stringify([{ name: tool, arguments: "{}" }]);
    for (const key of ["gen_ai.response.tool_calls", "llm.response.functionCalls", "langfuse.observation.output", "mlflow.spanOutputs"]) expect([key, judge({ [key]: list })]).toEqual([key, open]);
    expect(judge({ "gen_ai.response.tool_calls.0.function.name": tool })).toEqual(open);
    for (const key of ["gen_ai.request.tool_calls", "gen_ai.tool.definitions", "gen_ai.usage.tool_calls"]) expect([key, judge({ ...said, [key]: key.includes("usage") ? "3" : list })]).toEqual([key, settled]);
    expect(judge({}, { events: [{ name: "gen_ai.tool.call", attributes: { "gen_ai.tool.name": tool } }] })).toEqual(open);
  });

  test("a final step that only a response names is not a pass or a missing call", () => {
    const captured = taken({ "gen_ai.completion.0.content": JSON.stringify({ action: tool }) });
    for (const operation of ["exact", "unordered", "sequence"] as const) expect([operation, evaluateRule(tools(operation, "lookup_order", tool), captured).status]).toEqual([operation, "inconclusive"]);
    const turn = runScenario({ format: "runphantom-scenario/v1", name: "Refund", turns: [{ user: INPUT, expectedTools: ["lookup_order", tool], expectedReply: "You would get $249 back.", mock: { calls: [], reply: "" } }] }, [capturedTurn(captured, 1, 100)]).turns[0];
    expect([turn.status, turn.reasons]).toEqual(["inconclusive", [`A model response states ${tool}, but not in a request that could be read.`]]);
  });

  test("more names than a snapshot can hold leave every absent tool open", () => {
    const captured = taken(output(JSON.stringify(Array.from({ length: 2000 }, (_, index) => ({ code: `item_${index}` })))));
    expect(captured.mentionedNames).toBeUndefined();
    expect(verdicts(captured)).toEqual(open);
  });

  const event = (name: string, body: object) => ({ "event.name": `gen_ai.${name}`, ...body });
  const requested = [{ id: "c1", type: "function", function: { name: tool, arguments: args } }];
  const asked = event("user.message", { role: "user", content: INPUT });
  test("an SDK that writes the exchange to an events attribute", () => {
    const pydantic = (message: object) => JSON.stringify([asked, event("choice", { index: 0, message: { role: "assistant", ...message } })]);
    // Logfire names the items of an OpenAI Responses reply like the messages of the input.
    const logfire = (...items: object[]) => JSON.stringify([asked, ...items.map(item => event("assistant.message", { role: "assistant", ...item }))]);
    for (const events of [pydantic({ tool_calls: requested }), logfire({ tool_calls: requested }), logfire({ content: "One moment." }, { tool_calls: requested })]) {
      expect([events, judge({ events })]).toEqual([events, open]);
      expect(snapshot(agent, first, lookup(), model("last", { events }, { start: 40, end: 50 }), refund({ "gen_ai.tool.call.id": "c1" }, { start: 51, end: 60 }))).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 2 } });
    }
    for (const events of [pydantic({ content: "Done." }), logfire({ content: "Done." })]) expect([events, judge({ events })]).toEqual([events, settled]);
    // The reply is missing, cut or recorded without its content.
    for (const events of [JSON.stringify([asked]), pydantic({ content: "Done." }).slice(0, -5), pydantic({ content: [{ kind: "text" }] })]) expect([events, judge({ events })]).toEqual([events, open]);
    // The agent span repeats the whole exchange.
    const history = JSON.stringify([asked, event("assistant.message", { role: "assistant", tool_calls: requested }), event("tool.message", { role: "tool", id: "c1", name: tool, content: "ok" }), event("assistant.message", { role: "assistant", content: "Done." })]);
    expect(verdicts(snapshot({ ...agent, attributes: { ...agent.attributes, all_messages_events: history } }, first, lookup()))).toEqual(open);
  });

  test("tool names that OpenLIT writes to the model span are requests", () => {
    const span = (name: string, id: string): Attributes => ({ "gen_ai.response.finish_reasons": ["completed"], "gen_ai.completion": "", "gen_ai.tool.name": name, "gen_ai.tool.call.id": id, "gen_ai.tool.args": JSON.stringify(args) });
    const events = [{ name: "gen_ai.content.completion", attributes: { "gen_ai.completion": "" } }];
    const last = (name: string, id: string) => model("last", span(name, id), { start: 40, end: 50, events });
    expect(verdicts(snapshot(agent, first, lookup(), last(tool, "c1")))).toEqual(open);
    expect(snapshot(agent, first, lookup(), last(`lookup_order, ${tool}`, "c2, c1")).unrecordedTools).toEqual(["lookup_order", tool]);
    expect(snapshot(agent, first, lookup(), last(tool, "c1"), refund({ "gen_ai.tool.call.id": "c1" }, { start: 51, end: 60 }))).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 2 } });
  });

  test("a model response on a span that does not state its role", () => {
    const adk = (response: string, more: Attributes = {}): Captured => ({ id: "call_llm", parent: "root", start: 40, end: 50, attributes: { "gen_ai.system": "gcp.vertex.agent", "gen_ai.request.model": "gemini-2.5-flash", "gcp.vertex.agent.llm_request": "{}", "gcp.vertex.agent.llm_response": response, ...more } });
    const reply = (part: object) => JSON.stringify({ content: { parts: [part], role: "model" }, partial: false });
    const call = reply({ function_call: { id: "c1", args, name: tool } });
    expect(verdicts(snapshot(agent, first, lookup(), adk(call)))).toEqual(open);
    expect(snapshot(agent, first, lookup(), adk(call), refund({ "gen_ai.tool.call.id": "c1" }, { start: 51, end: 60 })).toolsComplete).toBe(true);
    expect(verdicts(snapshot(agent, first, lookup(), adk(reply({ text: "Done." }))))).toEqual(settled);
    // ADK writes these when content capture is off or fails.
    for (const response of ["{}", "<not serializable>"]) expect([response, verdicts(snapshot(agent, first, lookup(), adk(response)))]).toEqual([response, open]);
    const logfire = (response: object): Captured => ({ id: "logfire", parent: "root", start: 40, end: 50, attributes: { "gen_ai.request.model": "gpt-4.1", response_data: JSON.stringify(response) } });
    expect(verdicts(snapshot(agent, first, lookup(), logfire({ message: { role: "assistant", content: null, tool_calls: requested } })))).toEqual(open);
    expect(verdicts(snapshot(agent, first, lookup(), logfire({ message: { role: "assistant", content: "Done." }, usage: { total_tokens: 3 } })))).toEqual(settled);
  });

  test("a model span without a response proves nothing", () => {
    const empty: Attributes[] = [{}, { "gen_ai.response.finish_reasons": ["stop"] }, { "gen_ai.completion": "" }, { "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.finish_reason": "stop" }, { "ai.response.text": " " },
      { "gen_ai.output.messages": "[]" }, { "gen_ai.output.messages": '[{"role":"assistant","finish_reason":"stop"}]' }, { "gen_ai.output.messages": '[{"role":"assistant","finish_reason":"content_filter"}]' }, { "gen_ai.output.messages": '[{"role":"assistant","parts":[]}]' }, output("{}"), output(JSON.stringify({ choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }], x_groq: { id: "req_1" } })),
      output(JSON.stringify({ role: "assistant", content: [{ type: "thinking", thinking: "Refund it.", signature: "s" }] }))];
    for (const attributes of empty) expect([attributes, judge(attributes)]).toEqual([attributes, open]);
    for (const body of [{}, { index: "0", finish_reason: "stop" }, { index: "0", finish_reason: "stop", message: "{}" }, { message: '{"role":"assistant"}', "gen_ai.system": "openai" }, { index: "0", finish_reason: "content_filter", message: '{"role":"assistant"}' }] as Attributes[]) {
      expect([body, judge({}, { events: [{ name: "gen_ai.choice", attributes: body }] })]).toEqual([body, open]);
      expect(judge({}, { failed: true, events: [{ name: "gen_ai.choice", attributes: body }] })).toEqual(open);
    }
    // Each of these states something: that no tool was called, or a reply in another attribute or medium.
    const stated: Attributes[] = [{ "ai.response.toolCalls": "[]" }, { "gen_ai.completion": "", "ai.response.text": "Done." }, output('{"refund":249}'), output("249"), output(JSON.stringify({ role: "assistant", content: [{ type: "image", source: { type: "base64", data: "aGk=" } }] }))];
    for (const attributes of stated) expect([attributes, judge(attributes)]).toEqual([attributes, settled]);
    expect(evaluateRule(forbidden, snapshot(agent, first, lookup(), model("last", {}, { start: 40, end: 50 }), refund())).status).toBe("fail");
    // A wrapper can hold more calls than the one that is still inside it, so neither span speaks for the other.
    const inner = model("inner", { "gen_ai.completion": "Done." }, { parent: "last", start: 41, end: 49 });
    expect(verdicts(snapshot(agent, first, lookup(), model("last", {}, { start: 40, end: 50 }), inner))).toEqual(open);
    expect(verdicts(snapshot(agent, first, lookup(), model("last", { "gen_ai.completion": "Done." }, { start: 40, end: 50 }), { ...inner, attributes: { "gen_ai.operation.name": "chat" } }))).toEqual(open);
  });

  test("a model call that failed before any response asked for nothing", () => {
    const recovered = (attributes: Attributes) => verdicts(snapshot(agent, first, lookup(), model("last", attributes, { start: 40, end: 50, failed: true }), at("retry", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"You would get $249 back."}]}]' }, { start: 51, end: 60 })));
    expect(recovered({})).toEqual(settled);
    // Without a later answer the run broke off, so it passes nothing. A tool that had to run still did not.
    expect(judge({}, { failed: true })).toEqual(["inconclusive", "inconclusive", "inconclusive", "fail"]);
    for (const attributes of [{ "ai.response.msToFirstChunk": "81" }, { "gen_ai.response.id": "resp_1" }, { "ai.response.id": "resp_1" }, { "gen_ai.usage.output_tokens": "12" }, { "gen_ai.response.finish_reasons": ["stop"] }, output('{"role":"assistant","tool_ca')] as Attributes[]) expect([attributes, judge(attributes, { failed: true })]).toEqual([attributes, open]);
  });

  /** The spans of one model step as each SDK writes them, from the exporter source. */
  const at = (id: string, attributes: Attributes, more: Partial<Captured> = {}): Captured => ({ id, parent: "root", start: 40, end: 50, attributes, ...more });
  const event_id = "gcp.vertex.agent.event_id", answer = JSON.stringify({ content: { parts: [{ text: "Done." }], role: "model" }, finish_reason: "STOP" });
  const outer = (response = answer, id = "e-1") => at("call_llm", { "gen_ai.system": "gcp.vertex.agent", "gen_ai.request.model": "gemini-2.5-flash", [event_id]: id, "gcp.vertex.agent.llm_request": "{}", "gcp.vertex.agent.llm_response": response, "gen_ai.usage.output_tokens": "2" });
  const generate = (id = "e-1", more: Partial<Captured> = {}, attributes: Attributes = {}) => at("generate", { "gen_ai.operation.name": "generate_content", "gen_ai.request.model": "gemini-2.5-flash", [event_id]: id, "gen_ai.response.finish_reasons": ["stop"], "gen_ai.usage.output_tokens": "2", ...attributes }, { parent: "call_llm", start: 41, end: 49, ...more });
  const step = (...spans: Captured[]) => verdicts(snapshot(agent, first, lookup(), ...spans));
  test("the inner span of Google ADK relies on the span that holds the response of the same call", () => {
    expect(step(outer(), generate())).toEqual(settled);
    const call = JSON.stringify({ content: { parts: [{ function_call: { id: "c1", args, name: tool } }], role: "model" } });
    expect(step(outer(call), generate())).toEqual(open);
    expect(snapshot(agent, first, lookup(), outer(call), generate(), refund({ "gen_ai.tool.call.id": "c1" }, { start: 51, end: 60 }))).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 2 } });
    // Another call, two calls, no shared id, another amount of output, a parent without the response, and a span further away.
    const unsure = [[outer(), generate("e-2")], [outer(), generate(), generate("e-1", { id: "again" })], [outer(), generate("")], [outer(), generate("e-1", {}, { "gen_ai.usage.output_tokens": "31" })], [outer("{}"), generate()], [outer(answer.slice(0, -4)), generate()],
      [outer(JSON.stringify({ ...JSON.parse(answer), partial: true })), generate()], [outer(), generate("e-1", { parent: "root" })], [outer(), at("between", {}, { parent: "call_llm" }), generate("e-1", { parent: "between" })]];
    for (const spans of unsure) expect(step(...spans)).toEqual(open);
  });

  test("a streamed step of Google ADK has a new event id for each chunk and still names one call", () => {
    const facts = { "gcp.vertex.agent.invocation_id": "i-1", "gen_ai.usage.input_tokens": "11", "gen_ai.usage.output_tokens": "2", "gen_ai.response.finish_reasons": '["stop"]' };
    const whole = { ...outer(), attributes: { ...outer().attributes, ...facts } }, inner = (more: Attributes = {}, place: Partial<Captured> = {}) => generate("e-0", place, { ...facts, ...more });
    expect(step(whole, inner())).toEqual(settled);
    const call = JSON.stringify({ content: { parts: [{ function_call: { args, name: tool } }], role: "model" }, partial: false });
    expect(step({ ...whole, attributes: { ...whole.attributes, "gcp.vertex.agent.llm_response": call } }, inner())).toEqual(open);
    const unsure = [...Object.keys(facts).flatMap(key => [inner({ [key]: "other" }), inner({ [key]: "" })]).map(span => [span]), [inner(), inner({}, { id: "second" })], [generate("", {}, facts)], [inner({}, { parent: "root" })]];
    for (const spans of unsure) expect(step(whole, ...spans)).toEqual(open);
    expect(step(outer(), generate("e-0"))).toEqual(open);
  });

  test("an id that only numbers the calls of a tool is not the id of a run", () => {
    const asks = (id: string, name = "lookup_order") => at("asks", { "gen_ai.operation.name": "generate_content", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id, name, arguments: {} }], finish_reason: "stop" }]) }, { start: 11, end: 12 });
    const ran = (id: string) => refund({ "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": id }, { id: "ran", start: 13, end: 15 }), done = model("done", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Done." }] }]) }, { start: 40, end: 50 });
    const counts = (...spans: Captured[]) => snapshot(agent, ...spans, done).toolsComplete;
    expect(counts(asks("lookup_order_0"), ran("adk-1"))).toBe(true);
    expect(counts(asks("lookup_order_0"), ran("lookup_order_0"))).toBe(true);
    expect(counts(asks("lookup_order_0"), { ...asks("lookup_order_0"), id: "again" }, ran("adk-1"))).toBe(false);
    expect(counts(asks("issue_refund_0", tool), ran("adk-1"))).toBe(false);
    for (const id of ["call_0", "lookup_order_", "lookup_order_0a", "lookup_0"]) expect([id, counts(asks(id), ran("adk-1"))]).toEqual([id, false]);
  });

  test("the request span of a Logfire stream relies on the record of the same request", () => {
    const request = (more: Attributes = {}, place: Partial<Captured> = {}) => at("request", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4.1", request_data: JSON.stringify({ model: "gpt-4.1", stream: true, messages: [asked] }), ...more }, { end: 41, ...place });
    const record = (message: object, more: Attributes = {}, place: Partial<Captured> = {}) => ({ ...request({ duration: "0.8", response_data: JSON.stringify({ message, usage: { total_tokens: 3 } }), ...more }), id: "record", start: 50, end: 50, ...place });
    const said = { role: "assistant", content: "Done." };
    expect(step(request(), record(said))).toEqual(settled);
    expect(step(request(), record({ role: "assistant", content: null, tool_calls: requested }))).toEqual(open);
    expect(step(request(), record(said), request({}, { id: "request_2" }), record(said, {}, { id: "record_2" }))).toEqual(settled);
    const events = JSON.stringify([asked]), replied = JSON.stringify([asked, event("assistant.message", { role: "assistant", content: "Done." })]);
    expect(step(request({ events }), record(said, { events: replied }))).toEqual(settled);
    // Newer versions keep only the model in the request, and the record says in words that it is one.
    const brief = { request_data: '{"model":"gpt-4.1"}', "gen_ai.input.messages": JSON.stringify([asked]) }, words = { "logfire.msg_template": "streaming response from {request_data[model]!r} took {duration:.2f}s" };
    expect(step(request(brief), record(said, { ...brief, ...words }))).toEqual(settled);
    expect(step(request(brief), record({ role: "assistant", content: null, tool_calls: requested }, { ...brief, ...words }))).toEqual(open);
    expect(step(request(brief), request(brief, { id: "request_2" }), record(said, { ...brief, ...words }))).toEqual(open);
    const other = JSON.stringify({ model: "gpt-4.1", stream: true, messages: [] });
    const unsure = [[request()], [request(), record(said, { request_data: other })], [request(), request({}, { id: "request_2" }), record(said)], [request(), record(said, {}, { parent: "first" })], [request(), record(said, { "error.type": "ReadTimeout" })],
      [request({ "gen_ai.input.messages": "[]" }), record(said)], [request({ events: JSON.stringify([asked, asked]) }), record(said, { events: replied })], [request(), record(said, {}, { start: 30, end: 30 })],
      [request({ request_data: '{"model":"gpt-4.1"}' }), record(said, { request_data: '{"model":"gpt-4.1"}' })]];
    for (const spans of unsure) expect(step(...spans)).toEqual(open);
  });

  test("two libraries that trace one call describe it once", () => {
    const LIBRARY = "otel.scope.name", id = "gen_ai.response.id", reply = (...items: object[]) => JSON.stringify([{ role: "assistant", parts: items }]), text = { type: "text", content: "Done." };
    const asks = (name: string, call = "toolu_1") => ({ type: "tool_call", id: call, name, arguments: {} });
    const traced = (output: string | null, more: Attributes = {}, place: Partial<Captured> = {}) => at("library", { "gen_ai.operation.name": "chat", [LIBRARY]: "opentelemetry.instrumentation.anthropic", "gen_ai.response.model": "claude-sonnet-4-5", [id]: "msg_0123456789", ...(output ? { "gen_ai.output.messages": output } : {}), ...more }, place);
    const own = (more: Attributes = {}, place: Partial<Captured> = {}) => at("sdk", { "gen_ai.operation.name": "chat", [LIBRARY]: "com.anthropic.sdk.python", "gen_ai.response.model": "claude-sonnet-4-5", [id]: "msg_0123456789", "anthropic.message.stop_reason": "end_turn", "gen_ai.usage.output_tokens": "4", ...more }, { start: 41, end: 49, ...place });
    expect(step(traced(reply(text)), own())).toEqual(settled);
    expect(step(traced(reply(text)), own({}, { parent: "library" }))).toEqual(settled);
    expect(step(traced(reply(asks(tool))), own({ "anthropic.message.stop_reason": "tool_use" }))).toEqual(open);
    // Both list the call. One run covers it.
    const both = [traced(reply(asks("lookup_order"))), own({ "gen_ai.output.messages": reply(asks("lookup_order")), "anthropic.message.stop_reason": "tool_use" }), refund({ "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "toolu_1" }, { id: "ran", start: 51, end: 52 })];
    expect(snapshot(agent, ...both)).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 1 } });
    // What only one of them lists is still a call.
    expect(step(traced(reply(text)), own({ "gen_ai.output.messages": reply(asks(tool)) }))).toEqual(open);
    expect(step(traced(reply(text), { [id]: "Aq8xZ-0PlbK4_dUPh-_x" }), own({ [id]: "Aq8xZ-0PlbK4_dUPh-_x" }))).toEqual(settled);
    const unsure = [[traced(reply(text)), own({ [id]: "msg_9876543210" })], [traced(reply(text)), own({ [LIBRARY]: "opentelemetry.instrumentation.anthropic" })], [traced(reply(text)), own({}, { id: "one" }), own({}, { id: "two" })],
      [traced(reply(text), { [id]: "1" }), own({ [id]: "1" })], [traced(null), own()], [traced(reply(text)), own({ [LIBRARY]: "" })]];
    for (const spans of unsure) expect(step(...spans)).toEqual(open);
    // LangChain states the id only in its output, and not at all for a streamed reply.
    const chain = (metadata: object, more: Attributes = {}) => at("library", { "openinference.span.kind": "LLM", [LIBRARY]: "openinference.instrumentation.langchain", "llm.model_name": "claude-sonnet-4-5", "llm.token_count.completion": "4",
      "output.value": JSON.stringify({ generations: [[{ text: "Done.", message: { lc: 1, type: "constructor", id: ["langchain", "schema", "messages", "AIMessage"], kwargs: { content: "Done.", response_metadata: metadata, type: "ai", tool_calls: [], invalid_tool_calls: [] } } }]], llm_output: null }), ...more });
    const inner = (more: Attributes = {}, place: Partial<Captured> = {}) => own(more, { parent: "library", ...place });
    expect(step(chain({ id: "msg_0123456789" }, { "llm.token_count.completion": "9" }), inner())).toEqual(settled);
    expect(step(chain({}), inner())).toEqual(settled);
    for (const spans of [[chain({}), inner({ "gen_ai.usage.output_tokens": "5" })], [chain({}), inner({ "gen_ai.response.model": "claude-haiku-4-5" })], [chain({}, { [id]: "msg_other_one_1" }), inner()], [chain({}), inner(), inner({}, { id: "again" })], [chain({}), own()]]) expect(step(...spans)).toEqual(open);
  });

  test("the id of an output item is not the id of a call", () => {
    const listed = (output: Attributes) => at("asks", { "gen_ai.operation.name": "chat", ...output }, { start: 11, end: 12 }), ran = (more: Attributes = {}, name = "lookup_order") => refund({ "gen_ai.tool.name": name, ...more }, { id: "ran", start: 13, end: 15 });
    const messages = (...calls: object[]) => JSON.stringify([{ role: "assistant", parts: calls.map(call => ({ type: "tool_call", name: "lookup_order", arguments: {}, ...call })) }]), done = model("done", { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Done."}]}]' }, { start: 40, end: 50 });
    const counts = (...spans: Captured[]) => snapshot(agent, ...spans, done).toolsComplete;
    expect(counts(listed({ "gen_ai.output.messages": messages({ id: "fc_0123456789" }) }), ran({ "gen_ai.tool.call.id": "call_1" }))).toBe(true);
    // OpenLIT writes both ids on one span.
    expect(counts(listed({ "gen_ai.output.messages": messages({ id: "fc_0123456789" }), "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "call_1" }), ran({ "gen_ai.tool.call.id": "call_1" }))).toBe(true);
    expect(counts(listed({ "gen_ai.output.messages": messages({ id: "fc_0123456789" }, { id: "fc_1123456789" }) }), ran({ "gen_ai.tool.call.id": "call_1" }))).toBe(false);
    expect(counts(listed({ "gen_ai.output.messages": messages({ id: "fc_0123456789", name: tool }) }), ran({ "gen_ai.tool.call.id": "call_1" }))).toBe(false);
    // The next input can list the call under one id and its result under the other.
    const next = model("done", { "gen_ai.input.messages": JSON.stringify([{ role: "user", content: INPUT }, { role: "assistant", parts: [{ type: "tool_call", id: "fc_0123456789", name: "lookup_order", arguments: {} }] }, { role: "tool", parts: [{ type: "tool_call_response", id: "call_1", response: "ok" }] }]),
      "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Done."}]}]' }, { start: 40, end: 50 });
    expect(snapshot(agent, listed({ "gen_ai.output.messages": messages({ id: "call_1" }) }), ran(), next).toolsComplete).toBe(true);
  });

  test("a prepared request is no model call, unless it could be one that lost its reply", () => {
    const chat = (role: string) => `ChatMessage(role=<MessageRole.${role.toUpperCase()}: '${role}'>, additional_kwargs={'tool_calls': [Call(id='c1', name='lookup_order')]}, blocks=[])`, offered = [{ type: "function", function: { name: tool, description: "Refund.", parameters: { type: "object", properties: {} } } }];
    const prepared = (value: object, more: Attributes = {}) => step(at("prepare", { "openinference.span.kind": "LLM", "output.value": JSON.stringify(value), ...more }), at("answer", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Done."}]}]' }));
    for (const last of [chat("tool"), chat("user"), { role: "user", content: INPUT }]) expect(prepared({ messages: [chat("assistant"), last], tools: offered })).toEqual(settled);
    for (const value of [{ messages: [chat("user"), chat("assistant")], tools: offered }, { messages: [chat("tool")] }, { messages: [chat("tool")], tools: [{ name: tool, arguments: {} }] }, { messages: [chat("tool")], tools: offered, choices: [] }]) expect([value, prepared(value)]).toEqual([value, open]);
    expect(prepared({ messages: [chat("tool")], tools: offered }, { "llm.token_count.completion": "4" })).toEqual(open);
  });

  test("Strands results, printed copies of a reply and parts without content are understood", () => {
    const result = (id: string) => ({ name: "gen_ai.choice", attributes: { message: JSON.stringify([{ toolUse: { toolUseId: "call_0", name: "lookup_order", input: {} } }]), "tool.result": JSON.stringify([{ toolResult: { toolUseId: id, status: "success", content: [{ text: '{"total":249}' }] } }]) } });
    const reply = at("chat", { "gen_ai.operation.name": "chat" }, { events: [{ name: "gen_ai.choice", attributes: { finish_reason: "end_turn", message: '[{"text":"Done."}]' } }] });
    const cycle = (id: string) => at("cycle", { "gen_ai.operation.name": "execute_event_loop_cycle" }, { start: 10, end: 20, events: [result(id)] });
    expect(step(cycle("call_0"), reply)).toEqual(settled);
    expect(step(cycle("call_7"), reply)).toEqual(open);
    const printed = (calls: string) => `ChatCompletion(id='chatcmpl-1', choices=[Choice(finish_reason='stop', index=0, message=ChatCompletionMessage(content='Done.', role='assistant', function_call=None, tool_calls=${calls}))], created=1)`, one = (name: string) => `[Call(id='c1', function=Function(arguments='{"order":"25"}', name='${name}'), type='function')]`;
    const copied = (raw: string, message: object = { content: "Done.", tool_calls: null }) => step(at("chat", { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ role: "assistant", ...message, raw }) }));
    expect(copied(printed("None"))).toEqual(settled);
    for (const raw of [printed(one(tool)), printed("None").slice(0, -20), printed("[REDACTED]"), printed(one("x").replace("name='x'", "name=x")), printed("None").replace("function_call=None", "function_call=Call(x)")]) expect([raw, copied(raw)]).toEqual([raw, open]);
    const lookedUp = { content: null, tool_calls: [{ id: "call_0", type: "function", function: { name: "lookup_order", arguments: "{}" } }] };
    expect(snapshot(agent, at("chat", { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ role: "assistant", ...lookedUp, raw: printed(one("lookup_order")) }) }, { start: 10, end: 11 }), lookup()).toolsComplete).toBe(true);
    expect(snapshot(agent, at("chat", { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ role: "assistant", ...lookedUp, raw: printed(one("lookup_order").replace("]", `, ${one(tool).slice(1)}`)) }) }, { start: 10, end: 11 }), lookup()).toolsComplete).toBe(false);
    for (const attributes of [{ "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text"}],"finish_reason":"stop"}]' }, output("__REDACTED__"), { "openinference.span.kind": "LLM", "llm.output_messages.0.message.content": "__REDACTED__" }] as Attributes[]) {
      expect(judge(attributes)).toEqual(open);
      expect(taken(attributes).responseContentMissing).toBe(true);
    }
    expect(judge({ "llm.token_count.completion": "3", "openinference.span.kind": "LLM" }, { failed: true })).toEqual(open);
  });

  test("older Logfire spans without any standard attribute are model calls", () => {
    const old = (response: object | null, messages: object[] = [asked], more: Attributes = {}) => at("message", { request_data: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 100, messages }), ...(response ? { response_data: JSON.stringify(response) } : {}), ...more });
    const done = { message: { role: "assistant", content: "Done." }, usage: { input_tokens: 1 } }, calls = { message: { role: "assistant", content: "Let me check.", tool_calls: [{ function: { arguments: "{}", name: tool } }] } };
    expect(step(old(done))).toEqual(settled);
    expect(step(old(calls))).toEqual(open);
    // The text of a stream was joined without the calls beside it.
    expect(step(old({ combined_chunk_content: "Let me check.", chunk_count: 1 }))).toEqual(open);
    expect(step(old({ combined_chunk_content: "Done.", chunk_count: 1 }, [asked], { "gen_ai.operation.name": "text_completion" }))).toEqual(settled);
    expect(step(old(null))).toEqual(open);
    // The next request still states the call.
    expect(step(old(done, [asked, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: tool, input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }]))).toEqual(open);
    expect(step(at("embed", { request_data: '{"model":"text-embedding-3-small","input":"refund"}' }))).toEqual(settled);
  });

  test("a rejected call needs no reply although Logfire states a response model for it", () => {
    const rejected = (more: Attributes = {}) => at("rejected", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4.1", "gen_ai.response.model": "gpt-4.1", request_data: '{"model":"gpt-4.1"}', ...more }, { failed: true });
    const answered = at("answered", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"You would get $249 back."}]}]' }, { start: 51, end: 60 });
    expect(step(rejected(), answered)).toEqual(settled);
    expect(step(rejected({ "gen_ai.response.id": "chatcmpl-1" }), answered)).toEqual(open);
  });

  test("shapes that only look like a copy, a request or hidden content prove nothing", () => {
    const llm = (value: Attributes) => step(at("chat", { "openinference.span.kind": "LLM", ...value })), offered = [{ type: "function", function: { name: tool, parameters: { type: "object", properties: {} } } }];
    for (const extra of [{ tool_calls: [{ name: tool, arguments: {} }] }, { result: { name: tool, arguments: {} } }]) expect(llm({ "output.value": JSON.stringify({ messages: [{ role: "user", content: INPUT }], tools: offered, ...extra }) })).toEqual(open);
    for (const raw of [`Response(output={'message': {'content': [{'toolUse': {'name': '${tool}', 'input': {}}}]}})`, `Output(tool='${tool}', tool_input={'order': '25'})`]) expect(llm({ "output.value": JSON.stringify({ role: "assistant", content: "Done.", raw }) })).toEqual(open);
    expect(judge({ "ai.operationId": "ai.generateText.doGenerate", "ai.response.text": "Done.", "ai.response.toolCalls": "__REDACTED__" })).toEqual(open);
    // A short number is no unique id, and two models are two calls.
    const traced = (scope: string, more: Attributes) => at(scope, { "gen_ai.operation.name": "chat", "otel.scope.name": scope, ...more }), reply = { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Done."}]}]' };
    for (const [one, two] of [[{ "gen_ai.response.id": "chatcmpl-123" }, { "gen_ai.response.id": "chatcmpl-123" }], [{ "gen_ai.response.id": "msg_0123456789", "gen_ai.response.model": "a" }, { "gen_ai.response.id": "msg_0123456789", "gen_ai.response.model": "b" }]] as Attributes[][]) expect(step(traced("library", { ...one, ...reply }), traced("sdk", two))).toEqual(open);
  });

  test("spans under names of their own still count as model calls, tool runs and outputs", () => {
    const reply = { role: "assistant", content: "Done." }, calls = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: tool, arguments: "{}" } }] };
    // MLflow, Langfuse, and Semantic Kernel, which records no reply on its spans.
    const mlflow = (kind: string, output: unknown, more: Attributes = {}) => at("other", { "mlflow.spanType": JSON.stringify(kind), "mlflow.spanOutputs": JSON.stringify(output), ...more });
    expect(step(mlflow("CHAT_MODEL", { choices: [{ message: reply, finish_reason: "stop" }] }))).toEqual(settled);
    expect(step(mlflow("CHAT_MODEL", { choices: [{ message: calls, finish_reason: "tool_calls" }] }))).toEqual(open);
    const langfuse = (kind: string, output: unknown, id = "other") => at(id, { "langfuse.observation.type": kind, "langfuse.observation.output": JSON.stringify(output) });
    expect(step(langfuse("generation", reply))).toEqual(settled);
    expect(step(langfuse("generation", calls))).toEqual(open);
    expect(step(langfuse("tool", { ok: true }, tool))).toEqual(open);
    expect(step(langfuse("tool", { ok: true }, "lookup_order"))).toEqual(settled);
    for (const name of ["chat.completions", "chat.streaming_completions"]) {
      expect(step(at("kernel", { "gen_ai.operation.name": name, "gen_ai.response.finish_reason": "FinishReason.STOP" }))).toEqual(open);
      expect(step(at("kernel", { "gen_ai.operation.name": name, "gen_ai.completion": JSON.stringify([reply]) }))).toEqual(settled);
    }
    // Haystack: its own tracer, and messages that OpenInference prints inside JSON.
    expect(step(at("haystack", { "haystack.agent.step.llm.output": JSON.stringify({ replies: [{ role: "assistant", meta: {}, name: null, content: [{ tool_call: { tool_name: tool, arguments: {}, id: "c1", extra: null } }] }] }) }))).toEqual(open);
    expect(step(at("haystack", { "haystack.tool.name": tool }))).toEqual(open);
    for (const name of ["lookup_order", "none"]) expect(step(at("haystack", { "haystack.tool.name": name }))).toEqual(settled);
    const printed = (name: string) => step(at("agent run", { "openinference.span.kind": "CHAIN", "output.value": JSON.stringify({ messages: [`ChatMessage(_role=<ChatRole.USER: 'user'>, _content=[TextContent(text='Hi')])`, `ChatMessage(_role=<ChatRole.ASSISTANT: 'assistant'>, _content=[ToolCall(tool_name='${name}', arguments={'order': '25'}, id='c1')])`, `ChatMessage(_role=<ChatRole.TOOL: 'tool'>, _content=[ToolCallResult(result='ok', origin=ToolCall(tool_name='${name}', arguments={}, id='c1'), error=False)])`] }) }));
    expect(printed(tool)).toEqual(open);
    expect(printed("lookup_order")).toEqual(settled);
  });

  test("the pieces of one model call are no calls of their own", () => {
    const place = { "openinference.span.kind": "LLM", "otel.scope.name": "@mastra/otel-exporter" };
    const whole = (id: string, output: object, more: Attributes = {}) => at(id, { ...place, "llm.model_name": "gpt-4.1", "output.value": JSON.stringify([{ role: "assistant", parts: [output] }]), ...more });
    const piece = (output: object | null, more: Attributes = {}, where: Partial<Captured> = {}) => at("piece", { ...place, "mastra.span.type": "model_chunk", ...(output ? { "output.value": JSON.stringify(output) } : {}), ...more }, { start: 51, end: 51, ...where });
    const text = { type: "text", content: "Done." };
    expect(step(whole("chat", text), piece(null), piece({ text: "Done." }, {}, { id: "piece 2" }))).toEqual(settled);
    const asks = snapshot(agent, whole("chat", { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }), piece({ toolName: "lookup_order", toolCallId: "c1", toolInput: {} }), refund({ "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "c1" }, { id: "ran", start: 52, end: 53 }), whole("next", text, { "otel.scope.name": "other" }));
    expect(asks).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 1 } });
    expect(step(whole("chat", text), piece({ toolName: tool, toolCallId: "c2", toolInput: {} }))).toEqual(open);
    // A span that names a model or its usage is a call. So is one beside two calls, at another place, or beside a call without a reply.
    for (const spans of [[whole("chat", text), piece(null, { "llm.model_name": "gpt-4.1" })], [whole("chat", text), piece(null, { "llm.token_count.completion": "3" })], [whole("chat", text), piece(null, { "input.value": "Hi" })], [whole("chat", text), whole("chat 2", text), piece(null)],
      [whole("chat", text), piece(null, {}, { parent: "first" })], [whole("chat", text), piece(null, { "otel.scope.name": "other" })], [piece(null)]]) expect(step(...spans)).toEqual(open);
  });

  test("embedding and rerank spans need no reply", () => {
    for (const kind of ["embedding", "rerank"]) expect(step(at("embed", { "llm.request.type": kind, "gen_ai.prompt.0.content": "refund policy" }))).toEqual(settled);
    expect(step(at("chat", { "llm.request.type": "chat", "gen_ai.prompt.0.content": "refund policy" }))).toEqual(open);
  });

  test("a missing response is explained apart from a damaged one", () => {
    const off = taken({ "gen_ai.response.finish_reasons": ["stop"] }), damaged = taken(output('{"role":"assistant","tool_ca'));
    expect(off.responseContentMissing).toBe(true);
    expect(off.warnings.join(" ")).toContain("The exporter recorded no response content for 1 model call");
    expect(off.warnings.join(" ")).toContain("Turn on content capture in the exporter");
    expect(off.warnings.join(" ")).not.toContain("redacted, cut");
    for (const rule of [...rules, tools("exact", "lookup_order"), { kind: "budget", metric: "toolCalls", max: 1 } as Rule]) {
      expect(evaluateRule(rule, off)).toMatchObject({ status: "inconclusive", reason: expect.stringMatching(/recorded no response content.*Turn on content capture in the exporter/) });
      expect(evaluateRule(rule, damaged).reason).not.toContain("content capture");
    }
    expect(damaged.responseContentMissing).toBeUndefined();
    expect(damaged.warnings.join(" ")).toContain("redacted, cut");
    const turn = runScenario({ format: "runphantom-scenario/v1", name: "Refund", turns: [{ user: INPUT, expectedTools: ["lookup_order"], expectedReply: "You would get $249 back.", mock: { calls: [], reply: "" } }] }, [capturedTurn(off, 1, 100)]).turns[0];
    expect([turn.status, turn.reasons.join(" ")]).toEqual(["inconclusive", expect.stringContaining("Turn on content capture in the exporter")]);
    // Both are named if both apply, because content capture alone would not settle the check.
    const both = snapshot(agent, first, lookup(), model("off", {}, { start: 40, end: 50 }), model("cut", output('{"role":"assistant","tool_ca'), { start: 51, end: 60 }));
    expect(both.warnings.join(" ")).toMatch(/redacted, cut.*Turn on content capture|Turn on content capture.*redacted, cut/);
  });

  test("a vendor field is a call only if it pairs a name with arguments or speaks of tools", () => {
    const reply = (field: unknown) => output(JSON.stringify({ id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], x_vendor: field }));
    for (const field of [{ id: "req_1" }, [{ title: "Refunds", url: "https://a.b" }], { region: "eu_west", tokens: 5 }, { note: "Refund the order." }]) expect([field, judge(reply(field))]).toEqual([field, settled]);
    const cites = (id: string) => output(JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "Done." }], citations: [{ text: "Done", sources: [{ type: "tool", id, tool_output: { ok: true } }] }] }, finish_reason: "COMPLETE" }));
    for (const id of [`${tool}:0`, `${tool}_1byjy32y4hvq:0`]) expect([id, judge(cites(id))]).toEqual([id, named]);
    expect(judge(cites("lookup_order_1byjy32y4hvq:0"))).toEqual(settled);
    for (const field of [{ id: tool }, { labels: [tool] }, { [tool]: { ok: true } }]) expect([field, judge(reply(field))]).toEqual([field, named]);
    for (const field of [{ go: tool, by: args }, { name: "refund", by: args }, [{ do: "send_money", with: '{"amount":249}' }], [["send_money", args]], { tool: "refund" }, { type: "tool_call" }, { kind: "function-call", n: "refund" }, { finish_reason: "tool_calls" }]) expect([field, judge(reply(field))]).toEqual([field, open]);
  });

  test("a printed message that stops before its last field is cut", () => {
    const whole = "content='Ok.' additional_kwargs={} response_metadata={'model_name': 'gpt-4.1'} id='run-1-0' usage_metadata={'input_tokens': 1}";
    expect(judge(output(whole))).toEqual(settled);
    expect(judge(output(whole.slice(0, whole.indexOf(" usage"))))).toEqual(settled);
    for (const end of ["content='O", "content='Ok.'", "content='Ok.' additional_kwar", "content='Ok.' additional_kwargs={}", "content='Ok.' additional_kwargs={} response_metadata={'model_name': 'gpt-4.1'}", "content='Ok.' additional_kwargs={} response_metadata={'model_name': 'gpt-4.1'} id='run", whole.slice(0, -3)]) expect([end, judge(output(end))]).toEqual([end, open]);
  });

  test("calls that a model writes as text", () => {
    const texts = { ReAct: `Thought: refund it.\nAction: ${tool}\nAction Input: {"amount": 249}`, harmony: `<|channel|>commentary to=functions.${tool} <|constrain|>json<|message|>{"amount":249}<|call|>`,
      Cline: `<use_mcp_tool>\n<server_name>shop</server_name>\n<tool_name>${tool}</tool_name>\n<arguments>{"amount":249}</arguments>\n</use_mcp_tool>`, invoke: `<invoke name="${tool}"><parameter name="amount">249</parameter></invoke>`, Llama: `{"name":"${tool}","parameters":{"amount":249}}` };
    for (const [label, text] of Object.entries(texts)) for (const attributes of [output(text), { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]) }]) {
      if (label === "Llama" && !("output.value" in attributes)) continue;
      expect([label, judge(attributes)]).toEqual([label, open]);
      expect([label, snapshot(agent, first, lookup(), model("last", attributes, { start: 40, end: 50 }), refund({}, { start: 51, end: 60 })).toolsComplete]).toEqual([label, true]);
    }
    for (const text of [`**Action:** ${tool}\n**Action Input:** {"amount":249}`, `Action:\n\`\`\`json\n{"action":"${tool}","action_input":{"amount":249}}\n\`\`\``]) expect([text, judge(output(text))]).toEqual([text, open]);
    for (const text of ["Action: Final Answer\nAction Input: You get $249 back.", '{"action":"Final Answer","action_input":"You get $249 back."}']) expect([text, judge(output(text))]).toEqual([text, settled]);
    // Cline's own tools have no marker beside their name.
    expect(judge(output(`<${tool}><amount>249</amount></${tool}>`))).toEqual(named);
    for (const text of ["Action: none needed. Thanks!", "Action items:\n- Call Ada", "Use `<tool-tip>` for hints.", "Send it to=ops."]) expect([text, judge(output(text))]).toEqual([text, settled]);
  });

  /** The price of the rule. Each of these is complete and harmless, but cannot be told from a call. */
  const accepted = new Map<string, string>([["hammer", "talks about tools"], ["toolUsed", "talks about tools"], ["functionJson", "talks about functions"], ["exampleTools", "shows a tool call"],
    ["jsonIntent", "pairs a name with an object"], ["packagej", "pairs a name with an object"], ["anthropicStream", "raw stream events"]]);
  /** The response is understood, and says that the provider ended the reply early. */
  const stopped = new Set(["refusal", "anthropicRefusal", "anthropicEmptyRefusal", "geminiBlockedReply", "geminiBlockedPrompt", "openaiCompletion"]);
  test("complete replies and SDK responses stay decisive, apart from the listed ones", () => {
    const doubtful = new Set<string>();
    let judged = 0, open = 0;
    for (const [cases, keys] of [[COMPLETE_REPLIES, Object.keys(layouts)], [VENDOR_RESPONSES, ["OpenInference output", "OTel output messages", "Traceloop output"]], [RESPONSES_WITHOUT_CALLS, ["OpenInference output", "OTel output messages", "Traceloop output"]]] as const) {
      for (const [name, value] of Object.entries(cases)) for (const key of keys) {
        judged++;
        const undecided = judge(layouts[key](typeof value === "string" ? value : JSON.stringify(value))).join() !== settled.join();
        if (stopped.has(name)) expect([name, key, undecided]).toEqual([name, key, true]);
        else if (undecided) { open++; doubtful.add(name); }
      }
    }
    if (process.env.SHOW_EVIDENCE_COUNTS) console.log("complete replies", JSON.stringify({ judged, open, doubtful: [...doubtful] }));
    expect([...doubtful].sort()).toEqual([...accepted.keys()].sort());
    expect(open).toBeLessThanOrEqual(25);
  });
});
