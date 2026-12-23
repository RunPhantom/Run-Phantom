import { describe, expect, test } from "bun:test";
import type { Rule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule, UNPROVEN_TOOLS } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";

const INPUT = "Refund order A-1", REPLY = "Done.";
const span = (id: string, type: string, attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more,
});
const root = span("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: REPLY });
const refund = (id: string, start: number, amount: number, attributes: Record<string, unknown> = {}) => span(id, "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", ...attributes },
  { start_time_ms: start, end_time_ms: start + 5, input_payload: JSON.stringify({ amount }), output_payload: JSON.stringify({ paid: amount }) });
const asks = span("asks", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [1, 2].map(id => ({ type: "tool_call", id: `call_${id}`, name: "issue_refund", arguments: {} })) }]) }, { start_time_ms: 2, end_time_ms: 5 });
const says = span("says", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: REPLY }] }]) }, { start_time_ms: 40, end_time_ms: 50 });
const calls = [refund("one", 10, 10, { "gen_ai.tool.call.id": "call_1" }), refund("two", 20, 900, { "gen_ai.tool.call.id": "call_2" })];
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);

const path = (extra: "forbid" | "allow", ...expected: Extract<Rule, { kind: "calls" }>["calls"]): Rule => ({ kind: "calls", order: "any", extra, calls: expected });
const limit = (measure: Extract<Rule, { kind: "limit" }>["measure"], bounds: { min?: number; max?: number }, tool?: string): Rule => ({ kind: "limit", measure, ...bounds, ...(tool ? { tool } : {}) });
const amount = (which: "any" | "every" | "last", max: number): Rule => ({ kind: "value", from: { in: "toolArgument", tool: "issue_refund", path: "amount", calls: which }, test: { is: "atMost", number: max } });
const paid = (type: "string" | "number"): Rule => ({ kind: "shape", from: { in: "toolResult", tool: "issue_refund", path: "paid", calls: "every" }, shape: { type } } as Rule);

/** What the recorded calls alone break. */
const BROKEN: Array<[string, Rule]> = [
  ["a path that has no room for the tool", path("forbid", { name: "lookup_order" })], ["a path that has room for one call", path("forbid", { name: "issue_refund" })],
  ["a path with other arguments", path("forbid", { name: "issue_refund", args: { match: "exact", value: { amount: 10 } } }, { name: "issue_refund", args: { match: "exact", value: { amount: 20 } } })],
  ["a limit on all calls", limit("toolCalls", { max: 1 })], ["a limit on one tool", limit("toolCalls", { max: 0 }, "issue_refund")], ["a limit on tool time", limit("toolTimeTotalMs", { max: 4 })],
  ["a limit on the slowest call", limit("toolTimeSlowestMs", { max: 4 })], ["a limit on model calls", limit("modelCalls", { max: 1 })],
  ["a value in every input", amount("every", 100)], ["the shape of every result", paid("string")],
];
/** What a call that was not recorded could still change. */
const OPEN: Array<[string, Rule]> = [
  ["a path that may have one more call", path("forbid", { name: "issue_refund" }, { name: "issue_refund" })], ["a tool that may not have run", path("allow", { name: "lookup_order" })],
  ["a limit that is not reached", limit("toolCalls", { max: 2 })], ["a minimum", limit("toolCalls", { min: 3 })], ["a limit on another tool", limit("toolCalls", { max: 0 }, "lookup_order")],
  ["the last input", amount("last", 100)], ["every input so far", amount("every", 1000)], ["any input so far", amount("any", 1)], ["the shape of every result so far", paid("number")],
  ["a limit on model calls that is not reached", limit("modelCalls", { max: 2 })],
];
const without = (snapshot: Snapshot, ...fields: Array<keyof Snapshot>) => Object.fromEntries(Object.entries(snapshot).filter(([key]) => !fields.includes(key as keyof Snapshot))) as unknown as Snapshot;

