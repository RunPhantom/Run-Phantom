import { describe, expect, test } from "bun:test";
import { requestedToolCalls, parseSpanAttributes } from "../app/src/utils/span-evidence";
import { parseOtlpRequest } from "../src/parse";
import { normalizeStoredSpan } from "../src/spans/normalize";

type Value = string | number | boolean | Value[] | { [key: string]: Value };
const wire = (value: Value): unknown => typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value }
  : typeof value === "number" ? { intValue: String(value) } : Array.isArray(value) ? { arrayValue: { values: value.map(wire) } }
    : { kvlistValue: { values: attributes(value) } };
const attributes = (values: { [key: string]: Value }) => Object.entries(values).map(([key, value]) => ({ key, value: wire(value) }));
type Event = [name: string, attributes: { [key: string]: Value }];
const read = (values: { [key: string]: Value }, events: Event[] = [], name = "step") => parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{
  traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", name, startTimeUnixNano: "1000000000", endTimeUnixNano: "2000000000",
  attributes: attributes(values), events: events.map(([event, given]) => ({ name: event, attributes: attributes(given) })) }] }] }] })[0];
type Parsed = ReturnType<typeof read>;
const llm = (span: Parsed) => { if (span.normalized.kind !== "llm") throw new Error(`kind ${span.normalized.kind}`); return span.normalized; };
const said = (span: Parsed) => ({ system: llm(span).systemPrompt, messages: llm(span).messages.map(({ role, content }) => [role, content]), output: span.outputPayload });
const requested = (span: Parsed) => requestedToolCalls(parseSpanAttributes(JSON.stringify(span.attributes)), JSON.stringify(span.otlpEvidence));
/** What the run page reads later, when the events are no longer at hand. */
const stored = (span: Parsed) => normalizeStoredSpan({ name: span.name, span_type: span.spanType, input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null, attributes: JSON.stringify(span.attributes) }).normalized;

