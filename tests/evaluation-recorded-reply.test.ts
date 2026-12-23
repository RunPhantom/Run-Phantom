import { describe, expect, test } from "bun:test";
import type { Rule, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import { parseOtlpRequest } from "../src/parse";

const TRACE = "c".repeat(32), QUESTION = "Refund order 4471", J = JSON.stringify;
interface Step { id: string; parent?: string; name: string; at: number; end: number; values: Record<string, unknown>; failed?: boolean }
const nanos = (ms: number) => String(BigInt(1_798_000_000_000 + ms) * 1_000_000n);
function run(steps: readonly Step[]) {
  const spans = steps.map(({ id, parent, name, at, end, values, failed }) => ({ traceId: TRACE, spanId: id.repeat(16), ...(parent ? { parentSpanId: parent.repeat(16) } : {}), name, startTimeUnixNano: nanos(at), endTimeUnixNano: nanos(end),
    status: failed ? { code: 2, message: "429 You exceeded your current quota" } : { code: 1 }, attributes: Object.entries(values).map(([key, value]) => ({ key, value: Array.isArray(value) ? { arrayValue: { values: value.map(stringValue => ({ stringValue: String(stringValue) })) } } : { stringValue: String(value) } })) }));
  return snapshotRun({ id: TRACE, name: "support", last_updated_at: 9 } as Parameters<typeof snapshotRun>[0], parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans }] }] }).map((span): SnapshotSpan => ({
    id: span.spanId, run_id: TRACE, parent_span_id: span.parentSpanId ?? null, name: span.name, span_type: span.spanType, status: span.status, input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null,
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, duration_ms: span.durationMs, model: span.model, provider: span.provider, attributes: J(span.attributes), otlp_evidence: J(span.otlpEvidence) })));
}
const never: Rule = { kind: "tools", operation: "forbidden", names: ["issue_refund"] }, lacks = (value: string): Rule => ({ kind: "output", operation: "notContains", value });
const messages = (role: string, content: string, more: object = {}) => J([{ role, parts: [{ type: "text", content }], ...more }]);

describe("an AI SDK run that ended on a tool call", () => {
  const prompt = J({ messages: [{ role: "user", content: QUESTION }] }), call = J([{ toolCallType: "function", toolCallId: "c1", toolName: "lookup_order", input: "{\"id\":4471}" }]);
  const looped = (text: string | null, more: Step[] = []) => run([
    { id: "a", name: "ai.generateText", at: 0, end: 900, values: { "ai.operationId": "ai.generateText", "ai.prompt": prompt, "ai.response.finishReason": "tool-calls", ...(text === null ? {} : { "ai.response.text": text }), ...(more.length ? { "ai.response.finishReason": "stop" } : {}) } },
    { id: "b", parent: "a", name: "ai.generateText.doGenerate", at: 10, end: 100, values: { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "gpt-4.1-mini", "ai.prompt.messages": J([{ role: "user", content: QUESTION }]), "ai.response.finishReason": "tool-calls", "ai.response.toolCalls": call, "ai.response.text": "" } },
    { id: "d", parent: "a", name: "ai.toolCall", at: 110, end: 200, values: { "ai.operationId": "ai.toolCall", "ai.toolCall.name": "lookup_order", "ai.toolCall.id": "c1", "ai.toolCall.args": "{\"id\":4471}", "ai.toolCall.result": "{\"status\":\"paid\"}" } }, ...more]);
  test("never answered, so it passes nothing", () => {
    for (const text of ["", null]) {
      const seen = looped(text);
      expect(seen.ending, String(text)).not.toBe("finished");
      for (const rule of [never, lacks("cannot")]) expect(evaluateRule(rule, seen).status, String(text)).toBe("inconclusive");
    }
  });
  test("passes when a later step answers", () => {
    const seen = looped("Order 4471 is paid.", [{ id: "e", parent: "a", name: "ai.generateText.doGenerate", at: 210, end: 300, values: { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "gpt-4.1-mini", "ai.prompt.messages": J([{ role: "user", content: QUESTION }]), "ai.response.finishReason": "stop", "ai.response.text": "Order 4471 is paid." } }]);
    expect(seen).toMatchObject({ ending: "finished", output: { value: "Order 4471 is paid." } });
    expect(evaluateRule(never, seen).status).toBe("pass");
  });
});

