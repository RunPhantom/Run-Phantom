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
  test("a request in the form of the Responses API keeps the ID that its result refers to", () => {
    expect(requested(read(CHAT, [["gen_ai.choice", { message: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{\"id\":7}" }] }]]))).toEqual([{ id: "call_1", name: "lookup", arguments: { id: 7 } }]);
  });
  test("a reply in JSON that only looks like a message is kept", () => {
    expect(read(CHAT, [["gen_ai.choice", { message: "{\"tool_calls\":[1,2]}" }]]).outputPayload).toBe("{\"tool_calls\":[1,2]}");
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
    expect([span.spanType, span.inputPayload, span.outputPayload]).toEqual(["AGENT_ROOT", QUESTION, ANSWER]);
    // Cases of an evaluation are matched on this text.
    const listed = read({ "gen_ai.operation.name": "invoke_agent", "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: "Hi" }] }, { role: "assistant", parts: [{ type: "text", content: "Hello" }] }, { role: "user", parts: [{ type: "text", content: QUESTION }] }]) });
    expect(listed.inputPayload).toBe(QUESTION);
  });
  test("text that is JSON stays what was said", () => {
    const span = read(CHAT, [["gen_ai.user.message", { content: "42" }], ["gen_ai.choice", { message: "{\"total\":3}" }]]);
    expect(said(span)).toEqual({ system: "", messages: [["user", "42"]], output: "{\"total\":3}" });
  });
  test.each([
    ["{\"type\":\"refund\",\"amount\":5}"], ["[{\"name\":\"x\"}]"], ["{\"role\":\"admin\",\"name\":\"x\"}"], ["{\"text\":\"hello\",\"lang\":\"en\"}"], ["{\"content\":\"hello\",\"score\":2}"], ["[\"a\",\"b\"]"], ["[]"], ["true"],
    ["{\"type\":\"document\",\"title\":\"x\"}"], ["[{\"type\":\"file\",\"path\":\"x\"}]"],
  ])("a reply in JSON is kept word for word: %s", reply => {
    const wrapped = JSON.stringify({ role: "assistant", content: reply });
    for (const message of [reply, wrapped]) expect(read(CHAT, [["gen_ai.choice", { message }]]).outputPayload).toBe(reply);
    expect(llm(read(CHAT, [["gen_ai.user.message", { content: reply }]])).userMessage).toBe(reply);
  });
  test.each([["as text", JSON.stringify], ["as values", (value: Value) => value]] as [string, (value: Value) => Value][])("blocks of an unknown kind are no part of the reply, %s", (_, wrap) => {
    const reply = (blocks: Value) => read(CHAT, [["gen_ai.choice", { message: wrap(blocks) }]]);
    expect(reply([{ reasoningContent: { reasoningText: { text: "secret thought" } } }, { text: ANSWER }]).outputPayload).toBe(ANSWER);
    expect(reply([{ type: "server_tool_use", id: "s", name: "web_search", input: {} }, { type: "text", text: ANSWER }]).outputPayload).toBe(ANSWER);
    const asks = reply([{ reasoningContent: { reasoningText: { text: "secret thought" } } }, { toolUse: { toolUseId: "t", name: "lookup", input: {} } }]);
    expect(asks.outputPayload).toBeUndefined();
    expect(requested(asks).map(call => call.name)).toEqual(["lookup"]);
    expect(llm(read(CHAT, [["gen_ai.user.message", { content: wrap([{ text: QUESTION }, { cachePoint: { type: "default" } }]) }]])).userMessage).toBe(QUESTION);
  });
  test("an agent input that is more than text stays unknown, and a tool result is no question", () => {
    const agent = (...messages: Value[]) => read({ "gen_ai.operation.name": "invoke_agent", "gen_ai.input.messages": JSON.stringify(messages) }).inputPayload;
    const asked = { role: "user", parts: [{ type: "text", content: QUESTION }] };
    expect(agent({ role: "user", parts: [{ type: "text", content: QUESTION }, { type: "uri", modality: "image", uri: "https://example.test/a.png" }] })).toBeUndefined();
    expect(agent({ role: "user", parts: [{ type: "text", content: QUESTION }, { type: "blob", modality: "image", content: "AAAA" }] })).toBeUndefined();
    expect(agent(asked, { role: "user", parts: [{ type: "tool_call_response", id: "c", response: "found" }] })).toBe(QUESTION);
    expect(agent({ role: "user", content: QUESTION })).toBe(QUESTION);
  });
  test("instructions beside numbered messages", () => {
    expect(said(read({ "llm.request.type": "chat", "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: "Be brief" }]), "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": QUESTION }))).toMatchObject({ system: "Be brief", messages: [["user", QUESTION]] });
  });
  test("one side in an event and the other in an attribute", () => {
    const base = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup" };
    const both = (span: Parsed) => [span.inputPayload, span.outputPayload];
    expect(both(read({ ...base, "gen_ai.tool.call.arguments": "a", "tool.output": "r" }))).toEqual(["a", "r"]);
    expect(both(read({ ...base, "gen_ai.tool.call.result": "r", "tool.input": "a" }))).toEqual(["a", "r"]);
    expect(both(read({ ...base, "tool.input": "a" }, [["gen_ai.choice", { message: "r" }]]))).toEqual(["a", "r"]);
    expect(both(read({ ...CHAT, "input.value": "q" }, [["gen_ai.choice", { message: "r" }]]))).toEqual(["q", "r"]);
    expect(both(read({ ...CHAT, "runphantom.output": "r" }, [["gen_ai.user.message", { content: "q" }]]))[1]).toBe("r");
  });
  test("instructions in an attribute and the messages in events", () => {
    const span = read({ ...CHAT, "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: "Be brief" }]) }, [["gen_ai.user.message", { content: QUESTION }], ["gen_ai.choice", { message: ANSWER }]]);
    expect(said(span)).toEqual({ system: "Be brief", messages: [["user", QUESTION]], output: ANSWER });
    expect(stored(span)).toMatchObject({ kind: "llm", systemPrompt: "Be brief", userMessage: QUESTION });
  });
  test("messages without parts read the same once stored", () => {
    const span = read(CHAT, [["gen_ai.client.inference.operation.details", { "gen_ai.input.messages": [{ role: "user", content: QUESTION }] }]]);
    expect(said(span).messages).toEqual([["user", QUESTION]]);
    expect(stored(span)).toMatchObject({ kind: "llm", messages: [{ role: "user", content: QUESTION }] });
  });
  test("attributes win over events, and other events say nothing", () => {
    expect(said(read({ ...CHAT, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: ANSWER }] }]) }, [["gen_ai.choice", { message: "older copy" }]])).output).toBe(ANSWER);
    const span = read(CHAT, [["log", { message: "started", content: "x" }]]);
    expect([span.inputPayload, span.outputPayload]).toEqual([undefined, undefined]);
  });
  test("broken events are left out without losing the step", () => {
    const span = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", name: "chat", startTimeUnixNano: "1", endTimeUnixNano: "2", attributes: attributes(CHAT),
      events: [null, { name: 7 }, { name: "gen_ai.choice", attributes: "x" }, { name: "gen_ai.choice", attributes: [null, { key: "message" }] }, { name: "gen_ai.choice", attributes: attributes({ message: "null" }) },
        ...[{ arrayValue: null }, { arrayValue: { values: {} } }, { kvlistValue: null }, { kvlistValue: { values: {} } }].map(value => ({ name: "log", attributes: [{ key: "foo", value }] })),
        { attributes: attributes({ "exception.message": "boom" }) }], status: { code: 2 } }] }] }] })[0];
    expect(span.spanType).toBe("LLM_GENERATION");
    expect(span.outputPayload).toBeUndefined();
    expect(span.attributes["otel.status.message"]).toBe("boom");
  });
});

