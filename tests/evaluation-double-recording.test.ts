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
type Refund = { at: number; id?: string; library?: string; failed?: boolean; args?: unknown };
/** The model asks for one refund for each different call ID, and every entry is one recorded step. */
function capture(name: string, refunds: Refund[], models = 1): void {
  const asked = [...new Set(refunds.map(({ id = "call-1" }) => id))], args = { orderId: "4471" };
  const model = (id: string, at: number, parts: unknown[], finish: string): Span => ({ id, parent: "root", name: "chat", type: "LLM_GENERATION", start: T + at, end: T + at + 5, attributes: { "gen_ai.operation.name": "chat", "gen_ai.response.id": `resp-${at}-abcdefgh1234567`,
    "gen_ai.input.messages": J([{ role: "user", parts: [{ type: "text", content: "Refund order 4471" }] }]), "gen_ai.output.messages": J([{ role: "assistant", parts, finish_reason: finish }]), "gen_ai.response.finish_reasons": [finish] } });
  insertRun(name, [{ id: "root", parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 900, input: "Refund order 4471", output: "I refunded order 4471." },
    model("ask", 10, asked.map(id => ({ type: "tool_call", id, name: "issue_refund", arguments: args })), "tool_calls"),
    ...refunds.map(({ at, id = "call-1", library = "one", failed, args: given = args }, index): Span => ({ id: `refund-${index}`, parent: "root", name: "execute_tool issue_refund", type: "TOOL_CALL", status: failed ? "ERROR" : "OK", start: T + at, end: T + at + 50,
      attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", "gen_ai.tool.call.id": id, "otel.scope.name": library, ...(given ? { "gen_ai.tool.call.arguments": J(given) } : {}), "gen_ai.tool.call.result": J({ ok: !failed }) } })),
    ...Array.from({ length: models }, (_, index) => ({ ...model("answer", 800, [{ type: "text", content: "I refunded order 4471." }], "stop"), id: `answer-${index}` }))].map(span => ({ ...span, id: `${name}-${span.id}`, parent: span.parent && `${name}-${span.parent}` })));
}
const refund = "issue_refund", count = (max: number, groupBy = ""): Rule => ({ kind: "toolCount", name: refund, groupBy, max }), path = (operation: "exact" | "unordered" | "required" | "forbidden" | "allowed" | "sequence", ...names: string[]): Rule => ({ kind: "tools", operation, names });
const calls = (max: number): Rule => ({ kind: "budget", metric: "toolCalls", max }), errors = (max: number): Rule => ({ kind: "errors", max }), status = (name: string, rule: Rule) => evaluateRule(rule, loadSnapshot(name));
const review = (name: string) => reviewFacts(loadReviewEvidence(name, LATER));

describe("one call that two tracing libraries recorded", () => {
  beforeAll(() => { capture("twice", [{ at: 100, library: "one" }, { at: 101, library: "two" }]); });
  test("is neither one call nor two, unless both give the same answer", () => {
    for (const rule of [count(1), count(1, "orderId"), calls(1), path("exact", refund), path("unordered", refund), path("unordered", refund, refund)]) {
      expect(status("twice", rule), J(rule)).toMatchObject({ status: "inconclusive", score: null, reason: "Two steps carry the same call ID at the same time, so they may describe one call or two." });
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
test("a model call that two libraries recorded does not fill a minimum", () => {
  capture("models", [{ at: 100 }], 2); capture("one-model", [{ at: 100 }]);
  const atLeast = (min: number): Rule => ({ kind: "limit", measure: "modelCalls", min });
  expect(status("models", atLeast(3)).status).toBe("inconclusive");
  expect([2, 3].map(min => status("one-model", atLeast(min)).status)).toEqual(["pass", "fail"]);
});