const CHAT = { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-5-nano" };
const QUESTION = "Where is my order?", ANSWER = "On its way";

describe("a conversation recorded in span events", () => {
  test("one event for each message", () => {
    const span = read(CHAT, [["gen_ai.system.message", { content: "Be brief" }], ["gen_ai.user.message", { content: QUESTION }], ["gen_ai.choice", { index: 0, finish_reason: "stop", message: JSON.stringify({ role: "assistant", content: ANSWER }) }]]);
    expect(said(span)).toEqual({ system: "Be brief", messages: [["user", QUESTION]], output: ANSWER });
    const later = stored(span);
    expect(later).toMatchObject({ kind: "llm", systemPrompt: "Be brief", userMessage: QUESTION, messages: [{ role: "user", content: QUESTION }] });
  });
  test("a message as a structured value", () => {
    expect(said(read(CHAT, [["gen_ai.user.message", { content: QUESTION }], ["gen_ai.choice", { message: { content: ANSWER } }]])).output).toBe(ANSWER);
  });
  test("whole prompt and completion", () => {
    expect(said(read(CHAT, [["gen_ai.content.prompt", { "gen_ai.prompt": QUESTION }], ["gen_ai.content.completion", { "gen_ai.completion": ANSWER }]]))).toEqual({ system: "", messages: [["user", QUESTION]], output: ANSWER });
    expect(said(read(CHAT, [["gen_ai.content.prompt", { "gen_ai.prompt": JSON.stringify([{ role: "system", content: "Be brief" }, { role: "user", content: QUESTION }]) }]]))).toMatchObject({ system: "Be brief", messages: [["user", QUESTION]] });
  });
  test("all details in one event, with structured message lists", () => {
    const span = read(CHAT, [["gen_ai.client.inference.operation.details", { "gen_ai.system_instructions": [{ type: "text", content: "Be brief" }], "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: QUESTION }] }], "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: ANSWER }], finish_reason: "stop" }] }]]);
    expect(said(span)).toEqual({ system: "Be brief", messages: [["user", QUESTION]], output: ANSWER });
  });
  test("a reply that only asks for a tool has no text, and names the tool", () => {
    const span = read(CHAT, [["gen_ai.user.message", { content: JSON.stringify([{ text: QUESTION }]) }], ["gen_ai.choice", { finish_reason: "tool_use", message: JSON.stringify([{ toolUse: { toolUseId: "t1", name: "lookup", input: { id: 7 } } }]) }]]);
    expect(said(span)).toEqual({ system: "", messages: [["user", QUESTION]], output: undefined });
    expect(requested(span)).toEqual([{ id: "t1", name: "lookup", arguments: { id: 7 } }]);
  });
  test("tool calls listed beside the message", () => {
    const span = read(CHAT, [["gen_ai.choice", { message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"id\":7}" } }] } }]]);
    expect(requested(span)).toEqual([{ id: "c1", name: "lookup", arguments: { id: 7 } }]);
    expect(span.outputPayload).toBeUndefined();
  });
  test("the arguments and result of a tool step", () => {
    const span = read({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup" }, [["gen_ai.tool.message", { role: "tool", content: "{\"id\":7}", id: "t1" }], ["gen_ai.choice", { message: JSON.stringify([{ text: "found" }]), id: "t1" }]]);
    expect(span.normalized).toMatchObject({ kind: "tool", name: "lookup", args: { id: 7 }, result: "found", resultIsError: false });
    expect(stored(span)).toMatchObject({ kind: "tool", args: { id: 7 }, result: "found" });
  });
  test("what an agent was asked and answered", () => {
    const span = read({ "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support" }, [["gen_ai.user.message", { content: QUESTION }], ["gen_ai.choice", { message: ANSWER }]]);
    expect([span.spanType, JSON.parse(span.inputPayload!), span.outputPayload]).toEqual(["AGENT_ROOT", [{ role: "user", parts: [{ type: "text", content: QUESTION }] }], ANSWER]);
  });
  test("text that is JSON stays what was said", () => {
    const span = read(CHAT, [["gen_ai.user.message", { content: "42" }], ["gen_ai.choice", { message: "{\"total\":3}" }]]);
    expect(said(span)).toEqual({ system: "", messages: [["user", "42"]], output: "{\"total\":3}" });
  });
  test("attributes win over events, and other events say nothing", () => {
    expect(said(read({ ...CHAT, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: ANSWER }] }]) }, [["gen_ai.choice", { message: "older copy" }]])).output).toBe(ANSWER);
    const span = read(CHAT, [["log", { message: "started", content: "x" }]]);
    expect([span.inputPayload, span.outputPayload]).toEqual([undefined, undefined]);
  });
  test("broken events are left out without losing the step", () => {
    const span = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", name: "chat", startTimeUnixNano: "1", endTimeUnixNano: "2", attributes: attributes(CHAT),
      events: [null, { name: 7 }, { name: "gen_ai.choice", attributes: "x" }, { name: "gen_ai.choice", attributes: [null, { key: "message" }] }, { name: "gen_ai.choice", attributes: attributes({ message: "null" }) }] }] }] }] })[0];
    expect(span.spanType).toBe("LLM_GENERATION");
    expect(span.outputPayload).toBeUndefined();
  });
});

