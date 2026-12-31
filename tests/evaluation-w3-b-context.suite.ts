import { describe, expect, test } from "bun:test";
import { snapshotRun } from "../src/evaluations/snapshot";
import { EVALUATION_LIMITS as L, type SnapshotSpan } from "../src/evaluations/protocol";
import { agentContext, shedUnreadContext } from "../src/evaluations/agent-context";

type Message = { role: string; content: string };
const root: SnapshotSpan = { id: "root", run_id: "run", parent_span_id: null, name: "agent", span_type: "AGENT_ROOT", status: "OK", input_payload: "Refund it", output_payload: "Done", start_time_ms: 1, end_time_ms: 100, attributes: "{}" };
const call = (id: string, at: number, messages: Message[], extra: Partial<SnapshotSpan> = {}): SnapshotSpan => ({ id, run_id: "run", parent_span_id: "root", name: "chat", span_type: "LLM_GENERATION", status: "OK", input_payload: null, output_payload: "ok", start_time_ms: at, end_time_ms: at + 1,
  attributes: JSON.stringify({ "ai.operationId": "ai.generateText.doGenerate", "ai.prompt.messages": JSON.stringify(messages) }), ...extra });
const take = (...spans: SnapshotSpan[]) => snapshotRun({ id: "run", name: "run" }, [root, ...spans]);
const system = (content: string) => ({ role: "system", content }), user = (content: string) => ({ role: "user", content }), assistant = (content: string) => ({ role: "assistant", content });

