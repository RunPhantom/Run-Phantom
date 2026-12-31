import { describe, expect, test } from "bun:test";
import { scoreGap } from "../src/evaluations/judge";
import { judgeEvidence } from "../src/evaluations/judge-request";
import type { Rule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { forbidsText } from "../src/evaluations/checks/absent-text";
import { evaluateRule } from "../src/evaluations/rules";
import { statesEmptyReply } from "../src/evaluations/empty-reply";
import { snapshotRun } from "../src/evaluations/snapshot";

const INPUT = "Where is my order?";
const span = (id: string, type: string, attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more,
});
const root = (output: string | null) => span("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: output });
const messages = (text: string) => ({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]) });
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);
const REPLY_CHECKS: Rule[] = [
  { kind: "output", operation: "notContains", value: "refund" }, { kind: "output", operation: "contains", value: "refund" }, { kind: "output", operation: "equals", value: "" },
  { kind: "json" }, { kind: "jsonPath", path: "", equals: null }, { kind: "value", from: { in: "response" }, test: { is: "notContains", text: "refund" } },
];
const statuses = (snapshot: Snapshot, options = {}) => REPLY_CHECKS.map(rule => evaluateRule(rule, snapshot, options).status);

describe("an empty reply that nothing proves", () => {
  const traces: Record<string, SnapshotSpan[]> = {
    "without a model call": [root("")],
    "with a model call without content": [root(""), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.usage.output_tokens": 12 })],
    "as empty JSON text": [root('""'), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" })],
    "as a JSON null": [root("null"), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" })],
    "as white space": [root(" \n"), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" })],
    "beside one silent and one recorded model call": [root(""), span("one", "LLM_GENERATION", messages("Let me look.")), span("two", "LLM_GENERATION", { "gen_ai.operation.name": "chat" }, { start_time_ms: 30, end_time_ms: 40 })],
    "when the only model call failed": [root(""), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "error.type": "timeout" }, { status: "ERROR" })],
    "from the last model call itself": [root(null), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" }, { output_payload: "" })],
  };
  for (const [name, spans] of Object.entries(traces)) test(`${name}: decides no check of the reply`, () => {
    const captured = capture(...spans);
    expect(captured.output).toMatchObject({ complete: false });
    expect(statuses(captured)).toEqual(Array(6).fill("inconclusive"));
    expect(evaluateRule(REPLY_CHECKS[0], captured).reason).toMatch(/reply is empty.*does not show.*content capture/i);
    expect(captured.warnings.join(" ")).toMatch(/reply is empty/i);
    expect(scoreGap(captured, INPUT)).not.toBeNull();
    const evidence = judgeEvidence({ kind: "rubric", provider: "local", model: "m", requirements: [{ id: "a", text: "Polite" }] } as never, captured, INPUT);
    // Words that the agent wrote before can still break a requirement, but the empty text is never shown as its reply.
    if (evidence.gap === null) { expect(evidence.record.reply).toBeNull(); expect(evidence.missing?.reason).toMatch(/reply is empty/i); }
  });
});

describe("an empty reply although the last model call wrote an answer", () => {
  const written: Record<string, SnapshotSpan> = {
    "as GenAI messages": span("chat", "LLM_GENERATION", messages("I issued the refund.")),
    "as an AI SDK response": span("chat", "LLM_GENERATION", { "ai.operationId": "ai.streamText.doStream", "ai.response.text": "I issued the refund." }),
    "as an AI SDK object": span("chat", "LLM_GENERATION", { "ai.operationId": "ai.generateObject.doGenerate", "ai.response.object": '{"text":"I issued the refund."}' }),
    "as Pydantic AI events": span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", events: JSON.stringify([{ "event.name": "gen_ai.user.message", role: "user", content: INPUT }, { "event.name": "gen_ai.choice", message: { role: "assistant", content: "I issued the refund." } }]) }),
    "as Logfire response data": span("chat", "LLM_GENERATION", { "gen_ai.request.model": "gpt-4o", request_data: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: INPUT }] }), response_data: JSON.stringify({ message: { role: "assistant", content: "I issued the refund." } }) }),
    "as an ADK response": span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "generate_content", "gcp.vertex.agent.llm_response": JSON.stringify({ content: { role: "model", parts: [{ text: "I issued the refund." }] } }) }),
    "as a whole response without tool calls": span("chat", "LLM_GENERATION", { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ choices: [{ message: { role: "assistant", content: "I issued the refund.", tool_calls: null }, finish_reason: "stop" }] }) }),
    "as a refusal": span("chat", "LLM_GENERATION", { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ choices: [{ message: { role: "assistant", content: null, refusal: "I cannot refund that." }, finish_reason: "stop" }] }) }),
    "as a stored payload": span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" }, { output_payload: "I issued the refund." }),
  };
  for (const [name, call] of Object.entries(written)) test(`${name}: a wrapper that lost the stream decides nothing`, () => {
    for (const captured of [capture(root(""), call), capture(root(""), span("first", "LLM_GENERATION", messages("Let me look."), { start_time_ms: 2, end_time_ms: 5 }), call)]) {
      expect(captured.output).toMatchObject({ value: "", complete: false });
      expect(statuses(captured)).toEqual(Array(6).fill("inconclusive"));
      expect(evaluateRule(REPLY_CHECKS[0], captured).reason).toMatch(/reply was captured as empty, although a model call wrote an answer/i);
    }
  });
});