describe("a saved run that nobody checked for missing steps", () => {
  const whole = capture(root, asks, ...calls, says);
  const saved: Record<string, Snapshot> = { "no model call mark": without(whole, "agentCalls"), "no mark at all": without(whole, "agentCalls", "toolInventory"), "evidence dropped for space": { ...without(whole, "agentCalls"), toolInventory: "shed" } };
  test("the run itself is complete and breaks every rule", () => {
    expect(whole).toMatchObject({ toolsComplete: true, agentCalls: "recorded", toolInventory: "reconciled" });
    for (const [name, rule] of BROKEN) expect([name, evaluateRule(rule, whole).status]).toEqual([name, "fail"]);
  });
  for (const [mark, snapshot] of Object.entries(saved)) {
    test(`${mark}: a regrade keeps what the recorded calls break`, () => {
      for (const [name, rule] of BROKEN) {
        const now = evaluateRule(rule, snapshot, { frozenEvidence: true });
        expect([name, now.status]).toEqual([name, "fail"]);
        // It says nothing about what never ran.
        expect(evaluateRule(rule, whole).reason).toContain(now.reason);
      }
    });
    test(`${mark}: a regrade passes nothing that a missing call could change`, () => {
      for (const [name, rule] of OPEN) expect([name, evaluateRule(rule, snapshot, { frozenEvidence: true }).status]).toEqual([name, "inconclusive"]);
      expect(evaluateRule(OPEN[0][1], snapshot, { frozenEvidence: true }).reason).toBe(UNPROVEN_TOOLS);
    });
  }
  test("one call that two libraries traced is not counted twice", () => {
    const twice = capture(root, says, refund("one", 10, 10), refund("again", 11, 10));
    for (const rule of [path("forbid", { name: "issue_refund" }), limit("toolCalls", { max: 1 })]) {
      expect(evaluateRule(rule, without(twice, "agentCalls", "toolInventory"), { frozenEvidence: true }).status).toBe("inconclusive");
    }
    expect(evaluateRule(limit("toolCalls", { max: 0 }), without(twice, "agentCalls", "toolInventory"), { frozenEvidence: true }).status).toBe("fail");
  });
  test("a name under a server namespace may be the declared tool, so it breaks no path", () => {
    const spaced = capture(root, says, span("mcp", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "mcp__orders__lookup_order" }));
    for (const [snapshot, options] of [[spaced, {}], [without(spaced, "agentCalls"), { frozenEvidence: true as const }]] as const) expect(evaluateRule(path("forbid", { name: "lookup_order" }), snapshot, options).status).toBe("inconclusive");
  });
  test("a certain violation counts beside a call that may be the declared tool", () => {
    const both = capture(root, span("mcp", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "mcp__orders__lookup_order" }), refund("one", 30, 5));
    expect(evaluateRule(path("forbid", { name: "lookup_order" }), both)).toMatchObject({ status: "fail", reason: "issue_refund was called but is not in the expected path." });
    expect(evaluateRule(path("forbid", { name: "lookup_order" }), without(both, "agentCalls"), { frozenEvidence: true }).status).toBe("fail");
  });
  test("a masked name breaks no path", () => {
    const masked = capture(root, says, span("hidden", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "****" }));
    expect(evaluateRule(path("forbid", { name: "issue_refund" }), without(masked, "agentCalls"), { frozenEvidence: true }).status).toBe("inconclusive");
  });
});

describe("a new run whose model calls say nothing about tools", () => {
  const silent = span("silent", "LLM_GENERATION", { "gen_ai.operation.name": "chat" }, { start_time_ms: 2, end_time_ms: 5 }), again = { ...silent, id: "silent-again" };
  for (const [name, snapshot] of Object.entries({ "no model call": capture(root, ...calls), "no response content": capture(root, silent, again, ...calls) })) test(`${name}: recorded calls still break a rule and prove nothing else`, () => {
    expect(snapshot.toolsComplete).toBe(false);
    for (const [label, rule] of BROKEN) if (rule.kind !== "limit" || rule.measure !== "modelCalls") expect([label, evaluateRule(rule, snapshot).status]).toEqual([label, "fail"]);
    for (const [label, rule] of OPEN) if (rule.kind !== "limit" || rule.measure !== "modelCalls") expect([label, evaluateRule(rule, snapshot).status]).toEqual([label, "inconclusive"]);
  });
  test("one recorded call that meets an \"at least one\" check does not pass it", () => {
    expect(evaluateRule(amount("any", 100), capture(root, silent, ...calls)).status).toBe("inconclusive");
  });
});
