import { describe, expect, test } from "bun:test";
import { promptCalls } from "../app/src/components/run-detail/prompt-calls";
import { promptFill } from "../src/evaluations/prompt-fill";
import type { Span } from "../app/src/utils/types";

let clock = 0;
const model = (id: string, attributes: Record<string, unknown> | null, changes: Partial<Span> = {}): Span => {
  const start = clock += 10;
  return { id, run_id: "run", parent_span_id: null, name: "chat", span_type: "LLM_GENERATION", status: "OK", start_time_ms: start, end_time_ms: start + 5, duration_ms: 5, provider: null,
    model: "m", input_tokens: null, output_tokens: null, input_payload: null, output_payload: null, attributes: attributes && JSON.stringify(attributes), ...changes } as Span;
};
const only = (attributes: Record<string, unknown> | null, changes: Partial<Span> = {}) => promptCalls([model("a", attributes, changes)])[0]!;

describe("reads what each instrumentation captured", () => {
  test("OpenTelemetry GenAI messages with parts, instructions and tools", () => {
    const call = only({
      "gen_ai.system_instructions": [{ type: "text", content: "Be brief." }], "gen_ai.tool.definitions": [{ name: "list_orders" }],
      "gen_ai.input.messages": JSON.stringify([
        { role: "user", parts: [{ type: "text", content: "Refund it" }, { type: "blob", modality: "image", content: "…" }] },
        { role: "assistant", parts: [{ type: "text", content: "Looking." }, { type: "tool_call", id: "c1", name: "list_orders", arguments: { page: 1 } }] },
        { role: "tool", parts: [{ type: "tool_call_response", id: "c1", response: { orders: [] } }] },
      ]),
    });
    expect(call).toMatchObject({ messagesComplete: true, toolDefinitions: '[{"name":"list_orders"}]', messages: [
      { role: "system", content: "Be brief." }, { role: "user", content: "Refund it", otherParts: 1 },
      { role: "assistant", content: 'Looking.\n{"name":"list_orders","arguments":{"page":1}}' }, { role: "tool", content: '{"orders":[]}', toolName: "list_orders" },
    ] });
  });
  test("AI SDK messages keep an assistant message that only calls tools", () => {
    const call = only({ "ai.prompt.messages": JSON.stringify([
      { role: "system", content: "Be brief." }, { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "search", input: { q: "policy" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "search", output: { type: "text", value: "Thirty days" } }] },
    ]) });
    expect(call.messages).toEqual([{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }, { role: "assistant", content: '{"name":"search","arguments":{"q":"policy"}}' }, { role: "tool", content: "Thirty days", toolName: "search" }]);
  });
  test("Anthropic request bodies split several tool results in one user message", () => {
    const body = { system: "Be brief.", tools: [{ name: "a" }], messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "x", name: "a", input: {} }, { type: "tool_use", id: "y", name: "b", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "one" }, { type: "tool_result", tool_use_id: "y", content: [{ type: "text", text: "two" }] }, { type: "text", text: "Go on" }] },
    ] };
    const call = only({}, { input_payload: JSON.stringify(body) });
    expect(call.messages!.slice(2)).toEqual([{ role: "tool", content: "one", toolName: "a" }, { role: "tool", content: "two", toolName: "b" }, { role: "user", content: "Go on" }]);
    expect(call.toolDefinitions).toBe('[{"name":"a"}]');
  });
  test("OpenAI chat bodies, OpenInference and legacy indexed attributes", () => {
    const openai = only({}, { input_payload: JSON.stringify([{ role: "developer", content: "Rules" }, { role: "assistant", content: null, tool_calls: [{ id: "c", function: { name: "f", arguments: "{\"a\":1}" } }] }, { role: "tool", tool_call_id: "c", content: "ok" }]) });
    expect(openai.messages).toEqual([{ role: "developer", content: "Rules" }, { role: "assistant", content: '{"name":"f","arguments":{"a":1}}' }, { role: "tool", content: "ok", toolName: "f" }]);
    const inference = only({ "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": "Hi", "llm.input_messages.1.message.role": "assistant",
      "llm.input_messages.1.message.tool_calls.0.tool_call.function.name": "f", "llm.input_messages.1.message.tool_calls.0.tool_call.function.arguments": "{}", "llm.tools.0.tool.json_schema": "{\"name\":\"f\"}" });
    expect(inference).toMatchObject({ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: '{"name":"f","arguments":{}}' }], toolDefinitions: '[{"name":"f"}]' });
    expect(only({ "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "Hi" }).messages).toEqual([{ role: "user", content: "Hi" }]);
  });
});

