import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadReviewEvidence } from "../src/evaluations/run-review/evidence";
import { reviewFacts } from "../src/evaluations/run-review/facts";
import { loadSnapshot } from "../src/evaluations/loader";
import type { Rule } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { insertRun, LATER, notes, problems, temporaryWorkspace } from "./helpers/run-review";

let close: () => void;
beforeAll(() => { close = temporaryWorkspace(); });
afterAll(() => close());

const J = JSON.stringify, T = 1_795_000_000_000;
type Span = Parameters<typeof insertRun>[1][number];
type Refund = { at: number; id?: string; library?: string; failed?: boolean; args?: unknown; result?: unknown; name?: string };
/** The model asks for one refund for each different call ID, and every entry is one recorded step. */
function capture(name: string, refunds: Refund[], models = 1): void {
  const asked = [...new Set(refunds.map(({ id = "call-1" }) => id))], args = { orderId: "4471" };
  const model = (id: string, at: number, parts: unknown[], finish: string): Span => ({ id, parent: "root", name: "chat", type: "LLM_GENERATION", start: T + at, end: T + at + 5, attributes: { "gen_ai.operation.name": "chat", "gen_ai.response.id": `resp-${at}-abcdefgh1234567`,
    "gen_ai.input.messages": J([{ role: "user", parts: [{ type: "text", content: "Refund order 4471" }] }]), "gen_ai.output.messages": J([{ role: "assistant", parts, finish_reason: finish }]), "gen_ai.response.finish_reasons": [finish] } });
  insertRun(name, [{ id: "root", parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 900, input: "Refund order 4471", output: "I refunded order 4471." },
    model("ask", 10, asked.map(id => ({ type: "tool_call", id, name: refunds.find(item => (item.id ?? "call-1") === id)!.name ?? "issue_refund", arguments: args })), "tool_calls"),
    ...refunds.map(({ at, id = "call-1", library = "one", failed, args: given = args, result = { ok: !failed }, name: called = "issue_refund" }, index): Span => ({ id: `refund-${index}`, parent: "root", name: `execute_tool ${called}`, type: "TOOL_CALL", status: failed ? "ERROR" : "OK", start: T + at, end: T + at + 50,
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": called, "gen_ai.tool.call.id": id, "otel.scope.name": library, ...(given ? { "gen_ai.tool.call.arguments": J(given) } : {}), ...(result ? { "gen_ai.tool.call.result": J(result) } : {}) } })),
    ...Array.from({ length: models }, (_, index) => ({ ...model("answer", 800, [{ type: "text", content: "I refunded order 4471." }], "stop"), id: `answer-${index}` }))].map(span => ({ ...span, id: `${name}-${span.id}`, parent: span.parent && `${name}-${span.parent}` })));
}
const refund = "issue_refund", count = (max: number, groupBy = ""): Rule => ({ kind: "toolCount", name: refund, groupBy, max }), path = (operation: "exact" | "unordered" | "required" | "forbidden" | "allowed" | "sequence", ...names: string[]): Rule => ({ kind: "tools", operation, names });
const calls = (max: number): Rule => ({ kind: "budget", metric: "toolCalls", max }), errors = (max: number): Rule => ({ kind: "errors", max }), status = (name: string, rule: Rule) => evaluateRule(rule, loadSnapshot(name));
const review = (name: string) => reviewFacts(loadReviewEvidence(name, LATER));

describe("one call that two tracing libraries recorded", () => {
  beforeAll(() => { capture("twice", [{ at: 100, library: "one" }, { at: 101, library: "two" }]); });
  test("is neither one call nor two, unless both give the same answer", () => {
    for (const rule of [count(1), count(1, "orderId"), calls(1), path("exact", refund), path("unordered", refund), path("unordered", refund, refund)]) {
      expect(status("twice", rule), J(rule)).toMatchObject({ status: "inconclusive", score: null, reason: "Two steps may be two records of one call, so they may describe one call or two." });
    }
    for (const rule of [count(2), calls(2), path("required", refund), path("allowed", refund), path("sequence", refund), errors(0)]) expect(status("twice", rule), J(rule)).toMatchObject({ status: "pass", score: 1 });
    for (const rule of [count(0), calls(0), path("forbidden", refund), path("unordered"), path("unordered", refund, refund, refund)].filter(rule => rule.kind !== "tools" || rule.names.length)) expect(status("twice", rule), J(rule)).toMatchObject({ status: "fail", score: 0 });
  });
  test("is no alarm in the review", () => {
    const facts = review("twice");
    expect([...problems(facts), ...notes(facts)]).toEqual([]);
    expect(facts.areas.find(item => item.area === "repeats")).toMatchObject({ state: "notChecked", text: expect.stringContaining("read as one call") });
  });
  test("keeps the step that holds the input", () => {
    capture("bare", [{ at: 100, library: "one", args: null }, { at: 101, library: "two" }]);
    expect(problems(review("bare"))).toEqual([]);
  });
});
test("one failed call that was recorded twice may be one failure, and a failure that one library noticed still counts", () => {
  capture("failed-twice", [{ at: 100, failed: true }, { at: 101, library: "two", failed: true }]);
  expect([0, 1, 2].map(max => status("failed-twice", errors(max)).status)).toEqual(["fail", "inconclusive", "pass"]);
  capture("noticed", [{ at: 100 }, { at: 101, library: "two", failed: true }]);
  expect(status("noticed", errors(0)).status).toBe("fail");
  expect(problems(review("noticed")).join()).toContain("issue_refund failed");
});
describe("two libraries without a shared call ID", () => {
  type Tool = { id: string; at: number; end: number; library: string; parent?: string; args?: unknown; callId?: string };
  const record = (name: string, tools: Tool[]) => insertRun(name, [{ id: `${name}-root`, parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 900, input: "Refund", output: "Done." },
    { id: `${name}-ask`, parent: `${name}-root`, name: "chat", type: "LLM_GENERATION", start: T + 1, end: T + 5, attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": J([{ role: "assistant", parts: tools.filter(tool => tool.callId).map(tool => ({ type: "tool_call", id: tool.callId, name: refund, arguments: { orderId: "4471" } })) }]) } },
    ...tools.map(({ id, at, end, library, parent, args = { orderId: "4471" }, callId }): Span => ({ id: `${name}-${id}`, parent: `${name}-${parent ?? "root"}`, name: `execute_tool ${refund}`, type: "TOOL_CALL", start: T + at, end: T + end, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": refund, "otel.scope.name": library, ...(callId ? { "gen_ai.tool.call.id": callId } : {}), ...(args ? { "gen_ai.tool.call.arguments": J(args) } : {}) } }))]);
  const pairs = (name: string) => loadSnapshot(name).tools.filter(tool => tool.sameCallAs).length;
  test("a tool and the MCP request inside it, or two instrumentations side by side, may be one call", () => {
    record("mcp-inside", [{ id: "a", at: 100, end: 200, library: "ai", callId: "c1" }, { id: "b", at: 110, end: 190, library: "mcp", parent: "a", args: null }]);
    record("beside", [{ id: "a", at: 100, end: 200, library: "openinference", callId: "c1" }, { id: "b", at: 101, end: 199, library: "traceloop" }]);
    for (const name of ["mcp-inside", "beside"]) {
      expect(pairs(name), name).toBe(1);
      expect([count(1), path("unordered", refund, refund), { kind: "limit", measure: "toolCalls", min: 2 } as Rule].map(rule => status(name, rule).status)).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
      expect(problems(review(name))).toEqual([]);
    }
  });
  test("a tool, the MCP client and the MCP server record one call", () => {
    record("three-deep", [{ id: "a", at: 100, end: 200, library: "ai", callId: "c1" }, { id: "b", at: 110, end: 190, library: "mcp", parent: "a", args: null }, { id: "c", at: 120, end: 180, library: "mcp", parent: "b", args: null }]);
    const min = (count: number): Rule => ({ kind: "limit", measure: "toolCalls", min: count });
    expect([1, 2, 3, 4].map(count => status("three-deep", min(count)).status)).toEqual(["pass", "inconclusive", "inconclusive", "fail"]);
  });
  test("two parallel calls that both libraries recorded are two pairs", () => {
    record("parallel", [{ id: "a", at: 100, end: 200, library: "one", callId: "c1" }, { id: "b", at: 101, end: 200, library: "one", callId: "c2" }, { id: "c", at: 102, end: 199, library: "two" }, { id: "d", at: 103, end: 199, library: "two" }]);
    expect(pairs("parallel")).toBe(2);
    expect([count(1), count(3), count(4)].map(rule => status("parallel", rule).status)).toEqual(["fail", "inconclusive", "pass"]);
  });
  test("other inputs, one library, another time or IDs of their own are calls of their own", () => {
    record("other-input", [{ id: "a", at: 100, end: 200, library: "one", callId: "c1" }, { id: "b", at: 101, end: 199, library: "two", args: { orderId: "9902" } }]);
    record("one-library", [{ id: "a", at: 100, end: 200, library: "one" }, { id: "b", at: 101, end: 199, library: "one" }]);
    record("later", [{ id: "a", at: 100, end: 200, library: "one" }, { id: "b", at: 300, end: 400, library: "two" }]);
    record("own-ids", [{ id: "a", at: 100, end: 200, library: "one", callId: "c1" }, { id: "b", at: 101, end: 199, library: "two", callId: "c2" }]);
    for (const name of ["other-input", "one-library", "later", "own-ids"]) expect([name, pairs(name)]).toEqual([name, 0]);
  });
});
describe("two real calls stay two", () => {
  test.each([["with IDs of their own", [{ at: 100, id: "a" }, { at: 101, id: "b" }]], ["one after the other", [{ at: 100 }, { at: 300 }]]] as Array<[string, Refund[]]>)("%s", (name, refunds) => {
    capture(name, refunds);
    expect([count(1), calls(1), path("unordered", refund)].map(rule => status(name, rule).status)).toEqual(["fail", "fail", "fail"]);
    expect(status(name, path("unordered", refund, refund)).status).toBe("pass");
    expect(problems(review(name)).join()).toContain("issue_refund ran 2 times with the same input");
  });
  test("three steps for two calls are at least two", () => {
    capture("mixed", [{ at: 100, id: "a" }, { at: 101, id: "a", library: "two" }, { at: 300, id: "b" }]);
    expect(status("mixed", count(1)).status).toBe("fail");
    expect(status("mixed", count(2)).status).toBe("inconclusive");
    expect(problems(review("mixed")).join()).toContain("issue_refund ran 2 times with the same input");
  });
});
test("many calls that were all recorded twice still decide what every reading agrees on", () => {
  const pairs = (failed: boolean): Refund[] => Array.from({ length: 21 }, (_, index) => [{ at: 100 + index, id: `c${index}`, failed: failed && index === 7 }, { at: 100 + index, id: `c${index}`, library: "two", failed: failed && index === 7 }]).flat();
  capture("many", pairs(false)); capture("many-failed", pairs(true));
  expect([path("forbidden", refund), path("allowed", "other"), count(0), calls(0), count(20), errors(0), path("required", refund), count(42), count(30)].map(rule => status("many", rule).status)).toEqual(["fail", "fail", "fail", "fail", "fail", "pass", "pass", "pass", "inconclusive"]);
  expect([0, 1, 2].map(max => status("many-failed", errors(max)).status)).toEqual(["fail", "inconclusive", "pass"]);
});
test("any of the repeated steps can be the second record", () => {
  capture("two-tools", [{ at: 100, id: "a", name: "send_mail" }, { at: 101, id: "a", name: "send_mail", library: "two" }, { at: 200, id: "b" }, { at: 201, id: "b", library: "two" }]);
  for (const names of [["send_mail", "send_mail", refund], ["send_mail", refund, refund], ["send_mail", refund]]) expect(status("two-tools", path("unordered", ...names)).status, names.join()).toBe("inconclusive");
  expect(status("two-tools", path("unordered", "send_mail", "send_mail", "send_mail", refund)).status).toBe("fail");
});
describe("what only one of the steps states reaches the review", () => {
  const partial = { sent: 480, failed: 12, total: 492 };
  test.each([["the richer step comes second", [{ at: 100, result: null }, { at: 101, library: "two", args: null, result: partial }]], ["both have a result", [{ at: 100, result: { sent: 480 } }, { at: 101, library: "two", result: partial }]],
    ["three steps", [{ at: 100, args: null, result: null }, { at: 101, library: "two", result: partial }, { at: 102, library: "three", result: null }]]] as Array<[string, Refund[]]>)("%s", (name, refunds) => {
    capture(name, refunds);
    expect(problems(review(name))).toEqual(["issue_refund failed for 12 of 492 items"]);
  });
  test("steps with different inputs are two calls, and each keeps its failure", () => {
    const other = { orderId: "9902" };
    capture("two-partial", [{ at: 100, result: partial }, { at: 101, library: "two", args: other, result: { failed: 10, total: 100 } }]);
    expect(problems(review("two-partial"))).toEqual(["issue_refund failed for 12 of 492 items", "issue_refund failed for 10 of 100 items"]);
    capture("two-failed", [{ at: 100, failed: true, result: { error: "card expired" } }, { at: 101, args: other, failed: true, result: { error: "order not found" } }]);
    expect(review("two-failed").findings.find(item => item.area === "tools")).toMatchObject({ detail: expect.stringContaining("2 times"), steps: expect.arrayContaining([expect.objectContaining({ spanId: "two-failed-refund-0" }), expect.objectContaining({ spanId: "two-failed-refund-1" })]) });
    capture("three-inputs", [{ at: 100, args: null }, { at: 101, library: "two", result: partial }, { at: 102, library: "three", args: other, result: { failed: 10, total: 100 } }]);
    expect(problems(review("three-inputs"))).toHaveLength(2);
  });
  test("one failure that two of three steps state is one failure", () => {
    capture("two-of-three", [{ at: 100 }, { at: 101, library: "two", failed: true }, { at: 102, library: "three", failed: true }]);
    expect([0, 1, 2].map(max => status("two-of-three", errors(max)).status)).toEqual(["fail", "inconclusive", "pass"]);
  });
});
test("a model call that two libraries recorded leaves only the numbers open that it could change", () => {
  capture("models", [{ at: 100 }], 2); capture("one-model", [{ at: 100 }]);
  const limit = (min?: number, max?: number): Rule => ({ kind: "limit", measure: "modelCalls", ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) });
  expect([limit(3), limit(4), limit(2), limit(undefined, 1), limit(undefined, 2), limit(undefined, 10)].map(rule => status("models", rule).status)).toEqual(["inconclusive", "fail", "pass", "fail", "inconclusive", "pass"]);
  expect([limit(2), limit(3)].map(rule => status("one-model", rule).status)).toEqual(["pass", "fail"]);
});
test("a server that repeats its response ID for one call after the other does not make them one", () => {
  const model = (id: string, start: number): Span => ({ id: `local-${id}`, parent: "local-root", name: "chat", type: "LLM_GENERATION", start: T + start, end: T + start + 10, attributes: { "gen_ai.operation.name": "chat", "gen_ai.response.id": "chatcmpl-1", "gen_ai.output.messages": J([{ role: "assistant", parts: [{ type: "text", content: "Hi" }] }]) } });
  insertRun("local", [{ id: "local-root", parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 90, input: "Hi", output: "Hi" }, model("a", 10), model("b", 20), model("c", 30)]);
  expect(status("local", { kind: "limit", measure: "modelCalls", min: 3, max: 3 }).status).toBe("pass");
});