describe("Google ADK", () => {
  const request = { model: "gemini-2.5-flash", config: { system_instruction: "Be brief" }, contents: [{ role: "user", parts: [{ text: QUESTION }] }, { role: "model", parts: [{ function_call: { name: "lookup", args: { id: 7 } } }] }, { role: "user", parts: [{ function_response: { name: "lookup", response: { found: true } } }] }] };
  const call = (response: Value, usage = true) => read({ "gen_ai.system": "gcp.vertex.agent", "gen_ai.request.model": "gemini-2.5-flash", ...(usage ? { "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 2 } : {}),
    "gcp.vertex.agent.llm_request": JSON.stringify(request), "gcp.vertex.agent.llm_response": JSON.stringify(response) }, [], "call_llm");
  test("a model call has its prompt, reply and usage", () => {
    const span = call({ content: { role: "model", parts: [{ text: "Let me think", thought: true }, { text: ANSWER }] } });
    expect(span.spanType).toBe("LLM_GENERATION");
    expect(said(span)).toMatchObject({ system: "Be brief", output: ANSWER });
    expect(llm(span).messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);
    expect([span.inputTokens, span.outputTokens]).toEqual([10, 2]);
    expect(stored(span)).toMatchObject({ kind: "llm", systemPrompt: "Be brief", userMessage: llm(span).userMessage });
  });
  test("a reply that asks for a tool names it", () => expect(requested(call({ content: { role: "model", parts: [{ functionCall: { id: "a", name: "lookup", args: { id: 7 } } }] } }))).toEqual([{ id: "a", name: "lookup", arguments: { id: 7 } }]));
  test("without usage it is not counted, because the call inside it is", () => expect(call({}, false).spanType).toBe("INTERNAL"));
  test("a tool step", () => {
    expect(read({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup", "gcp.vertex.agent.tool_call_args": "{\"id\":7}", "gcp.vertex.agent.tool_response": "{\"found\":true}" }).normalized).toMatchObject({ kind: "tool", args: { id: 7 }, result: { found: true } });
  });
});

describe("steps with names of their own", () => {
  test("a Pydantic AI tool and agent", () => {
    const tool = read({ "gen_ai.tool.name": "lookup", "gen_ai.tool.call.id": "c", tool_arguments: "{\"id\":7}", tool_response: "found" }, [], "running tool");
    expect([tool.spanType, tool.name]).toEqual(["TOOL_CALL", "lookup"]);
    expect(tool.normalized).toMatchObject({ kind: "tool", args: { id: 7 }, result: "found" });
    const agent = read({ "gen_ai.agent.name": "bot", final_result: ANSWER, "pydantic_ai.all_messages": "[]" }, [], "agent run");
    expect([agent.spanType, agent.outputPayload]).toEqual(["AGENT_ROOT", ANSWER]);
    expect(said(read({ ...CHAT, events: JSON.stringify([{ "event.name": "gen_ai.user.message", content: QUESTION }, { "event.name": "gen_ai.choice", message: { role: "assistant", content: ANSWER } }]) }))).toMatchObject({ messages: [["user", QUESTION]], output: ANSWER });
  });
  test("Gemini CLI", () => {
    const base = { "gen_ai.agent.name": "gemini-cli" };
    const model = read({ ...base, "gen_ai.operation.name": "llm_call", "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ text: "one" }] }, { role: "model", parts: [{ text: "two" }] }]), "gen_ai.output.messages": JSON.stringify([{ role: "model", parts: [{ text: ANSWER }] }]) });
    expect(said(model)).toEqual({ system: "", messages: [["user", "one"], ["assistant", "two"]], output: ANSWER });
    expect(read({ ...base, "gen_ai.operation.name": "agent_call" }).spanType).toBe("AGENT_ROOT");
    expect(read({ "gen_ai.operation.name": "llm_call" }).spanType).toBe("INTERNAL");
  });
  test("a Traceloop agent and workflow", () => {
    expect(["agent", "workflow", "task"].map(kind => read({ "traceloop.span.kind": kind }).spanType)).toEqual(["AGENT_ROOT", "TRACE", "INTERNAL"]);
  });
  test("numbered tool calls of a reply without text", () => {
    expect(requested(read({ "llm.request.type": "chat", "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.tool_calls.1.name": "refund", "gen_ai.completion.0.tool_calls.0.id": "c", "gen_ai.completion.0.tool_calls.0.name": "lookup", "gen_ai.completion.0.tool_calls.0.arguments": "{\"id\":7}" })))
      .toEqual([{ id: "c", name: "lookup", arguments: { id: 7 } }, { id: null, name: "refund", arguments: null }]);
  });
});

test("what a model thought is not part of its answer", () => {
  expect(read({ ...CHAT, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "reasoning", content: "The user is upset" }, { type: "text", content: ANSWER }] }]) }).outputPayload).toBe(ANSWER);
});