describe("never claims more than was captured", () => {
  test("no prompt is null, not an empty prompt", () => {
    expect(only({ "gen_ai.request.model": "m" })).toMatchObject({ messages: null, toolDefinitions: null });
    expect(only(null)).toMatchObject({ messages: null, inputTokens: null, cachedTokens: null });
    expect(only({ "gen_ai.input.messages": "not json" }).messages).toBeNull();
  });
  test("a message without its text makes the prompt incomplete in every format", () => {
    for (const rows of [{ "gen_ai.prompt.0.role": "user" }, { "llm.input_messages.0.message.role": "user" }, { "gen_ai.input.messages": [{ role: "user" }] }]) expect(only(rows).messagesComplete).toBe(false);
    expect(only({ "llm.input_messages.0.message.role": "assistant", "llm.input_messages.0.message.tool_calls.0.tool_call.function.name": "search" })).toMatchObject({ messagesComplete: true, messages: [{ role: "assistant" }] });
    expect(only({ "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "" }).messagesComplete).toBe(true);
  });
  test("tool definitions are unknown unless the span has them", () => {
    expect(only({ "gen_ai.input.messages": [{ role: "user", content: "Hi" }] }).toolDefinitions).toBeNull();
    expect(only({ "gen_ai.input.messages": [{ role: "user", content: "Hi" }], "gen_ai.tool.definitions": "[]" }).toolDefinitions).toBe("");
  });
  test("a part that cannot be read makes the prompt incomplete", () => {
    expect(only({ "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Hi" }, { type: "mystery", ref: 4 }] }] })).toMatchObject({ messagesComplete: false, messages: [{ content: "Hi" }] });
    expect(only({ "gen_ai.input.messages": [{ role: "assistant", content: [{ type: "redacted_thinking", data: "x" }] }] }).messagesComplete).toBe(false);
    expect(only({ "gen_ai.input.messages": [null, { role: "user", content: "Hi" }] }).messagesComplete).toBe(false);
  });
  test("messages known only from the normalized view may lack parts, so they count as incomplete", () => {
    const normalized = { kind: "llm", messages: [{ role: "user", content: "Hi" }], userMessage: "Hi", systemPrompt: "Rules" } as Span["normalized"];
    expect(only({}, { normalized })).toMatchObject({ messagesComplete: false, messages: [{ role: "system", content: "Rules" }, { role: "user", content: "Hi" }] });
  });
  test("cached and input tokens come from the provider's report only", () => {
    expect(only({ "gen_ai.usage.input_tokens": 900, "gen_ai.usage.cache_read.input_tokens": 640 })).toMatchObject({ inputTokens: 900, cachedTokens: 640 });
    expect(only({ "gen_ai.usage.input_tokens": 900, "gen_ai.usage.cache_read.input_tokens": "many" })).toMatchObject({ inputTokens: 900, cachedTokens: null });
  });
});

const SHORTENED = "… [10,004 chars; read with get_span_payload]";
describe("text that the run detail shortened", () => {
  test("is marked as cut, so two different messages are never taken for the same one", () => {
    const span = (id: string) => model(id, { "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": `${"x".repeat(2000)}${SHORTENED}` });
    const calls = promptCalls([span("a"), span("b")]);
    expect(calls.map(call => call.messagesComplete)).toEqual([false, false]);
    expect(calls[0]!.messages![0]!.content).toEndWith("[TRUNCATED]");
    expect(promptFill(calls).calls[0]!.notes.join(" ")).toContain("too small");
  });
  test("falls back to the whole payload and keeps instructions and tools", () => {
    const call = only({ "gen_ai.input.messages": `[{"role":"user"${SHORTENED}`, "gen_ai.system_instructions": "Be brief.", "gen_ai.tool.definitions": [{ name: "a" }] }, { input_payload: JSON.stringify([{ role: "user", content: "Hi" }]) });
    expect(call).toMatchObject({ messagesComplete: true, toolDefinitions: '[{"name":"a"}]', messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }] });
  });
  test("shortened tool definitions were captured, only not whole", () => {
    expect(only({ "gen_ai.input.messages": [{ role: "user", content: "Hi" }], "gen_ai.tool.definitions": `[{"name":"a"${SHORTENED}` }).toolDefinitions).toBe('[{"name":"a"[TRUNCATED]');
  });
});

