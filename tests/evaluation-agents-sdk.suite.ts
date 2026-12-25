import { describe, expect, test } from "bun:test";
import type { Rule, SnapshotRun, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import { parseOtlpRequest } from "../src/parse";

const RUN: SnapshotRun = { id: "a".repeat(32), name: "Agent workflow", last_updated_at: 10 };
const QUESTION = "Where is order A1002?", REPLY = "Order A1002 is in transit.", CALL = "call_4pHVD1kR1S0UndCWH2Hq96LX";
const never = (name: string): Rule => ({ kind: "tools", operation: "forbidden", names: [name] });
const says = (value: string): Rule => ({ kind: "output", operation: "contains", value });
type Values = Record<string, unknown>;
interface Step { id: number; parent?: number; name: string; at: number; end: number; values: Values; more?: object }
const spanId = (id: number) => id.toString(16).padStart(16, "0");

/** The counters of hosted tools that every Responses API reply carries, as recorded on 23 December 2026. */
const counters = (searches: number) => ({ image_gen: { input_tokens: 0, input_tokens_details: { image_tokens: 0, text_tokens: 0 }, output_tokens: 0, total_tokens: 0, cached_tokens: null }, web_search: { num_requests: searches } });
const response = (output: unknown[], usage: unknown = counters(0)) => JSON.stringify({ id: "resp_1", object: "response", model: "gpt-4.1-mini", status: "completed", instructions: "You are a support agent.", output, parallel_tool_calls: true, tool_choice: "auto",
  tools: [{ type: "function", name: "lookup_order", parameters: { type: "object", properties: {} } }, { type: "function", name: "issue_refund", parameters: { type: "object", properties: {} } }], tool_usage: usage, usage: { input_tokens: 84, output_tokens: 18, total_tokens: 102 } });
const model = (values: Values): Values => ({ "openinference.span.kind": "LLM", "llm.model_name": "gpt-4.1-mini", "llm.system": "openai", "input.value": JSON.stringify([{ role: "user", content: QUESTION }]), "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": QUESTION, ...values });
const says_ = (text: string): Values => model({ "output.value": response([{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }]), "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": text });
const asks = (usage?: unknown): Values => model({ "output.value": response([{ type: "function_call", name: "lookup_order", call_id: CALL, arguments: "{\"order_id\":\"A1002\"}", status: "completed" }], usage), "llm.output_messages.0.message.role": "assistant",
  "llm.output_messages.0.message.tool_calls.0.tool_call.id": CALL, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "lookup_order", "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": "{\"order_id\":\"A1002\"}" });
const agent = (id: number, parent: number | undefined, name: string, at: number, end: number, values: Values = {}): Step => ({ id, parent, name, at, end, values: { "openinference.span.kind": "AGENT", ...values } });
const chain = (id: number, parent: number, name: string, at: number, end: number): Step => ({ id, parent, name, at, end, values: { "openinference.span.kind": "CHAIN" } });
const tool = (id: number, parent: number, name: string, at: number, end: number): Step => ({ id, parent, name, at, end, values: { "openinference.span.kind": "TOOL", "tool.name": name, "input.value": "{\"order_id\":\"A1002\"}", "output.value": "in transit" } });

/** What OpenInference sends for one run of the OpenAI Agents SDK: a workflow agent without text around the agent. */
const run = (usage?: unknown): Step[] => [agent(1, undefined, "Agent workflow", 0, 100), chain(2, 1, "Agent workflow", 0, 100), agent(3, 2, "support", 1, 99), chain(4, 3, "turn", 2, 50),
  { id: 5, parent: 4, name: "response", at: 3, end: 30, values: asks(usage) }, tool(6, 4, "lookup_order", 31, 40), chain(7, 3, "turn", 51, 98), { id: 8, parent: 7, name: "response", at: 52, end: 97, values: says_(REPLY) }];
function snapshot(steps: Step[], stored = (attributes: Values): Values => attributes) {
  const nanos = (ms: number) => String(BigInt(1_798_000_000_000 + ms) * 1_000_000n);
  const spans = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: steps.map(step => ({ traceId: RUN.id, spanId: spanId(step.id), parentSpanId: step.parent === undefined ? undefined : spanId(step.parent), name: step.name,
    startTimeUnixNano: nanos(step.at), endTimeUnixNano: nanos(step.end), status: { code: 1 }, ...step.more, attributes: Object.entries(step.values).map(([key, value]) => ({ key, value: { stringValue: String(value) } })) })) }] }] });
  return snapshotRun(RUN, spans.map((span): SnapshotSpan => ({ id: span.spanId, run_id: RUN.id, parent_span_id: span.parentSpanId ?? null, name: span.name, span_type: span.spanType, status: span.status, input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null,
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, duration_ms: span.durationMs, model: span.model, provider: span.provider, attributes: JSON.stringify(span.spanId === spanId(2) ? stored(span.attributes) : span.attributes), otlp_evidence: JSON.stringify(span.otlpEvidence) })));
}

