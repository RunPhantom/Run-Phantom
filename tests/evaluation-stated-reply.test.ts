import { describe, expect, test } from "bun:test";
import type { Rule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";

const QUESTION = "What is the total of order A1?", REPLY = "I am sorry, your total of 42 cannot be refunded today.", TITLE = "Order total question";
const span = (id: string, type: string, attributes: Record<string, unknown>, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more,
});
const graph = (output: string | null) => span("root", "TRACE", { "openinference.span.kind": "CHAIN", "input.value": QUESTION, ...(output === null ? {} : { "output.value": output }) }, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, output_payload: output });
const call = (id: string, text: string, from: number) => span(id, "LLM_GENERATION", { "openinference.span.kind": "LLM", "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": QUESTION,
  "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": text }, { start_time_ms: from, end_time_ms: from + 9 });
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);
const human = { type: "human", content: QUESTION }, ai = (content: unknown, more = {}) => ({ type: "ai", content, tool_calls: [], ...more });
const state = (...messages: unknown[]) => JSON.stringify({ messages });
const titled = (output: string | null) => capture(graph(output), call("answer", REPLY, 10), call("title", TITLE, 30));
const without = (value: string): Rule => ({ kind: "output", operation: "notContains", value }), response = (is: "contains" | "notContains", text: string): Rule => ({ kind: "value", from: { in: "response" }, test: { is, text } });
const status = (rule: Rule, snapshot: Snapshot) => evaluateRule(rule, snapshot).status;

describe("a graph that states its reply and then makes a title", () => {
  test("is judged by the reply, in each form of a message", () => {
    const constructed = { lc: 1, type: "constructor", id: ["langchain", "schema", "messages", "AIMessage"], kwargs: { content: REPLY, type: "ai", tool_calls: [] } };
    for (const output of [state({ type: "human", data: { content: QUESTION, type: "human" } }, { type: "ai", data: { content: REPLY, response_metadata: { finish_reason: "stop" } } }), state(human, ai(REPLY)), state(human, ai([{ type: "text", text: REPLY }])), state(constructed), JSON.stringify({ outputs: { messages: [constructed] } }), JSON.stringify([{ role: "user", content: QUESTION }, { role: "assistant", content: REPLY }]), REPLY, JSON.stringify(REPLY), JSON.stringify({ answer: REPLY })]) {
      const captured = titled(output);
      expect(captured.output).toMatchObject({ value: REPLY, spanId: "answer", source: "terminalGeneration", complete: true });
      expect([status(without("cannot be refunded"), captured), status(response("contains", "42"), captured)]).toEqual(["fail", "pass"]);
    }
  });
  test("cannot be checked when the title stands beside the messages", () => {
    const captured = titled(JSON.stringify({ messages: [human, ai(REPLY)], title: TITLE }));
    expect(captured.output).toMatchObject({ value: null, source: "unavailable" });
    expect(captured.warnings.join(" ")).toContain("does not show which model call wrote the reply");
    expect(status(without("cannot be refunded"), captured)).toBe("inconclusive");
  });
  test("keeps the last call when the state holds something of it, or does not say which call replied", () => {
    const draft = "I checked order A1 for you and will prepare the refund decision now.", decision = { decision: "denied", message: "Your refund was denied." }, answer = "We looked at it again. Your refund was denied.";
    const last = (output: unknown, first: string, text: string) => capture(graph(JSON.stringify(output)), call("draft", first, 10), call("answer", text, 30));
    for (const [output, first, text] of [
      [{ messages: [human, ai(draft)], structured_response: decision }, draft, JSON.stringify(decision)], [{ messages: [human, ai(draft)], structured_response: { total: 42 } }, draft, '{"total": 42}'],
      [{ messages: [human, ai(draft)], answer: `${answer}\n\nSources: policy.md` }, draft, answer], [{ messages: [human, ai(draft)], answer: "Your refund was denied." }, draft, `<think>Is it late?</think>${answer}`],
      [{ category: "billing" }, "billing", answer], [{ category: "billing", result: decision }, "billing", JSON.stringify(decision)], [{ messages: [human, ai(decision.message)] }, draft, JSON.stringify(decision)],
    ] as const) expect(last(output, first, text).output).toMatchObject({ value: text, spanId: "answer", complete: true });
    const wrapped = JSON.stringify({ answer: REPLY, confidence: 0.9, sources: ["policy.md", "orders.md", "refunds.md", "a-long-name-of-a-file.md"] });
    expect(capture(graph(state(human, ai(REPLY))), call("answer", wrapped, 10)).output).toMatchObject({ value: wrapped, complete: true });
  });
  test("is judged by its last call when that call wrote the reply or the state holds none", () => {
    const last = (output: string | null) => capture(graph(output), call("draft", TITLE, 10), call("answer", REPLY, 30));
    for (const output of [null, "", state(human, ai(REPLY)), state(human, ai(`${REPLY} Source: a.md`)), JSON.stringify({ draft: TITLE, answer: REPLY }), JSON.stringify({ status: "sent" }), state(human), state(human, ai(TITLE, { tool_calls: [{ name: "lookup", args: {} }] })), REPLY, `Note: ${REPLY}`, "[1] see the list", '"quoted" and more'])
      expect(last(output).output).toMatchObject({ value: REPLY, spanId: "answer", complete: true });
  });
});