describe("tool results are counted whole", () => {
  const result = (response: unknown) => only({ "gen_ai.input.messages": [{ role: "tool", parts: [{ type: "tool_call_response", id: "c", response }] }] }).messages![0]!;
  test("an object is sent as JSON, also when it has a text or content field", () => {
    for (const value of [{ title: "Policy", text: "short", html: "<p>long</p>" }, [{ id: 1, title: "a", text: "b" }], { content: "a", extra: 1 }, { type: "invoice", value: 4 }]) expect(result(value).content).toBe(JSON.stringify(value));
  });
  test("AI SDK output is unwrapped to the value that is sent", () => {
    const sdk = (output: unknown) => only({ "ai.prompt.messages": [{ role: "tool", content: [{ type: "tool-result", toolCallId: "t", toolName: "s", output }] }] }).messages![0]!;
    expect(sdk({ type: "json", value: { text: "a", data: [1] } }).content).toBe('{"text":"a","data":[1]}');
    expect(sdk({ type: "content", value: [{ type: "text", text: "a" }, { type: "media", data: "A".repeat(500), mediaType: "image/png" }] })).toEqual({ role: "tool", toolName: "s", content: "a", otherParts: 1 });
  });
  test("an image in a result is named, not measured as text", () => {
    const body = { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "image", source: { type: "base64", data: "A".repeat(900) } }] }] }] };
    expect(only({}, { input_payload: JSON.stringify(body) }).messages).toEqual([{ role: "tool", content: "", otherParts: 1 }]);
  });
});

test("OpenAI Responses items and LiveKit chat items are read, and unknown items make the prompt incomplete", () => {
  const items = [{ role: "user", content: "q" }, { type: "function_call", call_id: "a", name: "search", arguments: "{\"q\":1}" }, { type: "function_call_output", call_id: "a", output: "found" }];
  const expected = [{ role: "user", content: "q" }, { role: "assistant", content: '{"name":"search","arguments":{"q":1}}' }, { role: "tool", content: "found", toolName: "search" }];
  expect(only({ "gen_ai.input.messages": items })).toMatchObject({ messages: expected, messagesComplete: true });
  expect(only({ "traceloop.entity.input": { instructions: "Rules", input: items } }).messages).toEqual([{ role: "system", content: "Rules" }, ...expected]);
  expect(only({ "input.value": { input: "q" } }).messages).toEqual([{ role: "user", content: "q" }]);
  expect(only({ "lk.chat_ctx": { items } })).toMatchObject({ messages: expected, messagesComplete: true });
  expect(only({ "gen_ai.input.messages": [...items, { type: "item_reference", id: "z" }] }).messagesComplete).toBe(false);
});

test("a request whose tool started another agent is still a request", () => {
  const spans = [model("first", {}), model("ask", {}, { parent_span_id: "first", span_type: "TOOL_CALL" }), model("nested", {}, { parent_span_id: "ask" }), model("last", {})];
  expect(promptCalls(spans).map(call => call.spanId)).toEqual(["first", "nested", "last"]);
});

test("a wrapper around the real request is left out, and calls are in start order", () => {
  const late = model("late", {}, { start_time_ms: 5000 }), wrapper = model("wrapper", {}, { start_time_ms: 1 });
  const step = model("step", {}, { parent_span_id: "wrapper", span_type: "INTERNAL", start_time_ms: 2 }), inner = model("inner", {}, { parent_span_id: "step", start_time_ms: 3 });
  const observed = model("seen", {}, { normalized: { kind: "llm", messages: [], userMessage: "", systemPrompt: "", capture: { entityKind: "assistant" } } as unknown as Span["normalized"] });
  expect(promptCalls([late, wrapper, step, inner, observed]).map(call => call.spanId)).toEqual(["inner", "late"]);
});

describe("text that happens to be JSON", () => {
  const legacy = (role: string, content: unknown) => only({ "gen_ai.prompt.0.role": role, "gen_ai.prompt.0.content": content });
  test("a tool result that is a list of records is counted whole", () => {
    for (const content of ['[{"id":1,"title":"Long policy title","text":"abc"}]', '[{"id":"ord_1","total":129}]', '{"type":"invoice","text":"x"}', '[{"type":"file","name":"a.txt"}]', "[]"])
      expect(legacy("tool", content)).toMatchObject({ messagesComplete: true, messages: [{ role: "tool", content }] });
    expect(legacy("user", '[{"type":"file","name":"a.txt"}]').messages).toEqual([{ role: "user", content: '[{"type":"file","name":"a.txt"}]' }]);
  });
  test("typed content blocks are still unpacked, also one alone", () => {
    expect(legacy("user", '{"type":"tool_result","tool_use_id":"c","content":"found"}').messages).toEqual([{ role: "tool", content: "found" }]);
    expect(legacy("user", '[{"type":"text","text":"a"},{"type":"image","source":{}}]').messages).toEqual([{ role: "user", content: "a", otherParts: 1 }]);
    expect(legacy("tool", '[{"type":"text","text":"a"}]').messages).toEqual([{ role: "tool", content: "a" }]);
  });
});