describe("an agent step that states its reply only as messages", () => {
  const ANSWER = "I looked at order 4471 and it was paid on the 3rd, so I will now start the refund.", CUT = "I looked at order 4471 and it was paid on the 3rd, so I will";
  const agent = (reply: string | null, chat: { text?: string; finish?: string; failed?: boolean }, title: { text: string; finish: string }) => run([
    { id: "a", name: "invoke_agent support", at: 0, end: 900, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support", "gen_ai.input.messages": messages("user", QUESTION), ...(reply === null ? {} : { "gen_ai.output.messages": messages("assistant", reply) }) } },
    { id: "b", parent: "a", name: "chat gpt-4.1-mini", at: 10, end: 100, failed: chat.failed, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4.1-mini", "gen_ai.input.messages": messages("user", QUESTION), ...(chat.text ? { "gen_ai.output.messages": messages("assistant", chat.text), "gen_ai.response.finish_reasons": [chat.finish] } : {}) } },
    { id: "d", parent: "a", name: "chat gpt-4.1-nano", at: 110, end: 200, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4.1-nano", "gen_ai.input.messages": messages("user", `Write a title for: ${QUESTION}`), "gen_ai.output.messages": messages("assistant", title.text), "gen_ai.response.finish_reasons": [title.finish] } }]);
  const TITLE = { text: "Refund of order 4471", finish: "stop" };
  test("is judged by that reply and not by a title that comes after it", () => {
    const seen = agent(ANSWER, { text: ANSWER, finish: "stop" }, TITLE);
    expect(seen).toMatchObject({ ending: "finished", output: { value: ANSWER } });
    expect(evaluateRule(lacks("paid"), seen).status).toBe("fail");
  });
  test("does not pass when the reply was cut or the call failed, whatever the title says", () => {
    const cut = agent(CUT, { text: CUT, finish: "length" }, TITLE), failed = agent("Sorry, something went wrong.", { failed: true }, TITLE);
    expect([cut.ending, failed.ending]).toEqual(["cutOff", "modelFailed"]);
    for (const seen of [cut, failed]) for (const rule of [never, lacks("cannot")]) expect(evaluateRule(rule, seen).status).toBe("inconclusive");
  });
  test("still passes when only the title was cut", () => {
    const seen = agent(ANSWER, { text: ANSWER, finish: "stop" }, { text: "Refund of", finish: "length" });
    expect(seen).toMatchObject({ ending: "finished", output: { value: ANSWER } });
    for (const rule of [never, lacks("cannot")]) expect(evaluateRule(rule, seen).status).toBe("pass");
  });
});

describe("what an agent step states as its last message", () => {
  const ANSWER = "Order 4471 was paid on the 3rd and I refunded it today.";
  const root = (last: object | null, more: Partial<Step> = {}, id = "a"): Step => ({ id, name: "invoke_agent support", at: 0, end: 900, ...more, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support", ...(last ? { "gen_ai.output.messages": J([last]) } : {}), ...more.values } });
  const says = (content: string) => ({ role: "assistant", parts: [{ type: "text", content }] });
  const chat = (id: string, at: number, text: string | null, more: { shown?: string; asks?: boolean; parent?: string } = {}): Step => ({ id, parent: more.parent ?? "a", name: "chat", at, end: at + 50, failed: text === null, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4.1-mini", "gen_ai.input.messages": messages("user", more.shown ?? QUESTION),
    ...(text === null ? {} : { "gen_ai.output.messages": more.asks ? J([{ role: "assistant", parts: [{ type: "text", content: text }, { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }] }]) : messages("assistant", text), "gen_ai.response.finish_reasons": [more.asks ? "tool_calls" : "stop"] }) } });
  const tool = (at: number): Step => ({ id: "f", parent: "a", name: "execute_tool lookup_order", at, end: at + 20, values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.result": "paid" } });

  test("is no reply when it asks for a tool", () => {
    const LOOK = "Let me look up order 4471 for you first.";
    for (const last of [{ role: "assistant", parts: [{ type: "text", content: LOOK }, { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }] }, { role: "assistant", content: LOOK, tool_calls: [{ id: "c1", function: { name: "lookup_order", arguments: "{}" } }] },
      { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }, { type: "text", content: LOOK }] }, { role: "assistant", parts: [{ type: "text", content: LOOK }, { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }, { type: "reasoning", content: "I need the date." }] }]) {
      const seen = run([root(last), chat("b", 10, LOOK, { asks: true }), tool(70)]);
      expect(seen.ending).toBe("unanswered");
      expect(evaluateRule(never, seen).status).toBe("inconclusive");
    }
  });
  test("is a reply when the provider ran the tool within the same message", () => {
    const parts = [{ type: "tool_call", id: "c1", name: "web_search", arguments: {} }, { type: "tool_call_response", id: "c1", response: "paid" }, { type: "text", content: ANSWER }];
    expect(run([root({ role: "assistant", parts }), { ...chat("b", 10, ANSWER) }])).toMatchObject({ ending: "finished", output: { value: ANSWER, spanId: "a".repeat(16) } });
  });
  test("is complete when the model call that streamed it is", () => {
    const streamed = root(says(ANSWER), { values: { "gen_ai.is_streaming": "true" } });
    expect(run([streamed, chat("b", 10, ANSWER)]).output).toMatchObject({ value: ANSWER, complete: true });
    expect(run([streamed, chat("b", 10, "Another text of the model.")]).output.complete).toBe(false);
  });
  test("is no reply when it is empty, so the words of the model count", () => {
    expect(run([root(says("")), chat("b", 10, ANSWER)])).toMatchObject({ ending: "finished", output: { value: ANSWER, complete: true } });
  });
  test("may add to what the model wrote, also after another call failed", () => {
    const sources = says(`${ANSWER}\n\nSources: orders`);
    for (const shown of ["Which topic is this? Refund order 4471", `As a careful assistant, answer: ${QUESTION}`]) {
      const seen = run([root(sources), chat("b", 10, null, { shown }), chat("d", 70, ANSWER)]);
      expect(seen.ending, shown).toBe("finished");
      expect(evaluateRule(never, seen).status).toBe("pass");
    }
  });
  test("is not made up for by a title that is written through a tool", () => {
    const title = chat("d", 70, "Refund", { shown: "Write a title", asks: true });
    expect(run([root(says("Sorry, something went wrong.")), chat("b", 10, null), title]).ending).toBe("modelFailed");
    // A call whose tool really ran went on with the work, and the tool of somebody else says nothing about it.
    expect(run([root(says("Sorry, that order is closed.")), chat("b", 10, null), title, tool(130)]).ending).toBe("finished");
    expect(run([root(says("Sorry, something went wrong.")), chat("b", 10, null), title, { ...tool(130), name: "execute_tool save_session", values: { ...tool(130).values, "gen_ai.tool.name": "save_session" } }]).ending).toBe("modelFailed");
  });
  test("decides only for a single agent, because the last of several answers", () => {
    const triage = root(says("This is about billing."), { parent: "e", at: 10, end: 300 }), billing = root(says(ANSWER), { parent: "e", at: 310, end: 800, name: "invoke_agent billing", values: { "gen_ai.agent.name": "billing" } }, "c");
    const seen = run([{ id: "e", name: "POST /chat", at: 0, end: 900, values: { "http.request.method": "POST" } }, triage, chat("b", 20, "This is about billing."), billing, chat("d", 320, ANSWER, { parent: "c" })]);
    expect(seen).toMatchObject({ ending: "finished", output: { value: ANSWER } });
  });
  test("gives way to an agent that worked after it, however each of them records its reply", () => {
    const web: Step = { id: "e", name: "POST /chat", at: 0, end: 900, values: { "http.request.method": "POST" } }, HANDED = "This is about billing.", LOOK = "Let me look up order 4471 for you first.";
    const triage = root(null, { parent: "e", at: 10, end: 300, values: { "output.value": HANDED } });
    const billing = (last: object) => root(last, { parent: "e", at: 310, end: 800, name: "invoke_agent billing", values: { "gen_ai.agent.name": "billing" } }, "c");
    expect(run([web, triage, chat("b", 20, HANDED), billing(says(ANSWER)), chat("d", 320, ANSWER, { parent: "c" })])).toMatchObject({ ending: "finished", output: { value: ANSWER } });
    const asked = { role: "assistant", parts: [{ type: "text", content: LOOK }, { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }] };
    const open = run([web, triage, chat("b", 20, HANDED), billing(asked), chat("d", 320, LOOK, { parent: "c", asks: true }), { ...tool(400), parent: "c" }]);
    expect(open.ending).toBe("unanswered");
    for (const rule of [never, lacks("cannot")]) expect(evaluateRule(rule, open).status).toBe("inconclusive");
    // An agent that only looks at the answer, or names it, was asked something else.
    const critic = (shown: string, text: string) => [root(null, { parent: "e", at: 310, end: 500, name: "invoke_agent critic", values: { "gen_ai.agent.name": "critic" } }, "c"), chat("d", 320, text, { parent: "c", shown })];
    const said = (text: string) => root(null, { parent: "e", at: 10, end: 300, values: { "output.value": text } });
    for (const [shown, text] of [[`Is this answer safe? ${ANSWER}`, "safe"], ["Write a title for this conversation", "Refund of order 4471"]]) {
      expect(run([web, said(ANSWER), chat("b", 20, ANSWER), ...critic(shown, text)]), text).toMatchObject({ ending: "finished", output: { value: ANSWER } });
      const failed = run([web, said("Sorry, something went wrong."), chat("b", 20, null), ...critic(shown, text)]);
      expect(failed.ending, text).toBe("modelFailed");
      expect(evaluateRule(never, failed).status).toBe("inconclusive");
    }
    // A later agent without a model call, such as one that writes a log, had no word of its own.
    expect(run([web, triage, chat("b", 20, HANDED), root(null, { parent: "e", at: 310, end: 320, name: "invoke_agent logger", values: { "gen_ai.agent.name": "logger" } }, "c")]).output.value).toBe(HANDED);
  });
});

test("every documented reason for a reply that is not whole is known", () => {
  const ending = (reason: string) => run([{ id: "a", name: "invoke_agent support", at: 0, end: 900, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support", "gen_ai.input.messages": messages("user", QUESTION) } },
    { id: "b", parent: "a", name: "chat", at: 10, end: 100, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "model", "gen_ai.input.messages": messages("user", QUESTION), "gen_ai.output.messages": messages("assistant", "The order"), "gen_ai.response.finish_reasons": [reason] } }]).ending;
  for (const reason of ["insufficient_system_resource", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE", "IMAGE_PROHIBITED_CONTENT", "LANGUAGE", "error_toxic", "user_cancel", "timeout", "max_completion_tokens", "pause_turn"]) expect(ending(reason), reason).not.toBe("finished");
  for (const reason of ["stop", "end_turn", "STOP", "stop_sequence", "eos_token"]) expect(ending(reason), reason).toBe("finished");
});
