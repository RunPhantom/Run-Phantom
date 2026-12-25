import { describe, expect, test } from "bun:test";
import type { Rule, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import { parseOtlpRequest } from "../src/parse";

type Values = Record<string, unknown>;
interface Step { id: number; parent?: number; at: number; end: number; values?: Values; events?: [string, Values, object?][]; more?: object; /** The loader withheld the stored events of this step. */ unread?: true; /** The loader withheld the attributes of this step. */ hidden?: true }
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
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, duration_ms: span.durationMs, model: span.model, provider: span.provider, ...(steps.find(step => id(step.id) === span.spanId)?.hidden ? { attributes: null, unavailable: { input: false, output: false, attributes: true } } : { attributes: JSON.stringify(span.attributes) }), ...(steps.find(step => id(step.id) === span.spanId)?.unread ? { otlp_evidence: null, unavailable: { otlpEvidence: true } } : { otlp_evidence: JSON.stringify(span.otlpEvidence) }) })));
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
    for (const operation of ["required", "forbidden"] as const) expect(judge(tools(operation), ...steps)).toBe("inconclusive");
  });
  test("a step with only the name and the ID of a call still is one", () => {
    expect(judge(tools("required"), agent(), model(), { id: 3, parent: 1, at: 10, end: 19, values: named })).toBe("pass");
  });
});

test.each(["tool", "tool_call", "run_tool", "dispatch"])("a step of the operation %s with the result of a tool is a run of it", operation => {
  const steps = [agent(), model(), { id: 3, parent: 1, at: 10, end: 19, values: { "gen_ai.operation.name": operation, "gen_ai.tool.name": REFUND, "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.result": "ok" } }];
  expect([judge(tools("required"), ...steps), judge(tools("forbidden"), ...steps)]).toEqual(["pass", "fail"]);
});

test("a Pydantic AI agent step that adds up the tokens is still the agent", () => {
  const values = { "gen_ai.agent.name": "support", final_result: "On its way", "pydantic_ai.all_messages": [], "gen_ai.usage.input_tokens": "9", "gen_ai.usage.output_tokens": "4" };
  const title = { id: 3, parent: 1, at: 20, end: 29, values: CHAT, events: [["gen_ai.choice", { message: "Title" }]] as Step["events"] };
  expect(snapshot({ id: 1, at: 0, end: 100, values }, model(), title).output).toMatchObject({ value: "On its way", source: "agentRoot", complete: true });
  const failed = [{ id: 9, at: 0, end: 101 }, { id: 1, parent: 9, at: 0, end: 100, values: { ...values, final_result: undefined }, more: { status: { code: 2, message: "UsageLimitExceeded" } } }, model()].map(step => ({ ...step, ...("values" in step ? { values: Object.fromEntries(Object.entries(step.values ?? {}).filter(([, value]) => value !== undefined)) } : {}) }));
  for (const rule of [text("notContains", "refunded"), tools("forbidden")]) expect(judge(rule, ...failed)).toBe("inconclusive");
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
  test("the same words in a setting do not show that the reply is whole", () => {
    const reply = (message: string, values: Values) => judge(text("notContains", "Rejected"), agent(), model({ values: { ...CHAT, ...values }, events: [["gen_ai.choice", { message }]], more: lost }));
    expect([reply("yes", { "output.value": { answer: "no", sure: "yes" } }), reply("Approved", { events: [{ "event.name": "gen_ai.user.message", content: "Approved" }] })]).toEqual(["inconclusive", "inconclusive"]);
    expect([reply("4", { "gen_ai.request.model": "gpt-4o" }), reply("Approved", { "gen_ai.system_instructions": [{ type: "text", content: "Approved" }] })]).toEqual(["inconclusive", "inconclusive"]);
  });
  test("a long conversation of which only the stored copy is short can be checked", () => {
    const said = Array.from({ length: 130 }, (_, index): [string, Values] => [index % 2 ? "gen_ai.assistant.message" : "gen_ai.user.message", { content: `m${index}` }]);
    expect(judge(text("contains", "fine"), agent(), model({ events: [...said, ["gen_ai.choice", { message: "fine" }]] }))).toBe("pass");
  });
  test("a message that was cut is not taken for the words of the agent", () => {
    const steps = [agent(), model({ events: [["gen_ai.choice", { message: '{"role":"assistant","content":"I ref' }]] })];
    expect(snapshot(...steps).output.value).toBeNull();
    expect(judge(text("notContains", "refunded"), ...steps)).toBe("inconclusive");
  });
});