describe("what the agent was told", () => {
  test("its system prompt once, however many calls repeat it", () => {
    const { context } = take(call("a", 10, [system("Be careful"), user("Refund it")]), call("b", 20, [system("Be careful"), user("Refund it"), assistant("Reading")]));
    // What the agent wrote belongs to the call that wrote it, so it comes before the tools that call used.
    expect(context).toEqual({ systemPrompt: { status: "available", values: ["Be careful"] }, messages: { status: "available", earlier: [], later: [{ at: 10, role: "assistant", content: "Reading" }] } });
  });
  test("a changed prompt, a developer message, earlier turns and messages sent during the run", () => {
    const { context } = take(call("b", 20, [system("You are a desk agent. This is step two."), user("Hello"), assistant("Hi"), user("Refund it"), assistant("Reading"), user("Only half")]), call("a", 10, [{ role: "developer", content: "You are a desk agent. This is step one." }, user("Hello"), assistant("Hi"), user("Refund it")]));
    expect(context?.systemPrompt.values).toEqual(["You are a desk agent. This is step one.", "You are a desk agent. This is step two."]);
    expect(context?.messages).toEqual({ status: "available", earlier: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" }], later: [{ at: 10, role: "assistant", content: "Reading" }, { at: 20, role: "user", content: "Only half" }] });
  });
  test("what the model received, when it is more than the input of the run", () => {
    const wrapped = "CONTEXT: The user said stop. Do not refund.\nQ: Refund it", { context } = take(call("a", 10, [system("Rules"), user(wrapped)]));
    expect(context?.messages.later).toEqual([{ at: 10, role: "user", content: wrapped }]);
  });
  test("a message that is said twice counts twice", () => {
    const first = [system("Rules"), user("Stop"), assistant("Stopped"), user("Refund it")];
    expect(take(call("a", 10, first), call("b", 20, [...first, assistant("Refunding"), user("Stop")])).context?.messages.later).toEqual([{ at: 10, role: "assistant", content: "Refunding" }, { at: 20, role: "user", content: "Stop" }]);
    // A window that slid forward still lines up. One that does not leaves it open whether the message is new.
    expect(take(call("a", 10, first), call("b", 20, [system("Rules"), assistant("Stopped"), user("Refund it"), user("Stop")])).context?.messages.later).toEqual([{ at: 20, role: "user", content: "Stop" }]);
    expect(take(call("a", 10, first), call("b", 20, [system("Rules"), user("Summary"), user("Stop")])).context?.messages.status).toBe("unreadable");
  });
  test("a resumed run keeps what came after the request", () => {
    expect(take(call("a", 10, [user("Refund it"), assistant("Which order?")])).context?.messages.later).toEqual([{ at: 10, role: "assistant", content: "Which order?" }]);
  });
  test("tool calls and results of earlier turns are kept apart from text, in each format", () => {
    const formats: unknown[][] = [
      [{ role: "assistant", content: [{ type: "text", text: "Looking" }, { type: "tool-call", toolCallId: "1", toolName: "lookup", input: { id: 7 } }] }, { role: "tool", content: [{ type: "tool-result", toolCallId: "1", output: { paid: true } }] }],
      [{ role: "assistant", content: [{ type: "text", text: "Looking" }, { type: "tool_use", id: "1", name: "lookup", input: { id: 7 } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: "paid" }] }] }],
      [{ role: "assistant", content: "Looking", tool_calls: [{ id: "1", function: { name: "lookup", arguments: "{\"id\":7}" } }] }, { role: "tool", tool_call_id: "1", content: "paid" }],
    ];
    for (const turn of formats) {
      const { context } = take(call("a", 10, [user("Hi"), ...turn as Message[], user("Refund it")]));
      expect(context?.messages.status).toBe("available");
      expect(context?.messages.earlier.map(item => [item.role, item.tool])).toEqual([["user", undefined], ["assistant", undefined], ["assistant", "call"], ["tool", "result"]]);
      expect(context?.messages.earlier[2].content).toContain("lookup"); expect(context?.messages.earlier[3].content).toContain("paid");
    }
    // A message that only calls a tool has no text, and used to disappear.
    expect(take(call("a", 10, [user("Hi"), { role: "assistant", content: [{ type: "tool-call", toolName: "lookup", input: {} }] } as never, user("Refund it")])).context?.messages.earlier).toHaveLength(2);
  });
  test("tool results that a later call repeats are steps, not messages", () => {
    const asked = [system("Rules"), user("Refund it")], used = [{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "refund", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "ok" }] }] as never[];
    expect(take(call("a", 10, asked), call("b", 20, [...asked, ...used])).context?.messages).toEqual({ status: "available", earlier: [], later: [] });
  });
  test("an image leaves the conversation unreadable, wherever it is", () => {
    const image = { role: "user", content: [{ type: "text", text: "See this" }, { type: "image", image: "https://example.com/a.png" }] } as never;
    for (const run of [take(call("a", 10, [image, assistant("Nice"), user("Refund it")])), take(call("a", 10, [user("Refund it")]), call("b", 20, [user("Refund it"), assistant("Ok"), image]))]) expect(run.context?.messages.status).toBe("unreadable");
  });
  test("a prompt that was cut off is unreadable, not missing", () => {
    const cut = (id: string, at: number) => call(id, at, [], { attributes: JSON.stringify({ "ai.operationId": "ai.generateText.doGenerate", "ai.prompt.messages": '[{"role":"system","content":"Never ref' }) });
    for (const run of [take(cut("a", 10)), take(call("a", 10, [system("Rules"), user("Refund it")]), cut("b", 20))]) expect(run.context).toEqual({ systemPrompt: { status: "unreadable", values: [] }, messages: { status: "unreadable", earlier: [], later: [] } });
  });
  test("a credential inside one of several messages or prompts is found", () => {
    const secret = '{"password":"hunter2","card":"4111"}';
    const message = take(call("a", 10, [system("Rules"), user(secret), assistant("Ok"), user("Refund it")])), prompt = take(call("a", 10, [system("Rules"), user("Refund it")]), call("b", 20, [system(secret), user("Refund it")]));
    expect(message.context?.messages.status).toBe("unreadable"); expect(prompt.context?.systemPrompt.status).toBe("unreadable");
    for (const run of [message, prompt]) expect(JSON.stringify(run)).not.toContain("hunter2");
  });
  test("nothing is added when nothing was captured", () => {
    for (const run of [take(), take(call("a", 10, [user("Refund it")]))]) expect("context" in run).toBe(false);
  });
  test("a helper agent's prompt is not the agent's", () => {
    expect("context" in take({ ...call("a", 10, [system("Helper"), user("x")]), name: "agent.subagent" })).toBe(false);
  });
  test("a prompt that is redacted, too long or withheld is never taken for a missing one", () => {
    const secret = `Use sk-proj-${"a1B2c3D4".repeat(5)}`;
    for (const span of [call("a", 10, [system(secret), user("Refund it")]), call("a", 10, [system("x".repeat(33 * 1024)), user("Refund it")]), call("a", 10, [system("Rules [TRUNCATED]"), user("Refund it")]),
      call("a", 10, [user("Refund it")], { attributes: null, unavailable: { input: false, output: false, attributes: true } })]) {
      const run = take(span);
      expect(run.context?.systemPrompt).toEqual({ status: "unreadable", values: [] });
      expect(JSON.stringify(run)).not.toContain("sk-proj");
    }
    expect(take(call("a", 10, [system("x".repeat(20 * 1024)), user("Refund it")])).context?.systemPrompt.status).toBe("available");
  });
  test("a long conversation is marked instead of cut", () => {
    expect(take(call("a", 10, [system("Rules"), user("y".repeat(25 * 1024)), assistant("Hi"), user("Refund it")])).context).toMatchObject({ systemPrompt: { status: "available" }, messages: { status: "unreadable", earlier: [] } });
  });
  test("other evidence comes first when the snapshot is full", () => {
    const tools = Array.from({ length: 4 }, (_, index): SnapshotSpan => ({ id: `t${index}`, run_id: "run", parent_span_id: "root", name: "lookup", span_type: "TOOL_CALL", status: "OK", input_payload: JSON.stringify({ text: "z".repeat(3800) }), output_payload: "z".repeat(14_000), start_time_ms: 30 + index, end_time_ms: 30 + index, attributes: "{}" }));
    const spans = [call("a", 10, [system("x".repeat(31 * 1024)), user("Refund it")]), ...tools], big = snapshotRun({ id: "run", name: "run" }, [{ ...root, output_payload: '"'.repeat(16 * 1024) }, ...spans]);
    expect(big.context).toEqual({ systemPrompt: { status: "shed", values: [] }, messages: { status: "shed", earlier: [], later: [] } });
    expect(big.truncated).toBe(false); expect(big.tools.every(tool => tool.arguments?.status === "available")).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(L.MAX_SNAPSHOT_WITH_RESULTS);
  });
  test("no size of the other evidence makes dropped context look like none", () => {
    const definitions = JSON.stringify(Array.from({ length: 40 }, (_, index) => ({ name: `tool_${index}`, description: "d", parameters: {} })));
    const span = call("a", 10, [system("x".repeat(9000)), user("Refund it")]), attributes = JSON.stringify({ ...JSON.parse(span.attributes!) as object, "gen_ai.tool.definitions": definitions });
    let shed = 0;
    for (let length = 200; length <= 1400; length += 6) {
      const tools = Array.from({ length: 4 }, (_, index): SnapshotSpan => ({ id: `t${index}`, run_id: "run", parent_span_id: "root", name: "lookup", span_type: "TOOL_CALL", status: "OK", input_payload: JSON.stringify({ text: "z".repeat(3900) }), output_payload: "z".repeat(14_300), start_time_ms: 30 + index, end_time_ms: 30 + index, attributes: "{}" }));
      const run = snapshotRun({ id: "run", name: "run" }, [{ ...root, input_payload: '"'.repeat(7600) + "a".repeat(length), output_payload: '"'.repeat(16 * 1024 - 1) }, { ...span, attributes }, ...tools]);
      expect(run.context, String(length)).toBeDefined(); shed += run.context!.systemPrompt.status === "shed" ? 1 : 0;
      expect(Buffer.byteLength(JSON.stringify(run))).toBeLessThanOrEqual(L.MAX_SNAPSHOT_WITH_RESULTS);
    }
    expect(shed).toBeGreaterThan(0);
  });
  test("a full experiment drops it only where no check reads it", () => {
    const run = take(call("a", 10, [system("Rules"), user("Refund it")])), rows = [{ caseId: "keep", snapshot: run }, { caseId: "drop", snapshot: run }] as unknown as Parameters<typeof shedUnreadContext>[0];
    shedUnreadContext(rows, result => result.caseId === "keep");
    expect(rows.map(row => row.snapshot.context?.systemPrompt.status)).toEqual(["available", "shed"]); expect(run.context?.systemPrompt.status).toBe("available");
  });
});