test("a prompt recorded as plain text is one user message", () => {
  expect(only({ "input.value": "Summarise the policy" })).toMatchObject({ messagesComplete: true, messages: [{ role: "user", content: "Summarise the policy" }] });
  expect(only({ "input.value": "42" }).messages).toEqual([{ role: "user", content: "42" }]);
  expect(only({ "ai.prompt": "Fix the test", "ai.prompt.system": "Be careful" })).toMatchObject({ messagesComplete: true, messages: [{ role: "system", content: "Be careful" }, { role: "user", content: "Fix the test" }] });
  const normalized = { kind: "llm", messages: [{ role: "user", content: "Fix the test" }], userMessage: "Fix the test", systemPrompt: "" } as unknown as Span["normalized"];
  expect(only({ "ai.prompt": "Fix the test" }, { normalized })).toMatchObject({ messagesComplete: true, messages: [{ role: "user", content: "Fix the test" }] });
  expect(only({ "input.value": '{"messages":[{"role":"us' }).messagesComplete).toBe(false);
  for (const name of ["ai.prompt.messages", "lk.chat_ctx", "gen_ai.input.messages"]) expect(only({ [name]: '[{"role":"user","content":"cut of' })).toMatchObject({ messagesComplete: false, messages: [{ role: "user" }] });
  expect(only({ "input.value": '{"question":"q"}' }).messages).toBeNull();
});