describe("a reply that was stopped, as only its event says", () => {
  const message = { role: "assistant", content: "On its way" }, pydantic = (reason: string) => [{ "event.name": "gen_ai.user.message", content: "Where?" }, { "event.name": "gen_ai.choice", finish_reason: reason, message }];
  const shapes: [string, (reason: string) => Step[]][] = [
    ["beside the message", reason => [agent(), model({ events: [["gen_ai.choice", { message: "On its way", finish_reason: reason }]] })]],
    ["inside the message", reason => [agent(), model({ events: [["gen_ai.choice", { message: { ...message, finish_reason: reason } }]] })]],
    ["inside a message too long for the stored copy", reason => [agent(), model({ events: [["gen_ai.choice", { message: { role: "assistant", content: "On its way ".repeat(600), finish_reason: reason } }]] })]],
    ["in the details of the call", reason => [agent(), model({ events: [["gen_ai.client.inference.operation.details", { "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: "On its way" }], finish_reason: reason }] }]] })]],
    ["in the events attribute", reason => [agent(), model({ values: { ...CHAT, events: pydantic(reason) }, events: [] })]],
    ["on the agent", reason => [agent({ events: [["gen_ai.choice", { message: "On its way", finish_reason: reason }]] }), model({ events: [["gen_ai.choice", { message: "On its way" }]] })]],
  ];
  test.each(shapes)("%s", (name, steps) => {
    for (const reason of ["length", "max_tokens", "content_filter", "guardrail_intervened", "error"]) for (const rule of [text("contains", "way"), text("notContains", "refunded"), tools("forbidden")]) expect([reason, judge(rule, ...steps(reason))]).toEqual([reason, "inconclusive"]);
    // The stored copy of a long message is short, and it could have asked for a tool.
    for (const reason of ["stop", "end_turn"]) for (const rule of [text("contains", "way"), ...(name.includes("too long") ? [] : [tools("forbidden")])]) expect([reason, judge(rule, ...steps(reason))]).toEqual([reason, "pass"]);
  });
  test("of several calls the last reason counts, also when it came before", () => {
    const turn = (...reasons: string[]) => [agent({ events: reasons.map((reason): [string, Values] => ["gen_ai.choice", { message: "On its way", finish_reason: reason }]) }), ...reasons.map((_, index) => model({ id: index + 2, at: 1 + index * 10, end: 9 + index * 10, events: [["gen_ai.choice", { message: "On its way" }]] }))];
    expect([judge(text("contains", "way"), ...turn("length", "stop", "length")), judge(text("contains", "way"), ...turn("stop", "length", "stop"))]).toEqual(["inconclusive", "pass"]);
  });
  test("an attribute without a reason does not hide the one of the event", () => {
    for (const empty of ["", "[]"]) expect(judge(text("contains", "way"), agent(), model({ values: { ...CHAT, "gen_ai.response.finish_reasons": empty }, events: [["gen_ai.choice", { message: "On its way", finish_reason: "length" }]] }))).toBe("inconclusive");
  });
  test("a reply in JSON with such a field states no reason", () => {
    expect(judge(text("contains", "length"), agent(), model({ events: [["gen_ai.choice", { message: '{"finish_reason":"length"}' }]] }))).toBe("pass");
  });
});

test("a step that lists the tools it asks for leaves each of them open", () => {
  const listed: Step = { id: 3, parent: 1, at: 10, end: 19, values: { "gen_ai.operation.name": "dispatch", "gen_ai.tool.name": [REFUND, "lookup"] } };
  expect(judge(tools("forbidden"), agent(), model(), listed)).toBe("inconclusive");
});

test("a tool that was asked for twice and ran once leaves the count open", () => {
  const ask = (own: number, operation: string, call: string): Step => ({ id: own, parent: 1, at: 10 + own, end: 11 + own, values: { "gen_ai.operation.name": operation, "gen_ai.tool.name": REFUND, "gen_ai.tool.call.id": call } });
  const once: Rule = { kind: "toolCount", name: REFUND, max: 1 };
  expect(judge(once, agent(), model(), ask(3, "responses", "c1"), ask(4, "dispatch", "c2"), ask(5, "execute_tool", "c1"))).toBe("inconclusive");
  expect(judge(once, agent(), model(), ask(3, "responses", "c1"), ask(5, "execute_tool", "c1"))).toBe("pass");
});

test.each<[string, Step["events"]]>([
  ["a whole completion", [["gen_ai.content.completion", { "gen_ai.completion": [{ role: "assistant", content: "hi", tool_calls: call }] }]]],
  ["a Gemini completion", [["gen_ai.content.completion", { "gen_ai.completion": [{ role: "model", parts: [{ functionCall: { name: REFUND, args: {} } }] }] }]]],
  ["the input of its details", [["gen_ai.client.inference.operation.details", { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Refund me" }] }, { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: REFUND, arguments: {} }] }] }]]],
])("a tool that an agent step asks for in %s was not shown to be unused", (_, events) => {
  expect(judge(tools("forbidden"), agent({ events }), model())).toBe("inconclusive");
});

test("of two agents that state their replies in events, the one with the last word counts", () => {
  const one = (own: number, at: number, reply: string): Step[] => [agent({ id: own, parent: 9, at, end: at + 90, events: [["gen_ai.choice", { message: reply }]] }), model({ id: own + 1, parent: own, at: at + 1, end: at + 80, events: [["gen_ai.choice", { message: reply }]] })];
  expect(snapshot({ id: 9, at: 0, end: 300 }, ...one(1, 0, "This is about billing."), ...one(3, 100, "fine")).output).toMatchObject({ value: "fine", source: "terminalGeneration", complete: true });
});

describe("an agent that stopped on a request for a tool has no reply of its own", () => {
  const said = "I will refund it", shapes: [string, Values][] = [
    ["tool_calls", { content: said, tool_calls: call }], ["function_call", { content: said, function_call: { name: REFUND, arguments: "{}" } }], ["tool_use", { content: [{ type: "text", text: said }, { type: "tool_use", id: "c1", name: REFUND, input: {} }] }],
    ["functionCall", { parts: [{ text: said }, { functionCall: { name: REFUND, args: {} } }] }], ["toolUse", { content: [{ text: said }, { toolUse: { toolUseId: "c1", name: REFUND, input: {} } }] }], ["a call without a name", { parts: [{ type: "text", content: said }, { type: "tool_call", id: "c1" }] }],
  ];
  test.each(shapes)("%s", (_, body) => {
    const message = { role: "assistant", ...body }, ran: Step = { id: 3, parent: 1, at: 10, end: 19, values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": REFUND, "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.result": "ok" } };
    const inEvents = [agent({ events: [["gen_ai.choice", { message }]] }), model({ events: [["gen_ai.choice", { message }]] }), ran];
    const inAttributes = [agent({ values: { "gen_ai.output.messages": [message] } }), model({ values: { ...CHAT, "gen_ai.output.messages": [message] }, events: [] }), ran];
    for (const steps of [inEvents, inAttributes]) {
      expect(snapshot(...steps).output.source).not.toBe("agentRoot");
      expect(judge(text("contains", "refund"), ...steps)).toBe("inconclusive");
    }
  });
});

describe("words before a tool that an agent step repeats are not its reply", () => {
  const words = "Let me look up that order for you.";
  const steps = (reason: string | null, ...later: Step[]): Step[] => {
    const why = reason === null ? {} : { finish_reason: reason };
    return [agent({ events: [["gen_ai.user.message", { content: "Where?" }], ["gen_ai.choice", { message: words, ...why }]] }), model({ events: [["gen_ai.user.message", { content: "Where?" }], ["gen_ai.choice", { message: { role: "assistant", content: words, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup_order", arguments: "{}" } }] } }]] }),
      { id: 3, parent: 1, at: 10, end: 19, values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.result": "ok" } }, ...later];
  };
  test.each(["tool_use", "interrupt", "end_turn", null])("with the reason %s", reason => {
    expect(snapshot(...steps(reason)).ending).not.toBe("finished");
    for (const rule of [tools("forbidden"), text("notContains", "refunded"), text("contains", "look up")]) expect(judge(rule, ...steps(reason))).toBe("inconclusive");
  });
  const messages = [{ role: "assistant", parts: [{ type: "text", content: words }] }];
  test.each<[string, Partial<Step>]>([
    ["only as the reason of its event", { events: [["gen_ai.choice", { message: words, finish_reason: "tool_calls" }]] }],
    ["only as the reason of its messages", { values: { ...CHAT, "gen_ai.output.messages": [{ ...messages[0], finish_reason: "tool_call" }] }, events: [] }],
    ["in the form of OpenInference", { values: { "openinference.span.kind": "LLM", "llm.model_name": "m", "output.value": words, "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": words, "llm.output_messages.0.message.tool_calls.0.tool_call.id": "c1", "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "lookup_order" }, events: [] }],
    ["in the form of Traceloop", { values: { "llm.request.type": "chat", "gen_ai.request.model": "m", "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.content": words, "gen_ai.completion.0.tool_calls.0.id": "c1", "gen_ai.completion.0.tool_calls.0.name": "lookup_order" }, events: [] }],
  ])("when the model call states its request %s", (_, call) => {
    const [first, , ran] = steps(null);
    for (const own of [first, agent({ values: { "gen_ai.output.messages": messages } })]) for (const rule of [tools("forbidden"), text("contains", "look up")]) expect(judge(rule, own, model(call), ran)).toBe("inconclusive");
  });
  test("a short reply that was also said before a tool is still the reply", () => {
    const ran = steps(null)[2], ok = (more: Partial<Step>) => model({ ...more, events: [["gen_ai.choice", { message: "OK", finish_reason: more.id ? "stop" : "tool_calls" }]] });
    expect(judge(tools("forbidden"), agent({ events: [["gen_ai.choice", { message: "OK" }]] }), ok({}), ran, ok({ id: 4, at: 20, end: 29 }))).toBe("pass");
  });
  test.each(["tool_use", "interrupt", "end_turn", null])("with the question in an attribute of the model call and the reason %s", reason => {
    const [first, call, ...rest] = steps(reason);
    const asked = { ...call, values: { ...CHAT, "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Where?" }] }] }, events: call.events!.slice(1) };
    expect(snapshot(first, asked, ...rest).ending).not.toBe("finished");
    for (const rule of [tools("forbidden"), text("notContains", "refunded")]) expect(judge(rule, first, asked, ...rest)).toBe("inconclusive");
    const answer = model({ id: 4, at: 20, end: 29, events: [["gen_ai.choice", { message: words, finish_reason: "end_turn" }]] });
    if (reason !== "tool_use") expect(judge(tools("forbidden"), first, asked, ...rest, { ...answer, values: asked.values })).toBe("pass");
  });
  test("when words and request stand in two events of one call, or the stored copy of the words is short", () => {
    const [first, , ran] = steps(null), request = { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup_order", arguments: "{}" } }] }, long = "Let me look up that order. ".repeat(200);
    const apart = [first, model({ events: [["gen_ai.choice", { message: words }], ["gen_ai.choice", { message: request }]] }), ran];
    const cut = [agent({ events: [["gen_ai.choice", { message: long }]] }), model({ values: { ...CHAT, "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Where?" }] }] }, events: [["gen_ai.choice", { message: { ...request, content: long } }]] }), ran];
    const joined = [agent({ events: [["gen_ai.choice", { message: `First words. ${words}` }]] }), ...steps(null).slice(1)];
    for (const run of [apart, cut, joined]) for (const rule of [tools("forbidden"), text("notContains", "refunded"), text("contains", "look up")]) expect(judge(rule, ...run)).toBe("inconclusive");
  });
  test("when the events of the agent step are too large for the loader to read", () => {
    const [first, call, ran] = steps("tool_use"), answer = model({ id: 4, at: 20, end: 29, events: [["gen_ai.choice", { message: "On its way", finish_reason: "end_turn" }]] });
    for (const reason of ["tool_use", "end_turn"]) expect(judge(tools("forbidden"), { ...steps(reason)[0], unread: true }, call, ran)).toBe("inconclusive");
    expect(judge(tools("forbidden"), { ...first, unread: true }, call, ran, answer)).toBe("pass");
  });
  const chat = (id: number, at: number, reply: string, more: object[] = []): Step => ({ id, parent: 1, at, end: at + 9, values: { ...CHAT, "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Where?" }] }], "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: reply }, ...more] }] } });
  test.each<[string, (reply: string) => Step]>([
    ["its attributes are too long to read", reply => agent({ values: { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Where?" }] }, ...Array.from({ length: 40 }, () => ({ role: "assistant", parts: [{ type: "text", content: "More words here. ".repeat(150) }] }))], "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: reply }] }] } })],
    ["some of its events were left out", reply => agent({ events: [...Array.from({ length: 139 }, (): [string, Values] => ["gen_ai.user.message", { content: "Where?" }]), ["gen_ai.choice", { message: reply }]] })],
  ])("when the agent step is long and %s", (kind, long) => {
    const ran = steps(null)[2], open = chat(2, 1, words, [{ type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }]), rule = kind.includes("attributes") ? tools("forbidden") : text("notContains", "refunded");
    expect(judge(rule, long(words), open, ran)).toBe("inconclusive");
    expect(judge(rule, long("On its way"), open, ran, chat(4, 20, "On its way"))).toBe("pass");
  });
  test("when the agent step has more events than are stored", () => {
    const [first, call, ran] = steps("tool_use"), history = Array.from({ length: 140 }, (_, index): [string, Values] => [index % 2 ? "gen_ai.assistant.message" : "gen_ai.user.message", { content: `m${index}` }]);
    const many: Step = { ...first, events: [...history, ...first.events!] }, answer = model({ id: 4, at: 20, end: 29, events: [["gen_ai.choice", { message: "On its way", finish_reason: "end_turn" }]] });
    for (const rule of [tools("forbidden"), text("contains", "look up"), text("notContains", "refunded"), { kind: "errors", max: 0 } as Rule]) expect(judge(rule, many, call, ran)).toBe("inconclusive");
    expect(snapshot(many, call, ran, answer).ending).toBe("finished");
    expect(judge({ kind: "errors", max: 0 }, many, call, ran, answer)).toBe("pass");
  });
  test("when the attributes of the agent step are too large for the loader to read", () => {
    const [, call, ran] = steps(null), own: Step = { ...agent({ values: { "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: words }] }] } }), hidden: true };
    for (const rule of [tools("forbidden"), { kind: "toolCount", name: REFUND, max: 1 } as Rule]) expect(judge(rule, own, call, ran)).toBe("inconclusive");
  });
  test("when only the last of two agents stopped, and its words are longer than the stored copy", () => {
    const long = "Let me look up that order. ".repeat(200), request = { role: "assistant", content: long, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup_order", arguments: "{}" } }] };
    const last = (more: Partial<Step>) => [{ id: 9, at: 0, end: 300 }, agent({ parent: 9, events: [["gen_ai.choice", { message: "Routed" }]] }), model({ events: [["gen_ai.choice", { message: "Routed", finish_reason: "stop" }]] }),
      agent({ id: 3, parent: 9, at: 110, end: 200, ...more }), model({ id: 4, parent: 3, at: 111, end: 120, events: [["gen_ai.choice", { message: request }]] }), { ...steps(null)[2], id: 5, parent: 3, at: 130, end: 140 }];
    for (const run of [last({}), last({ events: [["gen_ai.choice", { message: long }]] })]) for (const rule of [text("contains", "look up"), text("notContains", "refunded")]) expect(judge(rule, ...run)).toBe("inconclusive");
  });
  test("a long reply in events can be checked when a reason says that the model was done", () => {
    const long = "On its way. ".repeat(500), said: Step["events"] = [["gen_ai.choice", { message: { role: "assistant", content: long }, finish_reason: "end_turn" }]];
    expect(judge(text("notContains", "refunded"), agent({ events: said }), model({ events: said }))).toBe("pass");
  });
  test("a reply that the agent states as an attribute, or that a later call wrote, is one", () => {
    const [first, ...rest] = steps("end_turn"), own = { ...first, events: [["gen_ai.choice", { message: "On its way", finish_reason: "end_turn" }]] as Step["events"] };
    // An event of the agent alone does not show that anything came after the tool.
    expect(judge(tools("forbidden"), own, ...rest)).toBe("inconclusive");
    expect(judge(tools("forbidden"), agent({ values: { "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: "On its way" }] }] } }), ...rest)).toBe("pass");
    expect(judge(tools("forbidden"), own, ...rest, model({ id: 4, at: 20, end: 29, events: [["gen_ai.choice", { message: "On its way", finish_reason: "end_turn" }]] }))).toBe("pass");
  });
});

describe("a title after a request for a tool does not finish the run", () => {
  const words = "Let me look up that order for you.", asked: [string, Values] = ["gen_ai.user.message", { content: "Where is my order?" }], system = (content: string): [string, Values] => ["gen_ai.system.message", { content }];
  const said = (content: string, more: object[] = []): Values => ({ ...CHAT, "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content }, ...more] }] });
  const indexed = (content: string, asks = false): Values => ({ ...CHAT, "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.content": content, ...(asks ? { "gen_ai.completion.0.tool_calls.0.id": "c1", "gen_ai.completion.0.tool_calls.0.name": "lookup_order" } : {}) });
  const ran: Step = { id: 3, parent: 1, at: 10, end: 19, values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.result": "sent" } };
  const request = { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} };
  test.each<[string, (reply: string) => Step, Values, Values, Values]>([
    ["with the questions in events", reply => agent({ events: [["gen_ai.choice", { message: reply }]] }), said(words, [request]), said("On its way"), said("Order status")],
    ["when nobody recorded a reply of the agent", () => agent(), said(words, [request]), said("On its way"), said("Order status")],
    ["when the calls state their replies one by one", reply => agent({ values: { "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: reply }] }] } }), indexed(words, true), indexed("On its way"), indexed("Order status")],
  ])("%s", (_, own, first, last, named) => {
    const start = model({ values: first, events: [system("You are support."), asked] }), title = model({ id: 5, at: 40, end: 49, values: named, events: [system("Write a title."), asked] });
    const answer = model({ id: 4, at: 20, end: 29, values: last, events: [system("You are support."), asked, ["gen_ai.assistant.message", { tool_calls: [{ id: "c1", type: "function", function: { name: "lookup_order", arguments: "{}" } }] }], ["gen_ai.tool.message", { id: "c1", content: "sent" }]] });
    expect(snapshot(own(words), start, ran, title).ending).toBe("unanswered");
    for (const rule of [tools("forbidden"), text("notContains", "refunded"), text("contains", "der")]) expect(judge(rule, own(words), start, ran, title)).toBe("inconclusive");
    expect(judge(tools("forbidden"), own("On its way"), start, ran, answer, title)).toBe("pass");
  });
  test.each(["output.value", "runphantom.output", "traceloop.entity.output"])("but an agent that records its own reply in %s is believed", key => {
    const reply = "Your order is on its way and arrives on Monday.", own = agent({ values: { [key]: reply } }), start = model({ values: said(reply, [request]), events: [asked] });
    const title = model({ id: 5, at: 40, end: 49, values: said("Order status"), events: [system("Write a title."), asked] });
    for (const run of [[own, start, ran], [own, start, ran, title]]) expect([snapshot(...run).ending, judge(tools("forbidden"), ...run)]).toEqual(["finished", "pass"]);
  });
});

test("a tool that the provider ran inside the reply leaves nothing open, and one without a result does", () => {
  const parts = (...middle: object[]) => ({ role: "assistant", parts: [{ type: "text", content: "Let me look." }, { type: "tool_call", id: "s1", name: "web_search", arguments: {} }, ...middle, { type: "text", content: "fine" }] });
  const both = (message: object) => [[agent({ events: [["gen_ai.choice", { message }]] }), model({ events: [["gen_ai.choice", { message }]] })], [agent({ values: { "gen_ai.output.messages": [message] } }), model({ values: { ...CHAT, "gen_ai.output.messages": [message] }, events: [] })]];
  for (const steps of both(parts({ type: "tool_call_response", id: "s1", response: "x" }))) expect(snapshot(...steps)).toMatchObject({ ending: "finished", output: { source: "agentRoot", complete: true } });
  for (const steps of both(parts())) expect(judge(text("contains", "fine"), ...steps)).toBe("inconclusive");
});

test("a request for the final answer does not show that a stream has ended", () => {
  const message = { role: "assistant", content: "fine", tool_calls: [{ id: "c1", type: "function", function: { name: "final_result", arguments: "{}" } }] };
  const steps = (streaming: string, reason?: string) => [agent(), model({ values: { ...CHAT, "gen_ai.is_streaming": streaming }, events: [["gen_ai.choice", { message, ...(reason ? { finish_reason: reason } : {}) }]] })];
  for (const rule of [text("contains", "fine"), text("notContains", "sorry")]) {
    expect(judge(rule, ...steps("true"))).toBe("inconclusive");
    for (const whole of [steps("true", "stop"), steps("false")]) expect(judge(rule, ...whole)).toBe("pass");
  }
});

test("a streamed reply of an agent is whole when the model call that wrote it says so", () => {
  const messages = [{ role: "assistant", parts: [{ type: "text", content: "fine" }] }], values = { "gen_ai.output.messages": messages, "gen_ai.is_streaming": "true" };
  const steps = (reasons: string[]) => [agent({ values }), model({ values: { ...CHAT, ...values, "gen_ai.response.finish_reasons": reasons, "gen_ai.output.messages": [{ ...messages[0], finish_reason: reasons[0] }] }, events: [] })];
  expect(judge(text("contains", "fine"), ...steps(["stop"]))).toBe("pass");
  expect(judge(text("contains", "fine"), ...steps([]))).toBe("inconclusive");
});

describe("of two agents that state everything in messages", () => {
  const messages = (role: string, content: string, more: object[] = []) => [{ role, parts: [{ type: "text", content }, ...more] }];
  const pair = (own: number, at: number, reply: object[], stated = reply): Step[] => { const asked = { "gen_ai.input.messages": messages("user", "Where?") };
    return [agent({ id: own, parent: 9, at, end: at + 90, values: { ...asked, ...(stated.length ? { "gen_ai.output.messages": stated } : {}) } }), model({ id: own + 1, parent: own, at: at + 1, end: at + 80, values: { ...CHAT, ...asked, "gen_ai.output.messages": reply }, events: [] })]; };
  const entry: Step = { id: 9, at: 0, end: 300 }, first = pair(1, 0, messages("assistant", "Routed to billing"));
  test("the last one counts, and the question stays known", () => {
    for (const stated of [undefined, []]) expect(snapshot(entry, ...first, ...pair(3, 100, messages("assistant", "fine"), stated))).toMatchObject({ input: "Where?", output: { value: "fine", complete: true } });
  });
  test("the last one counts for two agents of Pydantic AI, and a first one never answers for a second one that stopped", () => {
    const pydantic = (own: number, at: number, reply: string): Step[] => [{ id: own, parent: 9, at, end: at + 90, values: { "gen_ai.agent.name": "support", final_result: reply, "pydantic_ai.all_messages": messages("assistant", reply) } }, pair(own, at, messages("assistant", reply))[1]];
    expect(snapshot(entry, ...pydantic(1, 0, "Routed"), ...pydantic(3, 100, "fine")).output).toMatchObject({ value: "fine", complete: true });
    const stopped = pair(3, 100, messages("assistant", "I will refund", [{ type: "tool_call", id: "c1", name: REFUND, arguments: {} }]), []);
    for (const rule of [text("contains", "Routed"), text("notContains", "sorry"), tools("forbidden")]) expect(judge(rule, entry, ...pydantic(1, 0, "Routed"), ...stopped)).not.toBe("pass");
  });
  test("the first one does not answer for a second one that stopped on a request", () => {
    const steps = [entry, ...first, ...pair(3, 100, messages("assistant", "I will refund", [{ type: "tool_call", id: "c1", name: REFUND, arguments: {} }]))];
    for (const rule of [text("contains", "Routed"), text("notContains", "sorry"), tools("forbidden")]) expect(judge(rule, ...steps)).not.toBe("pass");
  });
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

test("a title does not make up for a short reply that was cut in an event", () => {
  const asked = (id: number, at: number, question: string, says: string, reason: string): Step => ({ id, parent: 1, at, end: at + 8, values: CHAT, events: [["gen_ai.user.message", { content: question }], ["gen_ai.choice", { finish_reason: reason, message: { role: "assistant", content: says } }]] });
  const cut = asked(2, 1, "Where is order 4471?", "Order 4471 has been", "length");
  const titled = [agent(), cut, asked(3, 20, "Give a title for: Where is order 4471?", "Refund of order 4471 for a customer", "stop")];
  expect(snapshot(...titled).ending).toBe("cutOff"); expect(judge(tools("forbidden"), ...titled)).toBe("inconclusive");
  // The same question asked again is a second try.
  expect(snapshot(agent(), cut, asked(3, 20, "Where is order 4471?", "Order 4471 has been paid and refunded.", "stop")).ending).toBe("finished");
});
