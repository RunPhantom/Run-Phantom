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
    expect(context).toEqual({ systemPrompt: { status: "available", values: ["Be careful"] }, messages: { status: "available", earlier: [], later: [] } });
  });
  test("a changed prompt, a developer message, earlier turns and messages sent during the run", () => {
    const { context } = take(call("b", 20, [system("Two"), user("Hello"), assistant("Hi"), user("Refund it"), assistant("Reading"), user("Only half")]), call("a", 10, [{ role: "developer", content: "One" }, user("Hello"), assistant("Hi"), user("Refund it")]));
    expect(context?.systemPrompt.values).toEqual(["One", "Two"]);
    expect(context?.messages).toEqual({ status: "available", earlier: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" }], later: [{ at: 20, content: "Only half" }] });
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
    expect(take(call("a", 10, [system("Rules"), user("y".repeat(17 * 1024)), assistant("Hi"), user("Refund it")])).context).toMatchObject({ systemPrompt: { status: "available" }, messages: { status: "unreadable", earlier: [] } });
  });
  test("other evidence comes first when the snapshot is full", () => {
    const tools = Array.from({ length: 4 }, (_, index): SnapshotSpan => ({ id: `t${index}`, run_id: "run", parent_span_id: "root", name: "lookup", span_type: "TOOL_CALL", status: "OK", input_payload: JSON.stringify({ text: "z".repeat(3800) }), output_payload: "{}", start_time_ms: 30 + index, end_time_ms: 30 + index, attributes: "{}" }));
    const spans = [call("a", 10, [system("x".repeat(31 * 1024)), user("Refund it")]), ...tools], big = snapshotRun({ id: "run", name: "run" }, [{ ...root, output_payload: '"'.repeat(16 * 1024) }, ...spans]);
    expect(big.context).toEqual({ systemPrompt: { status: "shed", values: [] }, messages: { status: "shed", earlier: [], later: [] } });
    expect(big.truncated).toBe(false); expect(big.tools.every(tool => tool.arguments?.status === "available")).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(L.MAX_SNAPSHOT);
  });
  test("a full experiment drops it only where no check reads it", () => {
    const run = take(call("a", 10, [system("Rules"), user("Refund it")])), rows = [{ caseId: "keep", snapshot: run }, { caseId: "drop", snapshot: run }] as unknown as Parameters<typeof shedUnreadContext>[0];
    shedUnreadContext(rows, result => result.caseId === "keep");
    expect(rows.map(row => row.snapshot.context?.systemPrompt.status)).toEqual(["available", "shed"]); expect(run.context?.systemPrompt.status).toBe("available");
  });
});
