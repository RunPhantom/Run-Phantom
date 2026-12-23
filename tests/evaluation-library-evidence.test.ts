import { describe, expect, test } from "bun:test";
import type { Rule, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import { parseOtlpRequest } from "../src/parse";

type Values = Record<string, unknown>;
interface Step { id: number; parent?: number; at: number; end: number; values?: Values; events?: [string, Values, object?][]; more?: object }
const RUN = { id: "a".repeat(32), name: "Support", last_updated_at: 10 };
const REFUND = "issue_refund", CHAT = { "gen_ai.operation.name": "chat", "gen_ai.request.model": "m" };
const call = [{ id: "c1", type: "function", function: { name: REFUND, arguments: "{}" } }];
const tools = (operation: "required" | "forbidden"): Rule => ({ kind: "tools", operation, names: [REFUND] });
const text = (operation: "contains" | "notContains", value: string): Rule => ({ kind: "output", operation, value });

const id = (value: number) => value.toString(16).padStart(16, "0"), nanos = (ms: number) => String(BigInt(1_798_000_000_000 + ms) * 1_000_000n);
const attributes = (values: Values) => Object.entries(values).map(([key, value]) => ({ key, value: { stringValue: typeof value === "string" ? value : JSON.stringify(value) } }));
function snapshot(...steps: Step[]) {
  const spans = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: steps.map(({ id: own, parent, at, end, values = {}, events = [], more }) => ({ traceId: RUN.id, spanId: id(own), parentSpanId: parent === undefined ? undefined : id(parent), name: "step",
    startTimeUnixNano: nanos(at), endTimeUnixNano: nanos(end), status: { code: 1 }, attributes: attributes(values), events: events.map(([name, given, lost]) => ({ name, attributes: attributes(given), ...lost })), ...more })) }] }] });
  return snapshotRun(RUN, spans.map((span): SnapshotSpan => ({ id: span.spanId, run_id: RUN.id, parent_span_id: span.parentSpanId ?? null, name: span.name, span_type: span.spanType, status: span.status, input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null,
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, duration_ms: span.durationMs, model: span.model, provider: span.provider, attributes: JSON.stringify(span.attributes), otlp_evidence: JSON.stringify(span.otlpEvidence) })));
}
const agent = (more: Partial<Step> = {}): Step => ({ id: 1, at: 0, end: 100, ...more, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support", ...more.values } });
const model = (more: Partial<Step> = {}): Step => ({ id: 2, parent: 1, at: 1, end: 9, values: CHAT, events: [["gen_ai.user.message", { content: "Where?" }], ["gen_ai.choice", { message: "fine" }]], ...more });
const judge = (rule: Rule, ...steps: Step[]) => evaluateRule(rule, snapshot(...steps)).status;

describe("a model call that names the tool it asks for is no run of that tool", () => {
  const named = { "gen_ai.tool.name": REFUND, "gen_ai.tool.call.id": "c1" };
  test.each<[string, Values]>([
    ["another name for a chat operation", { "gen_ai.operation.name": "chat.completions" }], ["an unknown operation", { "gen_ai.operation.name": "responses" }],
    ["a requested model", { "gen_ai.request.model": "m" }], ["token usage", { "gen_ai.usage.output_tokens": "5" }], ["a kind of its own", { "langfuse.observation.type": "generation" }],
  ])("with %s", (_, values) => {
    const steps = [agent(), model(), { id: 3, parent: 1, at: 10, end: 19, values: { ...named, ...values } }];
    expect(snapshot(...steps).tools).toEqual([]);
    expect(judge(tools("required"), ...steps)).not.toBe("pass");
  });
  test("a step with only the name and the ID of a call still is one", () => {
    expect(judge(tools("required"), agent(), model(), { id: 3, parent: 1, at: 10, end: 19, values: named })).toBe("pass");
  });
});

describe("a reply in events of which some are missing proves nothing about its text", () => {
  const lost = { droppedEventsCount: 1 };
  test.each<[string, Step[]]>([
    ["the model call lost an event", [agent(), model({ more: lost })]],
    ["the agent lost an event", [agent({ events: [["gen_ai.choice", { message: "fine" }]], more: lost }), model()]],
    ["the reply lost an attribute", [agent(), model({ events: [["gen_ai.choice", { message: "fine" }, { droppedAttributesCount: 1 }]] })]],
  ])("when %s", (_, steps) => {
    expect(snapshot(...steps).output).toMatchObject({ value: "fine", complete: false });
    for (const rule of [text("notContains", "refunded"), text("contains", "fine")]) expect(judge(rule, ...steps)).toBe("inconclusive");
  });
  test("a reply in the attributes, or with all its events, can be checked", () => {
    const written = model({ values: { ...CHAT, "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: "fine" }] }] }, more: lost });
    for (const steps of [[agent(), written], [agent(), model()]]) expect(judge(text("contains", "fine"), ...steps)).toBe("pass");
  });
  test("a message that was cut is not taken for the words of the agent", () => {
    const steps = [agent(), model({ events: [["gen_ai.choice", { message: '{"role":"assistant","content":"I ref' }]] })];
    expect(snapshot(...steps).output.value).toBeNull();
    expect(judge(text("notContains", "refunded"), ...steps)).toBe("inconclusive");
  });
});

test.each<[string, Step["events"]]>([
  ["a whole completion", [["gen_ai.content.completion", { "gen_ai.completion": [{ role: "assistant", content: "hi", tool_calls: call }] }]]],
  ["a Gemini completion", [["gen_ai.content.completion", { "gen_ai.completion": [{ role: "model", parts: [{ functionCall: { name: REFUND, args: {} } }] }] }]]],
  ["the input of its details", [["gen_ai.client.inference.operation.details", { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Refund me" }] }, { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: REFUND, arguments: {} }] }] }]]],
])("a tool that an agent step asks for in %s was not shown to be unused", (_, events) => {
  expect(judge(tools("forbidden"), agent({ events }), model())).toBe("inconclusive");
});

test("the reply of an agent that recorded its whole turn is what it said after the last tool", () => {
  const turn = [{ role: "assistant", parts: [{ type: "text", content: "I refunded nothing yet, checking" }, { type: "tool_call", id: "c1", name: "look", arguments: {} }] }, { role: "tool", parts: [{ type: "tool_call_response", id: "c1", response: "refunded" }] }, { role: "assistant", parts: [{ type: "text", content: "fine" }] }];
  const steps = [agent({ values: { "gen_ai.output.messages": turn } }), model()];
  expect(snapshot(...steps).output).toMatchObject({ value: "fine", source: "agentRoot" });
  expect(judge(text("contains", "refunded"), ...steps)).toBe("fail");
});

test("a step that failed by its error type keeps the reason of its event", () => {
  const [span] = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: RUN.id, spanId: id(1), name: "step", startTimeUnixNano: nanos(0), endTimeUnixNano: nanos(1), attributes: attributes({ "error.type": "Timeout" }), events: [{ name: "log", attributes: attributes({ message: "No answer in 5 s" }) }] }] }] }] });
  expect(span).toMatchObject({ status: "ERROR", attributes: { "otel.status.message": "No answer in 5 s" } });
});