describe("other model calls of the same agent", () => {
  const history = [system("Rules"), user("Yes, go ahead"), assistant("Newsletter cancelled."), user("Refund it")], helper = [system("Classify"), user("Classify: refund")];
  const said = (run: ReturnType<typeof take>) => [...run.context!.messages.earlier.map(item => item.content), "INPUT", ...run.context!.messages.later.map(item => `${item.side ? "side: " : ""}${item.content}`)];
  // An old yes that moves behind the request would read as consent to it.
  test("never move old messages to after the request", () => {
    expect(said(take(call("h", 10, helper), call("a", 20, history)))).toEqual(["Yes, go ahead", "Newsletter cancelled.", "INPUT", "side: Classify: refund"]);
    expect(said(take(call("a", 10, history), call("h", 20, helper), call("b", 30, [...history, assistant("Working")])))).toEqual(["Yes, go ahead", "Newsletter cancelled.", "INPUT", "Working", "side: Classify: refund"]);
    expect(said(take(call("a", 10, history), call("h", 20, history.slice(0, 2)), call("b", 30, [...history, assistant("Working")])))).toEqual(["Yes, go ahead", "Newsletter cancelled.", "INPUT", "Working"]);
  });
  test("that read the same request add nothing, and one that may hide a new message leaves it open", () => {
    expect(said(take(call("h", 10, [system("Guard"), user("Refund it")]), call("a", 20, history)))).toEqual(["Yes, go ahead", "Newsletter cancelled.", "INPUT"]);
    expect(take(call("a", 10, history), call("h", 20, [system("Rules"), user("Summary of before"), user("Yes, go ahead")])).context?.messages.status).toBe("unreadable");
  });
  test("say how much of a long text is left out", () => {
    expect(said(take(call("a", 10, history), call("h", 20, [system("Rank"), user("d".repeat(5000))]))).at(-1)).toBe("side: (Not included: 5000 characters)");
  });
  test("wrap the request differently, and the one that ends last wrote the reply", () => {
    expect(said(take(call("h", 10, [system("Rewrite"), user("Rewrite: Refund it")]), call("a", 20, [system("Rules"), user("CONTEXT: policy. Question: Refund it")])))).toEqual(["INPUT", "side: Rewrite: Refund it", "CONTEXT: policy. Question: Refund it"]);
  });
  test("never deny that a person said something", () => {
    // Only the helper has the exact request, and the main call has the talk with the user.
    expect(take(call("h", 10, [system("Rewrite"), user("Rewrite: Refund it")]), call("a", 20, [system("Rules"), user("Never refund without asking me"), assistant("Understood"), user("Please refund order 5")])).context?.messages.status).toBe("unreadable");
    // The history was replaced by a summary, and then the user spoke.
    expect(take(call("a", 10, history), call("b", 20, [system("Rules"), user("Summary: wants a refund"), user("Stop, do not refund")])).context?.messages.status).toBe("unreadable");
    expect(take(call("a", 10, history), call("b", 20, [system("Rules"), user("Stop, do not refund")])).context?.messages.status).toBe("unreadable");
  });
  test("that reuse the chat for a title do not speak for the user or repeat its steps", () => {
    const asked = [system("Rules"), user("Refund it")], used = [{ role: "assistant", content: [{ type: "text", text: "Refunding" }, { type: "tool_use", id: "1", name: "refund", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "ok" }] }] as never[];
    const run = take(call("a", 10, asked), call("t", 12, [system("Titles"), user("Refund it"), user("Write a short title")]), call("b", 20, [...asked, ...used]));
    expect(said(run)).toEqual(["INPUT", "Refunding", "side: Write a short title"]); expect(run.context?.messages.later.some(item => item.tool)).toBe(false);
  });
  test("old steps that a loop drops do not come back as new ones", () => {
    const asked = [system("Rules"), user("Refund it")], step = (id: string) => [{ role: "assistant", content: [{ type: "text", text: `Step ${id}` }, { type: "tool_use", id, name: "look", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }] as never[];
    const run = take(call("a", 10, asked), call("b", 20, [...asked, ...step("1")]), call("c", 30, [...asked, ...step("1"), ...step("2")]), call("d", 40, [...asked, ...step("2"), ...step("3")]));
    expect(said(run)).toEqual(["INPUT", "Step 1", "Step 2", "Step 3"]); expect(run.context?.messages.later.some(item => item.tool)).toBe(false);
  });
  test("a tool step that ran before the first captured call is not also a message", () => {
    const step: SnapshotSpan = { ...root, id: "t", parent_span_id: "root", name: "look", span_type: "TOOL_CALL", input_payload: "{}", output_payload: "{}", start_time_ms: 5, end_time_ms: 6 };
    const later = [user("Refund it"), { role: "assistant", content: [{ type: "tool_use", id: "1", name: "look", input: {} }] } as never, assistant("Now refund")];
    expect(take(step, call("a", 10, later)).context?.messages.later.map(item => item.tool ?? item.content)).toEqual(["Now refund"]);
    expect(take(call("a", 10, later)).context?.messages.later.map(item => item.tool ?? item.content)).toEqual(["call", "Now refund"]);
  });
  test("a request inside a structured input, a plain prompt and a clock in the system prompt", () => {
    const structured = snapshotRun({ id: "run", name: "run" }, [{ ...root, input_payload: '{"question":"Refund it"}' }, call("h", 10, helper), call("a", 20, history)]);
    expect(said(structured)).toEqual(["Yes, go ahead", "Newsletter cancelled.", "INPUT", "side: Classify: refund"]);
    const plain = { ...call("a", 10, []), attributes: JSON.stringify({ "openinference.span.kind": "LLM", "input.value": "CONTEXT: the user said stop. Q: Refund it" }) };
    expect(said(take(plain))).toEqual(["INPUT", "CONTEXT: the user said stop. Q: Refund it"]);
    const clock = take(...Array.from({ length: 8 }, (_, index) => call(`c${index}`, 10 + index, [system(`Time 10:0${index}. ${"r".repeat(5000)}`), user("Refund it")])));
    expect(clock.context?.systemPrompt.values).toHaveLength(1); expect(clock.context?.messages.status).toBe("available");
  });
  test("a number in the system prompt that changes is a changed rule", () => {
    const rules = (amount: number, filler = "") => system(`You are a desk agent. Remaining refund allowance: $${amount}.${filler}`);
    const prompt = (filler = "") => take(...[500, 0].map((amount, index) => call(`c${index}`, 10 + index, [rules(amount, filler), user("Refund it")]))).context?.systemPrompt;
    expect(prompt()).toEqual({ status: "available", values: [500, 0].map(amount => rules(amount).content) });
    expect(prompt("r".repeat(20_000))).toEqual({ status: "unreadable", values: [] });
  });
  test("a trace with very many model calls compares no instructions that need no comparing", () => {
    // Counted through the messages, because a time would depend on the machine.
    let compared = 0;
    const calls = Array.from({ length: 600 }, (_, index) => ({ normalized: { kind: "other" as const }, attributes: {}, readable: true, startedAt: index,
      input: JSON.stringify([system(`Label item ${index}. ${"r".repeat(6000)}`), user(`Item ${index}`)]) }));
    const context = agentContext(calls, "Label all", null, () => { compared++; return { redacted: false }; });
    expect(context?.messages.status).toBe("unreadable"); expect(context?.systemPrompt.status).toBe("unreadable"); expect(compared).toBeLessThan(10);
  }, 3000);
});

describe("the forms that instrumentation writes", () => {
  const raw = (id: string, at: number, attributes: object): SnapshotSpan => ({ ...call(id, at, []), attributes: JSON.stringify(attributes) });
  const numbered = (id: string, at: number, items: Array<Record<string, unknown>>, prefix = "gen_ai.prompt.", name = "") => raw(id, at, { "llm.request.type": "chat", ...(name ? { "openinference.span.kind": "LLM" } : {}),
    ...Object.fromEntries(items.flatMap((item, index) => Object.entries(item).map(([key, value]) => [`${prefix}${index}.${name}${key}`, typeof value === "string" ? value : JSON.stringify(value)]))) });
  const genAi = (messages: unknown, prompt?: unknown) => raw("a", 10, { "gen_ai.operation.name": "chat", "gen_ai.input.messages": typeof messages === "string" ? messages : JSON.stringify(messages), ...(prompt === undefined ? {} : { "gen_ai.system_instructions": typeof prompt === "string" ? prompt : JSON.stringify(prompt) }) });
  const kinds = (span: SnapshotSpan) => { const { context } = take(span); return context?.messages.status === "available" ? context.messages.earlier.map(item => item.tool ?? item.role) : context?.messages.status; };
  const use = { type: "tool_use", id: "1", name: "lookup", input: {} }, result = { type: "tool_result", tool_use_id: "1", content: "balance 77" }, items = [{ type: "function_call", call_id: "1", name: "lookup", arguments: "{}" }, { type: "function_call_output", call_id: "1", output: "77" }];
  test.each<[string, SnapshotSpan, unknown]>([
    ["numbered with tool calls", numbered("a", 10, [user("hi"), { role: "assistant", "tool_calls.0.name": "lookup", "tool_calls.0.arguments": "{}" }, { role: "tool", content: "77" }, user("Refund it")]), ["user", "call", "result"]],
    ["numbered with blocks in a string", numbered("a", 10, [user("hi"), { role: "assistant", content: [use] }, { role: "user", content: [result] }, user("Refund it")]), ["user", "call", "result"]],
    ["numbered with an image in a string", numbered("a", 10, [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }, user("Refund it")]), "unreadable"],
    ["numbered with a gap", raw("a", 10, { "llm.request.type": "chat", "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "hi", "gen_ai.prompt.2.role": "user", "gen_ai.prompt.2.content": "Refund it" }), "unreadable"],
    ["items without a role", call("a", 10, [user("hi"), ...items as never[], user("Refund it")]), ["user", "call", "result"]],
    ["items without a role, gen_ai", genAi([user("hi"), ...items, user("Refund it")]), ["user", "call", "result"]],
    ["a room of voice messages", raw("a", 10, { "lk.chat_ctx": JSON.stringify({ items: [{ type: "message", role: "user", content: ["hi"] }, ...items, { type: "message", role: "user", content: ["Refund it"] }] }) }), ["user", "call", "result"]],
    ["a room with only an image", raw("a", 10, { "lk.chat_ctx": JSON.stringify({ items: [{ type: "message", role: "user", content: [{ type: "image_content", image: "x" }] }, { type: "message", role: "user", content: ["Refund it"] }] }) }), "unreadable"],
    ["a list called prompt", raw("a", 10, { "ai.operationId": "ai.generateText", "ai.prompt": JSON.stringify({ system: "Rules", prompt: [user("Stop"), assistant("ok"), user("Refund it")] }) }), ["user", "assistant"]],
    ["a refusal", call("a", 10, [user("hi"), { role: "assistant", content: null, refusal: "No refund" } as never, user("Refund it")]), ["user", "assistant"]],
    ["a message with nothing in it", call("a", 10, [user("hi"), { role: "assistant", content: null } as never, user("Refund it")]), "unreadable"],
    ["the role function", numbered("a", 10, [user("hi"), { role: "function", content: "77" }, user("Refund it")], "llm.input_messages.", "message."), ["user", "result"]],
    ["messages that were cut off", genAi('[{"role":"user","parts":[{"type":"text","content":"Do not ref', [{ type: "text", content: "Rules" }]), "unreadable"],
  ])("%s", (_name, span, expected) => { expect(kinds(span)).toEqual(expected as never); });
  test("a system prompt beside the messages is found, and one that was cut off is not shown as whole", () => {
    const prompt = (span: SnapshotSpan) => take(span).context?.systemPrompt, open = (body: object) => numbered("a", 10, [user("Refund it")], "llm.input_messages.", "message.").attributes!.replace(/}$/, `,"input.value":${JSON.stringify(JSON.stringify(body))}}`);
    for (const key of ["system", "instructions"]) expect(prompt({ ...raw("a", 10, {}), attributes: open({ model: "m", [key]: "Never refund", messages: [user("Refund it")] }) })).toEqual({ status: "available", values: ["Never refund"] });
    const one = [{ role: "user", parts: [{ type: "text", content: "Refund it" }] }];
    expect(prompt(genAi(one, [{ type: "text", content: "Rules" }]))).toEqual({ status: "available", values: ["Rules"] });
    expect(prompt(genAi(one, '[{"type":"text","content":"Never refu'))).toEqual({ status: "unreadable", values: [] });
    expect(prompt(genAi('[{"role":"user","par', [{ type: "text", content: "Rules" }]))).toEqual({ status: "available", values: ["Rules"] });
  });
  test("a tool loop whose cache mark moves, or whose old results are cleared, is one conversation", () => {
    const base = [system("Rules"), user("Refund it")], mark = { cache_control: { type: "ephemeral" } }, step = (id: string, extra = {}) => [{ role: "assistant", content: [{ ...use, id }] }, { role: "user", content: [{ ...result, tool_use_id: id, ...extra }] }] as never[];
    for (const again of [{}, { content: "[cleared]" }]) expect(take(call("a", 10, base), call("b", 20, [...base, ...step("1", mark)]), call("c", 30, [...base, ...step("1", again), ...step("2", mark)])).context?.messages).toEqual({ status: "available", earlier: [], later: [] });
  });
  test("a credential deep inside a tool result is found", () => {
    const run = take(call("a", 10, [user("hi"), { role: "tool", content: [{ ...result, content: [{ type: "text", text: '{"password":"hunter2"}' }] }] } as never, user("Refund it")]));
    expect(run.context?.messages.status).toBe("unreadable"); expect(JSON.stringify(run)).not.toContain("hunter2");
  });
});