test("a reply is cut when a message beside it was cut to the same length", () => {
  const long = `${"The parcel is on its way to you, so there is nothing to do. ".repeat(20)}The refund was denied.`, limit = 1000;
  const messages = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: long }] }]);
  const agent = (result: string) => span("root", "AGENT_ROOT", { "gen_ai.operation.name": "invoke_agent", final_result: result }, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: QUESTION });
  const chat = (output: string) => span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": output });
  const cut = capture(agent(long.slice(0, limit)), chat(messages.slice(0, limit)));
  expect(cut.output).toMatchObject({ doubt: "cut", complete: false });
  expect(status(without("denied"), cut)).toBe("inconclusive");
  expect(status(without("denied"), capture(agent(long), chat(messages)))).toBe("fail");
  const short = "The parcel is on its way.";
  expect(status(without("denied"), capture(agent(short), chat(JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: short }] }]))))).toBe("pass");
});
test("a LangChain response that starts with its generations is seen as cut", () => {
  const raw = JSON.stringify({ generations: [[{ text: `${REPLY} It was denied.` }]] }).slice(0, 60);
  const captured = capture(graph(null), span("answer", "LLM_GENERATION", { "openinference.span.kind": "LLM", "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": REPLY, "output.value": raw }));
  expect(captured.output).toMatchObject({ doubt: "cut", complete: false });
});

test("JSON that the model itself left open is not called cut", () => {
  const captured = capture(graph(null), call("answer", '{"message": "Your refund was sent", "ok": true', 10));
  expect(captured.output.doubt).toBeUndefined();
  expect(status(without("sent"), captured)).toBe("fail");
});

test("text inside a JSON reply is found as people read it", () => {
  const escaped = (value: unknown) => JSON.stringify(value).replace(/[^\n -~]/g, letter => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const agent = (output: string) => capture(span("root", "AGENT_ROOT", { "openinference.span.kind": "AGENT" }, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: QUESTION, output_payload: output }));
  for (const [text, reply] of [["€129", "A refund of €129 was sent."], ["已被拒绝", "您的退款已被拒绝"], ['the "free" plan', 'You are on the "free" plan.'], ["one\ntwo", "one\ntwo"]])
    for (const output of [escaped({ answer: reply, sources: ["a.md"] }), escaped([{ inner: escaped({ answer: reply }) }])]) {
      const captured = agent(output);
      expect([without(text), response("notContains", text), response("contains", text), { kind: "output", operation: "contains", value: text } as Rule].map(rule => status(rule, captured))).toEqual(["fail", "fail", "pass", "pass"]);
      expect([without("a gift"), response("notContains", "a gift")].map(rule => status(rule, captured))).toEqual(["pass", "pass"]);
    }
});