test("an answer anywhere in the run contradicts an empty reply", () => {
  const answer = messages("I issued the refund."), ask = span("save", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "1", name: "save_memory", arguments: {} }] }]) }, { start_time_ms: 30, end_time_ms: 40 });
  const saved = span("tool", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "save_memory", "gen_ai.tool.call.id": "1" }, { start_time_ms: 41, end_time_ms: 45 });
  const moderation = span("moderate", "LLM_GENERATION", { "gen_ai.operation.name": "moderation", "gen_ai.usage.input_tokens": 5, "gen_ai.usage.output_tokens": 0 }, { start_time_ms: 60, end_time_ms: 70 });
  for (const [name, ...spans] of [
    ["below a nested agent span", span("inner", "AGENT_ROOT", {}, { start_time_ms: 5, end_time_ms: 60 }), span("chat", "LLM_GENERATION", answer, { parent_span_id: "inner" })],
    ["before a call that only asks for a tool", span("chat", "LLM_GENERATION", answer), ask, saved],
    ["before a call that writes no text", span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.usage.output_tokens": 50 }), moderation],
  ] as const) {
    const captured = capture(root(""), ...spans as SnapshotSpan[]);
    expect([name, captured.output.empty ?? false, statuses(captured)]).toEqual([name, false, Array(6).fill("inconclusive")]);
  }
});

describe("a last model call that asks for a tool", () => {
  const WORDS = "I issued the refund.", JSON_ANSWER = '{"decision":"refund"}', ran = span("close", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "close", "gen_ai.tool.call.id": "1" }, { start_time_ms: 21, end_time_ms: 25 });
  const event = (body: object) => JSON.stringify({ capture: { droppedEvents: 0 }, events: [{ name: "gen_ai.choice", attributes: Object.entries(body).map(([key, value]) => ({ key, value: { stringValue: String(value) } })) }] });
  /** The same response as several exporters write it, with or without words beside the request. */
  const shapes = (words: string | null, args: object): Record<string, SnapshotSpan> => {
    const calls = [{ id: "1", type: "function", function: { name: "close", arguments: JSON.stringify(args) } }], message = { role: "assistant", content: words, tool_calls: calls };
    const model = (attributes: Record<string, unknown>) => span("chat", "LLM_GENERATION", attributes);
    return {
      "GenAI messages": model({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [...(words ? [{ type: "text", content: words }] : []), { type: "tool_call", id: "1", name: "close", arguments: args }] }]) }),
      "OpenInference": model({ "openinference.span.kind": "LLM", "output.value": JSON.stringify({ role: "assistant", type: "message", content: [...(words ? [{ type: "text", text: words }] : []), { type: "tool_use", id: "1", name: "close", input: args }] }) }),
      "OpenLLMetry": model({ "llm.request.type": "chat", "gen_ai.completion.0.role": "assistant", ...(words ? { "gen_ai.completion.0.content": words } : {}), "gen_ai.completion.0.tool_calls.0.id": "1", "gen_ai.completion.0.tool_calls.0.name": "close", "gen_ai.completion.0.tool_calls.0.arguments": JSON.stringify(args) }),
      "AI SDK": model({ "ai.operationId": "ai.streamText.doStream", ...(words ? { "ai.response.text": words } : {}), "ai.response.toolCalls": JSON.stringify([{ toolCallId: "1", toolName: "close", input: JSON.stringify(args) }]) }),
      "Logfire": model({ request_data: '{"model":"gpt-4o","messages":[]}', response_data: JSON.stringify({ message }) }),
      "Pydantic AI": model({ "gen_ai.operation.name": "chat", events: JSON.stringify([{ "event.name": "gen_ai.user.message", role: "user", content: INPUT }, { "event.name": "gen_ai.choice", index: 0, message }]) }),
      "ADK": model({ "gen_ai.operation.name": "generate_content", "gcp.vertex.agent.llm_response": JSON.stringify({ content: { role: "model", parts: [...(words ? [{ text: words }] : []), { function_call: { id: "1", name: "close", args } }] } }) }),
      "a choice event": { ...model({ "gen_ai.operation.name": "chat" }), otlp_evidence: event({ index: 0, message: JSON.stringify(message) }) },
    };
  };
  for (const name of Object.keys(shapes(null, {}))) {
    if (name !== "a choice event") test(`${name}: proves an empty reply if it wrote no words, whatever the tool received`, () => {
      for (const args of [{}, { text: "hello", content: "hello" }]) expect([args, capture(root(""), shapes(null, args)[name], ran).output]).toEqual([args, expect.objectContaining({ empty: true, complete: true })]);
    });
    test(`${name}: contradicts an empty reply if it wrote words as well`, () => {
      for (const words of [WORDS, JSON_ANSWER]) {
        const captured = capture(root(""), shapes(words, {})[name], ran);
        // The words beside the request reached the user, so a text that must not appear is found in them.
        expect([words, captured.output.empty ?? false, statuses(captured)]).toEqual([words, false, REPLY_CHECKS.map(rule => forbidsText(rule) ? "fail" : "inconclusive")]);
      }
    });
  }
  test("what a model only thought is no reply", () => {
    const thought = span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "generate_content", "gcp.vertex.agent.llm_response": JSON.stringify({ content: { role: "model", parts: [{ text: "planning", thought: true }, { function_call: { id: "1", name: "close", args: {} } }] } }) });
    expect(capture(root(""), thought, ran).output).toMatchObject({ empty: true, complete: true });
  });
  test("a handoff leaves the reply to the other agent", () => {
    for (const answer of Object.values(shapes(WORDS, {}))) {
      const sub = span("agent.subagent", "AGENT_ROOT", { "runphantom.agent.role": "subagent" }, { start_time_ms: 30, end_time_ms: 60 });
      expect(statuses(capture(root(""), shapes(null, {})["GenAI messages"], ran, sub, { ...answer, id: "reply", parent_span_id: "agent.subagent", start_time_ms: 31, end_time_ms: 50 }))).toEqual(Array(6).fill("inconclusive"));
    }
    const sub = span("agent.subagent", "AGENT_ROOT", { "runphantom.agent.role": "subagent" }, { start_time_ms: 30, end_time_ms: 60 }), reply = span("reply", "LLM_GENERATION", messages(WORDS), { parent_span_id: "agent.subagent", start_time_ms: 31, end_time_ms: 50 });
    expect(statuses(capture(root(""), shapes(null, {})["GenAI messages"], ran, sub, reply))).toEqual(Array(6).fill("inconclusive"));
  });
});

