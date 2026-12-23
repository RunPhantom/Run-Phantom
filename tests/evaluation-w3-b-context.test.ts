import { describe, expect, test } from "bun:test";
import { snapshotRun } from "../src/evaluations/snapshot";
import { EVALUATION_LIMITS as L, type SnapshotSpan } from "../src/evaluations/protocol";
import { shedUnreadContext } from "../src/evaluations/agent-context";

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
    const { context } = take(call("b", 20, [system("Two"), user("Hello"), assistant("Hi"), user("Refund it"), assistant("Reading"), user("Only half")]), call("a", 10, [{ role: "developer", content: "One" }, user("Hello"), assistant("Hi"), user("Refund it")]));
    expect(context?.systemPrompt.values).toEqual(["One", "Two"]);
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
    const tools = Array.from({ length: 4 }, (_, index): SnapshotSpan => ({ id: `t${index}`, run_id: "run", parent_span_id: "root", name: "lookup", span_type: "TOOL_CALL", status: "OK", input_payload: JSON.stringify({ text: "z".repeat(3800) }), output_payload: "{}", start_time_ms: 30 + index, end_time_ms: 30 + index, attributes: "{}" }));
    const spans = [call("a", 10, [system("x".repeat(31 * 1024)), user("Refund it")]), ...tools], big = snapshotRun({ id: "run", name: "run" }, [{ ...root, output_payload: '"'.repeat(16 * 1024) }, ...spans]);
    expect(big.context).toEqual({ systemPrompt: { status: "shed", values: [] }, messages: { status: "shed", earlier: [], later: [] } });
    expect(big.truncated).toBe(false); expect(big.tools.every(tool => tool.arguments?.status === "available")).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(L.MAX_SNAPSHOT);
  });
  test("no size of the other evidence makes dropped context look like none", () => {
    const definitions = JSON.stringify(Array.from({ length: 40 }, (_, index) => ({ name: `tool_${index}`, description: "d", parameters: {} })));
    const span = call("a", 10, [system("x".repeat(9000)), user("Refund it")]), attributes = JSON.stringify({ ...JSON.parse(span.attributes!) as object, "gen_ai.tool.definitions": definitions });
    let shed = 0;
    for (let length = 200; length <= 1400; length += 6) {
      const tools = Array.from({ length: 4 }, (_, index): SnapshotSpan => ({ id: `t${index}`, run_id: "run", parent_span_id: "root", name: "lookup", span_type: "TOOL_CALL", status: "OK", input_payload: JSON.stringify({ text: "z".repeat(3900) }), output_payload: null, start_time_ms: 30 + index, end_time_ms: 30 + index, attributes: "{}" }));
      const run = snapshotRun({ id: "run", name: "run" }, [{ ...root, input_payload: '"'.repeat(7600) + "a".repeat(length), output_payload: '"'.repeat(16 * 1024 - 1) }, { ...span, attributes }, ...tools]);
      expect(run.context, String(length)).toBeDefined(); shed += run.context!.systemPrompt.status === "shed" ? 1 : 0;
      expect(Buffer.byteLength(JSON.stringify(run))).toBeLessThanOrEqual(L.MAX_SNAPSHOT);
    }
    expect(shed).toBeGreaterThan(0);
  });
  test("a full experiment drops it only where no check reads it", () => {
    const run = take(call("a", 10, [system("Rules"), user("Refund it")])), rows = [{ caseId: "keep", snapshot: run }, { caseId: "drop", snapshot: run }] as unknown as Parameters<typeof shedUnreadContext>[0];
    shedUnreadContext(rows, result => result.caseId === "keep");
    expect(rows.map(row => row.snapshot.context?.systemPrompt.status)).toEqual(["available", "shed"]); expect(run.context?.systemPrompt.status).toBe("available");
  });
});