describe("a run of the OpenAI Agents SDK, as OpenInference records it", () => {
  test("has the question and the reply of the one agent inside its workflow", () => {
    const seen = snapshot(run());
    expect(seen).toMatchObject({ complete: true, input: QUESTION, output: { value: REPLY, spanId: spanId(8), source: "terminalGeneration", complete: true } });
    expect(evaluateRule(says("in transit"), seen).status).toBe("pass");
    expect(evaluateRule(says("refunded"), seen).status).toBe("fail");
  });

  test("reads why the inner agent stopped, and not only the workflow around it", () => {
    const stopped = (reason: string) => snapshot(run().map(step => step.id === 3 ? { ...step, values: { ...step.values, "gen_ai.response.finish_reasons": reason } } : step));
    expect(stopped("stop")).toMatchObject({ ending: "finished", output: { value: REPLY } });
    expect(stopped("length")).toMatchObject({ ending: "cutOff", output: { value: REPLY } });
  });

  test("proves which tools were not called, although each reply counts the hosted tools", () => {
    const seen = snapshot(run());
    expect(evaluateRule(never("issue_refund"), seen).status).toBe("pass");
    expect(evaluateRule(never("lookup_order"), seen).status).toBe("fail");
    expect(seen.metrics.toolCalls).toBe(1);
  });

  test("leaves a hosted search open that is counted and not listed", () => {
    expect(evaluateRule(never("web_search"), snapshot(run(counters(2)))).status).toBe("inconclusive");
  });

  test("chooses no reply when the workflow passes the question on to a second agent", () => {
    const steps = [...run(), agent(9, 2, "critic", 100, 120), { id: 10, parent: 9, name: "response", at: 101, end: 119, values: says_("Looks good.") }].map(step => step.id < 3 ? { ...step, end: 121 } : step);
    expect(snapshot(steps)).toMatchObject({ input: null, output: { value: null, source: "unavailable" } });
  });

  test("never takes the reply of a nested agent when the outer agent answers itself", () => {
    const steps = [...run(), { id: 9, parent: 1, name: "response", at: 100, end: 110, values: says_("The outer agent answers.") }].map(step => step.id < 3 ? { ...step, end: 111 } : step);
    expect(snapshot(steps).output.value).toBe("The outer agent answers.");
  });

  test("never takes the reply of a marked subagent", () => {
    const steps = run().map(step => step.id === 3 ? { ...step, values: { ...step.values, "runphantom.agent.role": "subagent" } } : step);
    expect(snapshot(steps).output).toMatchObject({ value: null, source: "unavailable" });
  });

  const wider = (...more: Step[]) => [...run(), ...more].map(step => step.id < 3 ? { ...step, end: 200 } : step);
  const with_ = (id: number, values: Values) => run().map(step => step.id === id ? { ...step, values: { ...step.values, ...values } } : step);
  const marked = { "runphantom.agent.role": "subagent" };
  const refused = (id: number, parent: number, values: Values = {}): Step => ({ id, parent, name: "response", at: 110, end: 120, values: { ...says_("Refused."), ...values } });
  test.each<[string, Step[]]>([
    ["the outer agent has a reply that is too large to read", with_(1, { "output.value": "x".repeat(70_000) })],
    ["the outer agent has a question that is too large to read", with_(1, { "input.value": "x".repeat(70_000) })],
    ["the outer agent answers in a call that is marked as another agent's", wider(refused(9, 1, { "runphantom.agent.parent_id": "other" }))],
    ["the outer agent is itself a subagent", with_(1, marked)],
    ["a marked subagent answers later", wider(agent(9, 1, "critic", 100, 130, marked), refused(10, 9))],
    ["an agent inside a tool answers later", wider(tool(9, 1, "delegate", 100, 130), agent(10, 9, "critic", 101, 129), refused(11, 10))],
    ["the outer agent runs a tool itself", wider(tool(9, 1, "issue_refund", 100, 130))],
    ["a step around the inner agent has a reply of its own", with_(2, { "output.value": "Refused." })],
  ])("chooses nothing when %s", (_, steps) => {
    expect(snapshot(steps)).toMatchObject({ input: null, output: { value: null, source: "unavailable" } });
  });

  const reply = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Refused." }] }]);
  const spoken = ["gen_ai.output.messages", "gen_ai.completion.0.content", "llm.output_messages.0.message.content", "ai.response.text", "pydantic_ai.all_messages", "final_result", "mlflow.spanOutputs", "langfuse.observation.output", "gcp.vertex.agent.llm_response", "gen_ai.request.model", "langfuse.observation.type", "my.own.answer"];
  test.each(spoken)("chooses nothing when a step outside the inner agent states %s", key => {
    // A reply that the outer agent states as its own is the reply of the run. The one of the inner agent never is then.
    for (const id of key === "gen_ai.output.messages" ? [2] : [1, 2]) expect(snapshot(with_(id, { [key]: reply })), `step ${id}`).toMatchObject({ input: null, output: { value: null, source: "unavailable" } });
  });
  test.each([["output.value", "Refused."], ["gen_ai.output.messages", reply]])("takes the reply that the outer agent itself states in %s", (key, value) => {
    expect(snapshot(with_(1, { [key]: value }))).toMatchObject({ input: null, output: { value: "Refused.", spanId: spanId(1), source: "agentRoot" } });
    expect(evaluateRule(says("in transit"), snapshot(with_(1, { [key]: value }))).status).toBe("fail");
  });
  test.each<[Values]>([[{ "gen_ai.operation.name": "chat" }], [{ "gen_ai.operation.name": "execute_tool" }], [{ "gen_ai.operation.name": "generate_content" }], [{ "openinference.span.kind": "GENERATION" }], [{ "openinference.span.kind": "llm" }], [{ "openinference.span.kind": "weird" }]])("chooses nothing when a step outside the inner agent calls itself %j", values => {
    // Without the kind of an agent, the outermost step is no agent, and the inner one is the only agent of the run.
    for (const id of "gen_ai.operation.name" in values ? [1, 2] : [2]) expect(snapshot(with_(id, values)).output.value, `step ${id}`).toBeNull();
  });
  test("chooses nothing beside a step that states no kind, or one whose stored attributes hold more than its record", () => {
    expect(snapshot(wider({ id: 9, parent: 1, name: "chat gpt-4o", at: 110, end: 120, values: {} })).output.value).toBeNull();
    expect(snapshot(run(), attributes => ({ ...attributes, "gen_ai.output.messages": reply })).output.value).toBeNull();
  });
  test.each([[{ events: [{ name: "gen_ai.choice", timeUnixNano: "1798000000000000000", attributes: [] }] }], [{ droppedAttributesCount: 2 }], [{ droppedEventsCount: 1 }]])("chooses nothing when a step outside the inner agent has %j", more => {
    for (const id of [1, 2]) expect(snapshot(run().map(step => step.id === id ? { ...step, more } : step)).output.value, `step ${id}`).toBeNull();
  });

  test.each([[{ issue_refund: {} }], [{ issue_refund: null }], [{ issue_refund: { amount: 0 } }], [{ issue_refund: { arguments: {} } }], [{ issue_refund: { num_requests: 0 } }], [[{}]], [{ web_search: {} }], [{ web_search: { query: 0 } }], [{ web_search: { num_requests: "0" } }]])("does not take %j for a counter of hosted tools", usage => {
    expect(evaluateRule(never("issue_refund"), snapshot(run(usage))).status).toBe("inconclusive");
  });
});