describe("Google ADK", () => {
  const request = { model: "gemini-2.5-flash", config: { system_instruction: "Be brief" }, contents: [{ role: "user", parts: [{ text: QUESTION }] }, { role: "model", parts: [{ function_call: { name: "lookup", args: { id: 7 } } }] }, { role: "user", parts: [{ function_response: { name: "lookup", response: { found: true } } }] }] };
  const call = (response: Value) => read({ "gen_ai.system": "gcp.vertex.agent", "gen_ai.request.model": "gemini-2.5-flash", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 2,
    "gcp.vertex.agent.llm_request": JSON.stringify(request), "gcp.vertex.agent.llm_response": JSON.stringify(response) }, [], "call_llm");
  test("the step around a model call shows its prompt and reply, and only the call inside is counted", () => {
    const span = call({ content: { role: "model", parts: [{ text: "Let me think", thought: true }, { text: ANSWER }] } });
    expect(span.spanType).toBe("INTERNAL");
    expect(JSON.parse(span.inputPayload!)).toEqual([{ role: "system", parts: [{ type: "text", content: "Be brief" }] }, { role: "user", parts: [{ type: "text", content: QUESTION }] },
      { role: "assistant", parts: [{ type: "tool_call", name: "lookup", arguments: { id: 7 } }] }, { role: "user", parts: [{ type: "tool_call_response", response: { found: true } }] }]);
    expect(span.outputPayload).toBe(ANSWER);
  });
  test("content that was switched off stays empty", () => {
    const span = read({ "gcp.vertex.agent.llm_request": "{}", "gcp.vertex.agent.llm_response": "{}" }, [], "call_llm");
    expect([span.inputPayload, span.outputPayload]).toEqual([undefined, undefined]);
    expect(read({ "gen_ai.operation.name": "execute_tool", "gcp.vertex.agent.tool_call_args": "N/A" }).inputPayload).toBeUndefined();
  });
  test("a reply that asks for a tool names it", () => expect(requested(call({ content: { role: "model", parts: [{ functionCall: { id: "a", name: "lookup", args: { id: 7 } } }] } }))).toEqual([{ id: "a", name: "lookup", arguments: { id: 7 } }]));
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
  test("numbered tool calls of a reply without text", () => {
    expect(requested(read({ "llm.request.type": "chat", "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.tool_calls.1.name": "refund", "gen_ai.completion.0.tool_calls.0.id": "c", "gen_ai.completion.0.tool_calls.0.name": "lookup", "gen_ai.completion.0.tool_calls.0.arguments": "{\"id\":7}" })))
      .toEqual([{ id: "c", name: "lookup", arguments: { id: 7 } }, { id: null, name: "refund", arguments: null }]);
  });
});

test("what a model thought is not part of its answer", () => {
  expect(read({ ...CHAT, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "reasoning", content: "The user is upset" }, { type: "text", content: ANSWER }] }]) }).outputPayload).toBe(ANSWER);
});