test("tool definitions and cached tokens are read under the names other SDKs use", () => {
  expect(only({ "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "q", "llm.request.functions.0.name": "search", "llm.request.functions.0.parameters": '{"type":"object"}' }).toolDefinitions).toBe('[{"name":"search","parameters":{"type":"object"}}]');
  expect(only({ "ai.usage.cachedInputTokens": 700 }).cachedTokens).toBe(700);
  expect(only({ "gen_ai.usage.cache_read_input_tokens": 300 }).cachedTokens).toBe(300);
  expect(only({ "ai.usage.cachedInputTokens": 700, "gen_ai.usage.cache_read_input_tokens": 300 }).cachedTokens).toBeNull();
});

describe("a message list that was cut short", () => {
  const messages = [{ role: "system", content: "Be \"brief\"." }, { role: "user", parts: [{ type: "text", content: "Refund it" }] }, { role: "assistant", content: "Looking at \\ order" }];
  const text = JSON.stringify(messages);
  test("keeps every message that is whole, at any length, and never takes the list for a message", () => {
    for (let length = 1; length < text.length; length++) {
      const { messages: read, messagesComplete } = only({ "gen_ai.input.messages": text.slice(0, length) });
      // Too little to read is a prompt that was not captured.
      if (read) expect(messagesComplete).toBe(false);
      else expect(length).toBeLessThan(text.indexOf("Be "));
      for (const message of read ?? []) expect(message.content).not.toContain('"role"');
      if (length > text.indexOf('{"role":"user"')) expect(read![0]).toEqual({ role: "system", content: 'Be "brief".' });
    }
    expect(only({ "gen_ai.input.messages": text.slice(0, text.indexOf("fund it")) }).messages!.at(-1)).toEqual({ role: "user", content: "Re[TRUNCATED]" });
    expect(only({ "input.value": `{"messages":${text.slice(0, -30)}` }).messages![0]).toEqual({ role: "system", content: 'Be "brief".' });
  });
});

test("the span around a request gives its prompt when only that one recorded it", () => {
  const prompt = { "gen_ai.input.messages": [{ role: "user", content: "Hi" }] };
  const outer = model("outer", prompt), inner = model("inner", { "gen_ai.usage.input_tokens": 9 }, { parent_span_id: "outer" });
  expect(promptCalls([outer, inner])).toMatchObject([{ spanId: "inner", inputTokens: 9, messages: [{ role: "user", content: "Hi" }] }]);
  expect(promptCalls([outer, inner, model("second", {}, { parent_span_id: "outer" })]).map(call => call.messages)).toEqual([null, null]);
});

test("thinking blocks that were stored as text are unpacked", () => {
  const content = JSON.stringify([{ type: "thinking", thinking: "abc", signature: "S".repeat(2000) }, { type: "tool_use", id: "t1", name: "search", input: { q: 1 } }]);
  expect(only({ "gen_ai.prompt.0.role": "assistant", "gen_ai.prompt.0.content": content }).messages).toEqual([{ role: "assistant", content: 'abc\n{"name":"search","arguments":{"q":1}}' }]);
});

test("missing positions in an indexed prompt mean that messages were lost", () => {
  const rows = (positions: number[], key = (at: number) => [`gen_ai.prompt.${at}.role`, `gen_ai.prompt.${at}.content`]) =>
    Object.fromEntries(positions.flatMap(at => { const [role, content] = key(at); return [[role, "user"], [content, `Message ${at}`]]; }));
  const inference = (at: number) => [`llm.input_messages.${at}.message.role`, `llm.input_messages.${at}.message.content`];
  for (const key of [undefined, inference]) {
    expect(only(rows([0, 1, 2], key)).messagesComplete).toBe(true);
    for (const positions of [[30, 31], [0, 1, 5], [1]]) expect(only(rows(positions, key)).messagesComplete).toBe(false);
  }
  expect(only({ ...rows([0]), "gen_ai.prompt.1.content": "no role" }).messagesComplete).toBe(false);
  expect(only({ "gen_ai.prompt.0.role": "assistant", "gen_ai.prompt.0.tool_calls.1.name": "search" }).messagesComplete).toBe(false);
});

test("dropped attributes make an indexed prompt incomplete although no position is missing", () => {
  const rows = { "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "Hi" }, evidence = (count: number) => ({ otlp_evidence: { droppedAttributesCount: count } }) as unknown as Partial<Span>;
  expect(only(rows, evidence(57)).messagesComplete).toBe(false);
  expect(only(rows, evidence(0)).messagesComplete).toBe(true);
  expect(only({ "gen_ai.input.messages": [{ role: "user", content: "Hi" }] }, evidence(57)).messagesComplete).toBe(true);
});

test("text that only starts like JSON is whole, and a call is known by either of its ids", () => {
  for (const text of ["[Image] describe this", "{not json} do it"]) expect(only({ "ai.prompt": text })).toMatchObject({ messagesComplete: true, messages: [{ role: "user", content: text }] });
  const items = [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "get", arguments: "{}" }, { type: "function_call_output", call_id: "call_1", output: "res" }];
  expect(only({ "gen_ai.input.messages": items }).messages!.at(-1)).toEqual({ role: "tool", content: "res", toolName: "get" });
});

test("stored JSON that a length limit cut without a mark makes the prompt incomplete", () => {
  const message = { "gen_ai.input.messages": [{ role: "user", content: "Where is it?" }] }, cut = (value: unknown) => JSON.stringify(value).slice(0, -6);
  const tool = { name: "search", description: "Finds things", parameters: { type: "object" } };
  for (const attributes of [{ "gen_ai.tool.definitions": cut([tool]) }, { "gen_ai.system_instructions": cut([{ type: "text", content: "Rule one." }]) }, { "llm.tools.0.tool.json_schema": cut(tool) },
    { "llm.request.functions.0.name": "search", "llm.request.functions.0.parameters": cut(tool.parameters) }, { "ai.prompt.tools": [cut(tool)] }]) {
    const call = only({ ...message, ...attributes });
    expect(call.messagesComplete).toBe(false);
    expect(promptFill([call]).blocks.some(block => block.cut)).toBe(true);
  }
  expect(only({ ...message, "gen_ai.system_instructions": cut([{ type: "text", content: "Rule one." }]) }).messages![0]!.content).toStartWith("Rule");
  const blocks = cut([{ type: "text", text: "First" }, { type: "text", text: "Second part" }]);
  expect(only({ "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": blocks })).toMatchObject({ messagesComplete: false, messages: [{ role: "user" }] });
  // Text and tool results that only look like broken JSON are what was sent.
  for (const role of ["user", "tool"]) expect(only({ "gen_ai.prompt.0.role": role, "gen_ai.prompt.0.content": '{"a": 1, oops' }).messagesComplete).toBe(true);
  expect(only({ ...message, "gen_ai.system_instructions": "[Rules] Be kind.", "gen_ai.tool.definitions": [tool] }).messagesComplete).toBe(true);
});

test("arguments of a call that were cut make the prompt incomplete", () => {
  const cut = JSON.stringify({ query: "refund policy", page: 1 }).slice(0, 20);
  const call = only({ "llm.input_messages.0.message.role": "assistant", "llm.input_messages.0.message.tool_calls.0.tool_call.function.name": "search", "llm.input_messages.0.message.tool_calls.0.tool_call.function.arguments": cut });
  expect(call.messagesComplete).toBe(false);
  expect(call.messages![0]!.content).toContain("[TRUNCATED]");
});