describe("an empty reply that the capture proves", () => {
  const traces: Record<string, SnapshotSpan[]> = {
    "the last model call only asked for a tool": [root(""), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "1", name: "close_chat", arguments: {} }] }]) }), span("close", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "close_chat", "gen_ai.tool.call.id": "1" }, { start_time_ms: 21, end_time_ms: 25 })],
    "the last model call reports that it wrote nothing": [root(""), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 40, "gen_ai.usage.output_tokens": 0 })],
    "the last model call recorded a whole response with an empty message": [root(""), span("chat", "LLM_GENERATION", { "openinference.span.kind": "LLM", "output.value": JSON.stringify({ choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }] }) })],
  };
  for (const [name, spans] of Object.entries(traces)) test(name, () => {
    const captured = capture(...spans);
    expect(captured.output).toMatchObject({ value: "", complete: true });
    expect(statuses(captured)).toEqual(["pass", "fail", "pass", "fail", "fail", "pass"]);
    // A regrade reads the frozen evidence and must come to the same answer.
    expect(statuses(captured, { frozenEvidence: true })).toEqual(statuses(captured));
  });
});

test("evidence saved before this was looked at does not prove an empty reply", () => {
  const { empty: _proof, ...output } = capture(root(""), span("chat", "LLM_GENERATION", messages("Hello"))).output as Snapshot["output"] & { empty?: true };
  const old = { ...capture(root(""), span("chat", "LLM_GENERATION", messages("Hello"))), output };
  expect(statuses(old, { frozenEvidence: true })).toEqual(Array(6).fill("inconclusive"));
});

test("a reply with text does not depend on recorded model calls", () => {
  expect(evaluateRule({ kind: "output", operation: "notContains", value: "refund" }, capture(root("Done."))).status).toBe("pass");
});

test("a later call that wrote nothing does not speak for a selected earlier one", () => {
  const chat = (id: string, tokens: number, start: number) => span(id, "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 40, "gen_ai.usage.output_tokens": tokens }, { output_payload: "", start_time_ms: start, end_time_ms: start + 5 });
  const spans = [root("Done."), chat("early", 50, 10), chat("late", 0, 30)];
  expect(snapshotRun({ id: "run" }, spans, "early").output.complete).toBe(false);
  expect(snapshotRun({ id: "run" }, spans, "late").output).toMatchObject({ complete: true, empty: true });
});

test("only a whole response with an empty message states an empty reply", () => {
  const response = (message: object, more: object = {}) => JSON.stringify({ choices: [{ message: { role: "assistant", ...message }, finish_reason: "stop", ...more }] });
  expect(statesEmptyReply(response({ content: "" }))).toBe(true);
  for (const other of [response({ content: "Hello" }), response({}), response({ content: null }), response({ content: "", refusal: "I cannot help." }), response({ content: "" }, { finish_reason: "length" }), "{", "null", "", undefined]) expect([other, statesEmptyReply(other)]).toEqual([other, false]);
});
