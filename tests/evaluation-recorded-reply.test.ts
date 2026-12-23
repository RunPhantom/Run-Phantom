import { describe, expect, test } from "bun:test";
import type { Rule, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { runEnding } from "../src/evaluations/run-ending";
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
  test("may add sources that are longer than the answer after another call failed", () => {
    const sources = says(`${ANSWER}\n\nSources: ${"the order list, ".repeat(20)}`);
    expect(run([root(sources), chat("b", 10, null, { shown: "Which topic is this? Refund order 4471" }), chat("d", 70, ANSWER)]).ending).toBe("finished");
  });
  test("is not made up for by a title that the apology quotes", () => {
    const title = "Refund of order 4471 today", seen = run([root(says(`Sorry, I could not work on "${title}". Please try again later.`)), chat("b", 10, null), chat("d", 70, title, { shown: "Write a title" })]);
    expect(seen.ending).toBe("modelFailed");
    expect(evaluateRule(never, seen).status).toBe("inconclusive");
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
});

test("every documented reason for a reply that is not whole is known", () => {
  const ending = (reason: string) => run([{ id: "a", name: "invoke_agent support", at: 0, end: 900, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support", "gen_ai.input.messages": messages("user", QUESTION) } },
    { id: "b", parent: "a", name: "chat", at: 10, end: 100, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "model", "gen_ai.input.messages": messages("user", QUESTION), "gen_ai.output.messages": messages("assistant", "The order"), "gen_ai.response.finish_reasons": [reason] } }]).ending;
  for (const reason of ["insufficient_system_resource", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE", "IMAGE_PROHIBITED_CONTENT", "LANGUAGE", "error_toxic", "user_cancel", "timeout", "max_completion_tokens", "pause_turn"]) expect(ending(reason), reason).not.toBe("finished");
  for (const reason of ["stop", "end_turn", "STOP", "stop_sequence", "eos_token"]) expect(ending(reason), reason).toBe("finished");
});

describe("a call beside the work", () => {
  const ANSWER = "Order 4471 was paid on the 3rd and I refunded it today.", SORRY = "Sorry, something went wrong on our side.", OTHER = "gpt-4.1-nano";
  const lookup = { type: "tool_call", id: "c1", name: "lookup_order", arguments: { id: 4471 } }, result = { type: "tool_call_response", id: "c1", response: "paid" };
  const agent = (output?: string, id = "a", more: Partial<Step> = {}): Step => ({ id, name: `invoke_agent ${id}`, at: 0, end: 900, ...more, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": id === "a" ? "support" : `agent-${id}`, ...(output === undefined ? {} : { "output.value": output }) } });
  interface Call { shown?: unknown; says?: string; asks?: boolean; failed?: boolean; system?: string; finish?: string; parent?: string; model?: string; more?: Record<string, unknown> }
  const chat = (id: string, at: number, { shown = [{ role: "user", parts: [{ type: "text", content: QUESTION }] }], says, asks, failed, system, finish, parent = "a", model = "gpt-4.1-mini", more = {} }: Call): Step => ({ id, parent, name: `chat ${model}`, at, end: at + 50, failed, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": model,
    ...(shown === null ? {} : { "gen_ai.input.messages": J(shown) }), ...(system ? { "gen_ai.system_instructions": J([{ type: "text", content: system }]) } : {}), ...(failed ? {} : { "gen_ai.response.finish_reasons": [finish ?? (asks ? "tool_calls" : "stop")] }),
    ...(says === undefined && !asks ? {} : { "gen_ai.output.messages": J([{ role: "assistant", parts: [...(says ? [{ type: "text", content: says }] : []), ...(asks ? [lookup] : [])] }]) }), ...more } });
  const tool: Step = { id: "f", parent: "a", name: "execute_tool lookup_order", at: 70, end: 90, values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.result": "paid" } };
  const web: Step = { id: "e", name: "POST /chat", at: 0, end: 900, values: { "http.request.method": "POST" } };
  const user = (content: string) => [{ role: "user", parts: [{ type: "text", content }] }];
  const held = (steps: Step[], ending: string) => { const seen = run(steps); expect(seen.ending).toBe(ending as never); for (const rule of [never, lacks("cannot")]) expect(evaluateRule(rule, seen).status).toBe("inconclusive"); };
  const fine = (steps: Step[]) => expect(run(steps).ending).toBe("finished");

  test("does not answer for an agent that stopped at a request for a tool", () => {
    for (const steps of [[], [tool]]) {
      held([agent(), chat("b", 10, { asks: true }), ...steps, chat("d", 110, { shown: user(`Write a title for: ${QUESTION}`), says: "Refund of order 4471", model: OTHER })], "unanswered");
      held([agent(), chat("b", 10, { asks: true }), ...steps, chat("d", 110, { system: "Write a title of three words.", says: "Refund of order 4471", model: OTHER })], "unanswered");
    }
  });
  test("does not answer for it either when it only looks like going on", () => {
    const title = { says: "Refund of order 4471", model: OTHER }, returned = (value: string): Step => ({ ...tool, values: { ...tool.values, "gen_ai.tool.call.result": value } }), ask = chat("b", 10, { asks: true });
    held([web, agent(undefined, "a", { parent: "e", end: 100 }), ask, tool, chat("d", 110, { ...title, parent: "e", shown: user(`Write a title for: ${QUESTION}`) })], "unanswered");
    held([agent(), ask, tool, chat("d", 110, { ...title, shown: [...user(QUESTION), ...user("Write a title for this conversation.")] })], "unanswered");
    for (const value of ["4", "ok", "4471", "Refund"]) held([agent(), ask, returned(value), chat("d", 110, { ...title, shown: user(`Write a title to book: ${QUESTION}`) })], "unanswered");
    const search = J([{ role: "assistant", parts: [{ ...lookup, name: "search" }] }]);
    held([agent(), chat("b", 10, { asks: true, more: { "gen_ai.output.messages": search } }), chat("d", 110, { ...title, shown: user("Write a title for: search flights") })], "unanswered");
    for (const choice of ["auto", { type: "auto" }, { type: "none" }]) held([agent(), chat("b", 10, { asks: true, more: { "llm.invocation_parameters": J({ tool_choice: choice }) } }), chat("d", 110, { ...title, shown: user("Write a title.") })], "unanswered");
  });
  test("goes on when its own prompt holds something that the tool found", () => {
    const rows = { ...tool, values: { ...tool.values, "gen_ai.tool.call.result": J({ rows: [{ topic: "Refunds", rule: "within five days" }] }) } };
    fine([agent(), chat("b", 10, { asks: true }), rows, chat("d", 110, { shown: user("Use these notes. Refunds: within five days. Answer the customer."), says: ANSWER })]);
  });
  test("with a prompt of its own stays in doubt while nobody recorded the reply", () => {
    const notes = chat("d", 110, { shown: user("Write the answer from the notes of the team."), says: ANSWER });
    held([agent(), chat("b", 10, { asks: true }), tool, notes], "unanswered");
    fine([agent(ANSWER), chat("b", 10, { asks: true }), tool, notes]);
  });
  test("is not one that goes on with the result of the tool", () => {
    const first = user(QUESTION)[0];
    for (const shown of [[first, { role: "assistant", parts: [lookup] }, { role: "tool", parts: [result] }], [{ role: "tool", parts: [result] }], user("lookup_order says: paid. Answer the customer."), user(QUESTION), null]) fine([agent(), chat("b", 10, { asks: true }), tool, chat("d", 110, { shown, says: ANSWER })]);
    fine([agent(), chat("b", 10, { asks: true, shown: null }), tool, chat("d", 110, { shown: null })]);
  });
  test("is not a worker that a router chose with a forced tool", () => {
    const more = { "llm.invocation_parameters": J({ tool_choice: { type: "function", function: { name: "lookup_order" } } }) };
    expect(run([agent(), chat("b", 10, { asks: true, more }), chat("d", 110, { system: "You handle refunds.", says: ANSWER })]).ending).toBe("finished");
  });
  test("does not make up for a failed call because nobody recorded what they were shown", () => {
    held([agent(SORRY), chat("b", 10, { failed: true, shown: null }), chat("d", 70, { shown: null, says: "Refund of order 4471" })], "modelFailed");
    held([agent(SORRY), chat("b", 10, { failed: true, shown: null }), chat("d", 70, { shown: null, model: OTHER })], "modelFailed");
    const unrecorded = run([agent(SORRY), chat("b", 10, { failed: true, shown: null, system: "You handle refunds." }), chat("d", 70, { shown: null, system: "Write a title." })]);
    expect([unrecorded.ending, evaluateRule(lacks("cannot"), unrecorded).status]).toEqual(["modelFailed", "inconclusive"]);
    held([agent(), chat("b", 10, { failed: true, system: "You handle refunds." }), chat("d", 70, { system: "Write a title.", says: "Refund of order 4471" })], "modelFailed");
    held([agent(SORRY), chat("b", 10, { failed: true, system: "You handle refunds." }), chat("d", 70, { system: "Write a title of three words.", says: "Refund of order 4471" })], "modelFailed");
  });
  test("with a wording of its own does not make up for a failed one while nobody recorded the reply", () => {
    const failed = chat("b", 10, { failed: true }), title = (parent?: string) => chat("d", 110, { parent, shown: user(`Write a title for: ${QUESTION}`), says: "Refund of order 4471", model: OTHER });
    held([agent(), failed, title()], "modelFailed");
    held([web, agent(undefined, "a", { parent: "e", end: 100 }), failed, title("e")], "modelFailed");
    const before = [{ role: "user", parts: [{ type: "text", content: "Hello" }] }, { role: "assistant", parts: [{ type: "text", content: "Hi, how can I help?" }] }];
    fine([agent(), chat("b", 10, { failed: true, shown: [...before, ...user(QUESTION)] }), chat("d", 110, { says: ANSWER, model: OTHER })]);
    fine([agent(), failed, chat("d", 110, { asks: true, shown: user("Find the order first.") }), { ...tool, at: 170, end: 180 }, chat("g", 190, { shown: [{ role: "tool", parts: [result] }], says: ANSWER })]);
    const told = (role: string) => [{ role, parts: [{ type: "text", content: "You handle refunds." }] }, ...user(QUESTION)];
    fine([agent(), chat("b", 10, { failed: true, shown: told("developer") }), chat("d", 110, { shown: told("system"), says: ANSWER, model: OTHER })]);
    fine([agent(), chat("b", 10, { failed: true, system: "You handle refunds. It is 2026-12-23 14:06:10." }), chat("d", 110, { system: "You handle refunds. It is 2026-12-23 14:06:12.", says: ANSWER })]);
  });
  test("inside a tool may fail when the agent goes on with what the tool said", () => {
    const inside = chat("g", 72, { parent: "f", failed: true, shown: user("Summarise this page.") }), next = chat("d", 130, { shown: [...user(QUESTION), { role: "assistant", parts: [lookup] }, { role: "tool", parts: [{ ...result, response: "error: unavailable" }] }], says: ANSWER });
    for (const failed of [false, true]) fine([agent(), chat("b", 10, { asks: true }), { ...tool, end: 125, failed }, inside, next]);
    held([agent(), chat("b", 10, { asks: true }), { ...tool, end: 125 }, inside, chat("d", 130, { shown: user("Write a title."), says: "Refund of order 4471" })], "unanswered");
  });
  test("is read whatever a tool returned", () => {
    const deep = "[".repeat(15_000) + "]".repeat(15_000), shown = [...user(QUESTION), { role: "assistant", parts: [lookup] }, { role: "tool", parts: [result] }];
    fine([agent(), chat("b", 10, { asks: true }), { ...tool, values: { ...tool.values, "gen_ai.tool.call.result": deep } }, chat("d", 110, { shown, says: ANSWER })]);
  });
  test("whose attributes cannot be read is no reason to give up on the run", () => {
    const step = (id: string, failed: boolean, at: number) => ({ id, type: "LLM_GENERATION", failed, started: at, ended: at + 5, above: [], attributes: failed ? null : { "gen_ai.input.messages": J(user(QUESTION)) }, input: null, output: null, events: [], lossy: false });
    expect(runEnding({ steps: [step("b", true, 1), step("d", false, 10)], agents: new Set(), reply: { value: null, spanId: null, holder: null, unrecorded: true } })).toBe("finished");
  });
  test("is not a call that was tried again", () => {
    fine([agent(ANSWER), chat("b", 10, { failed: true, shown: null }), chat("d", 70, { shown: null })]);
    fine([agent(ANSWER), chat("b", 10, { failed: true, shown: null }), chat("d", 70, { shown: null, says: ANSWER, model: OTHER })]);
    fine([agent(`<p>${ANSWER}</p>`), chat("b", 10, { failed: true, system: "You handle refunds." }), chat("d", 70, { system: "You handle refunds.", says: `**${ANSWER}**` })]);
  });

  const two = (second: Call) => [web, agent("This is about billing.", "a", { parent: "e", at: 5, end: 100 }), chat("b", 10, { says: "This is about billing." }), agent(undefined, "c", { parent: "e", at: 105, end: 800 }), chat("d", 110, { parent: "c", ...second })];
  test("may belong to a second agent, whose reply nobody recorded", () => {
    const seen = run(two({ says: ANSWER }));
    expect(seen.output.value).toBeNull();
    expect(evaluateRule(lacks("refunded"), seen).status).toBe("inconclusive");
    expect(evaluateRule(never, seen).status).toBe("pass");
    held(two({ says: "Order 4471 was paid on the", finish: "length" }), "cutOff");
    expect(run(two({ asks: true })).ending).toBe("unanswered");
  });
  test("of a second agent does not make up for the first", () => {
    const steps = two({ says: "Refund of order 4471", system: "Write a title." });
    steps[1] = agent(SORRY, "a", { parent: "e", at: 5, end: 100 }); steps[2] = chat("b", 10, { failed: true });
    expect(run(steps).ending).toBe("modelFailed");
  });
  test("leaves the reply alone when a second agent was asked something else", () => {
    expect(run(two({ says: "Billing", shown: user("Write a title for: This is about billing.") }))).toMatchObject({ ending: "finished", output: { value: "This is about billing." } });
  });
});
