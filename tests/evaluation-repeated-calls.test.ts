import { describe, expect, test } from "bun:test";
import { caseNameFor, checkSentence, readCheck, stepNames } from "../app/src/components/evaluations/check-text";
import { limitCheck } from "../src/evaluations/checks/limit";
import type { LimitRule, Rule, Snapshot } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { suggestChecks } from "../src/evaluations/suggest-checks";
import { parseRule } from "../src/evaluations/validation";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { lostArguments, runWith, toolCall } from "./helpers/evaluation-w3-a";

const rule = (max = 2, tool?: string): LimitRule => ({ kind: "limit", measure: "sameCalls", ...(tool ? { tool } : {}), max });
const check = (snapshot: Snapshot, given: Rule = rule()) => { const { status, reason, spanIds } = evaluateRule(given, snapshot); return { status, reason, spanIds }; };
const lookup = (args: unknown = { orderId: 4471 }) => toolCall("lookup_order", args), times = <T,>(count: number, make: () => T) => Array.from({ length: count }, make);

describe("the same call again and again", () => {
  test("a loop is found without naming the tool, and its steps are cited", () => {
    expect(check(runWith([toolCall("policy"), ...times(3, lookup)]))).toEqual({ status: "fail", reason: "lookup_order was called 3 times with the same input. The maximum is 2.", spanIds: ["span-2", "span-3", "span-4"] });
    expect(check(runWith(times(2, lookup)))).toMatchObject({ status: "pass", reason: "lookup_order was called 2 times with the same input." });
    expect(check(runWith(times(2, lookup)), rule(1)).status).toBe("fail");
  });
  test("links to steps with the same tool say which step they open", () => {
    const run = runWith([toolCall("policy"), lookup(), lookup()]);
    expect([...stepNames(run, ["span-1", "span-3"]).values()]).toEqual(["policy", "lookup_order (step 3)"]);
  });
  test("another input is another call, and the order of keys is not an input", () => {
    expect(check(runWith([lookup({ page: 1 }), lookup({ page: 2 }), lookup({ page: 3 })]), rule(1))).toMatchObject({ status: "pass", reason: "No tool was called twice with the same input." });
    expect(check(runWith([lookup({ a: 1, b: { c: 1, d: 2 } }), lookup({ b: { d: 2, c: 1 }, a: 1 })]), rule(1)).status).toBe("fail");
    for (const [one, two] of [[{ id: 1 }, { id: "1" }], [{ ids: [1, 2] }, { ids: [2, 1] }], [{ id: null }, {}]]) expect(check(runWith([lookup(one), lookup(two)]), rule(1)).status).toBe("pass");
    expect(check(runWith([toolCall("a", { id: 1 }), toolCall("b", { id: 1 })]), rule(1)).status).toBe("pass");
  });
  test("one tool can be singled out", () => {
    const run = runWith([...times(3, lookup), toolCall("refund")]);
    expect(check(run, rule(1, "refund"))).toMatchObject({ status: "pass", reason: "refund was not called twice with the same input." });
    expect(check(run, rule(1, "lookup_order")).status).toBe("fail");
    expect(check(run, rule(1, "send_mail"))).toMatchObject({ status: "pass", reason: "send_mail was never called." });
    expect(check(runWith())).toMatchObject({ status: "pass", reason: "No tool was called." });
  });
  test("failed tries count, because a loop often repeats an error", () => {
    expect(check(runWith(times(3, () => ({ ...lookup(), error: true })))).status).toBe("fail");
  });
});

describe("evidence that is not enough", () => {
  const lost = toolCall("lookup_order", {}, { arguments: lostArguments("truncated") });
  test("an unreadable input decides nothing that it could change", () => {
    expect(check(runWith([lookup(), lookup(), lost]))).toEqual({ status: "inconclusive", reason: "The arguments of a call to lookup_order were shortened, so repeats cannot be counted.", spanIds: ["span-3"] });
    expect(check(runWith([lost, lost, lost])).status).toBe("inconclusive");
    // Even if it was the same input, there are only two.
    expect(check(runWith([lookup(), lost]))).toMatchObject({ status: "pass", reason: "No tool was called more than 2 times with the same input." });
    expect(check(runWith([...times(3, lookup), lost])).status).toBe("fail");
    expect(check(runWith([toolCall("other", {}, { arguments: lostArguments("missing") }), lookup(), lookup()])).status).toBe("pass");
  });
  test("a call that two tracing libraries recorded is no repeat, and older evidence decides nothing", () => {
    const pair = runWith([lookup(), lookup()]); pair.tools[1] = { ...pair.tools[1], sameCallAs: pair.tools[0].spanId };
    expect(check(pair, rule(1)).status).toBe("inconclusive");
    expect(check({ ...runWith(times(3, lookup)), toolInventory: undefined })).toMatchObject({ status: "inconclusive", spanIds: [] });
  });
  test("two masked inputs can hide different values", () => {
    const masked = () => lookup({ email: "<EMAIL_ADDRESS>" });
    expect(check(runWith([masked(), masked()]), rule(1)).status).toBe("inconclusive");
  });
  test("a missing step cannot be excluded, but a recorded loop stays a fact", () => {
    const gap = { toolsComplete: false, unrecordedTools: ["web_search"] };
    expect(check(runWith([lookup()], gap)).status).toBe("inconclusive");
    expect(check(runWith([lookup()], gap), rule(1, "lookup_order")).status).toBe("pass");
    expect(check(runWith(times(3, lookup), gap)).status).toBe("fail");
    expect(check(runWith(times(3, lookup), { complete: false })).status).toBe("inconclusive");
    expect(check(runWith(times(3, lookup), { toolInventory: "shed" })).status).toBe("inconclusive");
  });
  test("two steps that may describe one call are not called a repeat", () => {
    const twice = [lookup(), { ...lookup(), startedAt: 100, endedAt: 105, sameCallAs: "span-1" }];
    expect(check(runWith(twice), rule(1)).status).toBe("inconclusive");
    expect(check(runWith(twice), rule(2)).status).toBe("pass");
  });
});

describe("saving and showing it", () => {
  test("needs a whole maximum of at least 1 and takes no minimum", () => {
    expect(limitCheck.parse({ ...rule(1, "refund") })).toEqual(rule(1, "refund"));
    for (const change of [{ max: 0 }, { max: 1.5 }, { max: undefined }, { min: 1 }]) expect(() => parseRule(JSON.parse(JSON.stringify({ ...rule(), ...change })))).toThrow(EvaluationError);
  });
  test("reads as a sentence", () => {
    expect(checkSentence(rule(1))).toBe("No tool is called twice with the same input");
    expect(checkSentence(rule(2))).toBe("No tool is called more than 2 times with the same input");
    expect(checkSentence(rule(1, "refund"))).toBe("refund is not called twice with the same input");
    expect(checkSentence(rule(3, "refund"))).toBe("refund is not called more than 3 times with the same input");
    expect(limitCheck.label(rule(2))).toBe("Calls with the same input: at most 2");
    expect(caseNameFor(rule(2))).toBe("No tool is called more than 2 times with the same input");
    expect(caseNameFor(rule(1, "refund"))).toBe("refund is not called twice with the same input");
    expect(readCheck(rule())).toEqual({ ok: true, rule: rule() });
  });
  test("a run that went in circles suggests it, beside the check of the one tool", () => {
    const loop = suggestChecks(runWith(times(5, () => lookup({ orderId: "4471" }))));
    expect(loop.map(item => [item.selected, item.rule])).toEqual([[true, { kind: "toolCount", name: "lookup_order", groupBy: "orderId", max: 1 }], [false, rule()], [true, { kind: "tools", operation: "required", names: ["lookup_order"] }]]);
    expect(suggestChecks(runWith(times(2, lookup))).some(item => item.rule.kind === "limit" && item.rule.tool === undefined)).toBe(false);
  });
});

describe("what tracers add to an input", () => {
  /** The shape that a LangChain tracer writes for each call. Invented data. */
  const traced = (order: string, step: number, inputs: unknown = { order }) => toolCall("lookup_order", { input_str: `{'order': '${order}'}`, tags: [`seq:step:${step}`], metadata: { langgraph_step: step, langgraph_checkpoint_ns: `tools:${step}`, lc_tool_call_id: `call_${step}` }, inputs, kwargs: { name: null, tool_call_id: `call_${step}` } });
  test("facts about the single call do not hide a loop", () => {
    expect(check(runWith([1, 2, 3, 4].map(step => traced("25", step))))).toMatchObject({ status: "fail", reason: "lookup_order was called 4 times with the same input. The maximum is 2." });
    expect(check(runWith([1, 2, 3].map(step => traced("25", step, null)))).status).toBe("fail");
    expect(check(runWith([1, 2, 3].map(step => traced(String(step), step))), rule(1)).status).toBe("pass");
    expect(check(runWith([1, 2].map(token => lookup({ id: 1, _meta: { progressToken: token } }))), rule(1)).status).toBe("fail");
  });
  test("an unknown frame with the ID of the call decides nothing", () => {
    expect(check(runWith([1, 2].map(id => lookup({ id: 1, context: { tool_call_id: `call_${id}` } }))), rule(1)).status).toBe("inconclusive");
  });
  test("other names for the ID of a call are known too, and a tool with fields of the same name keeps its input", () => {
    for (const name of ["call_id", "callId", "tool_use_id", "toolUseId"]) expect(check(runWith([1, 2].map(id => lookup({ id: 1, [name]: `call_${id}` }))), rule(1)).status).toBe("inconclusive");
    expect(check(runWith(["x", "y"].map(tag => lookup({ input_str: "a", tags: [tag] }))), rule(1)).status).toBe("pass");
  });
  test("a mask in a field name and a shortened text are no equal inputs", () => {
    for (const value of [{ "<EMAIL_ADDRESS>": 1 }, { text: "abc [truncated 300 chars]" }, { text: "abc[500 characters truncated]" }, { text: "abc <truncated>" }]) expect(check(runWith([lookup(value), lookup(value)]), rule(1)).status).toBe("inconclusive");
  });
});

describe("one call in two steps", () => {
  const at = (startedAt: number, endedAt: number, more: object = {}) => ({ ...lookup(), startedAt, endedAt, ...more });
  test("a step inside another with the same input may be the same call", () => {
    expect(check(runWith([at(100, 150), at(110, 115)]), rule(1))).toMatchObject({ status: "inconclusive", reason: "Some steps of lookup_order may describe the same call, so repeats cannot be counted." });
    const pairs = (count: number) => runWith(times(count, () => 0).flatMap((_, index) => [at(100 + index * 100, 150 + index * 100), at(110 + index * 100, 115 + index * 100)]));
    expect(check(pairs(2)).status).toBe("inconclusive");
    expect(check(pairs(3))).toMatchObject({ status: "fail", reason: "lookup_order was called 3 times with the same input. The maximum is 2." });
    // A trace keeps whole milliseconds, so a short call and the step inside it can have no length.
    expect(check(runWith([at(100, 100), at(100, 100)]), rule(1)).status).toBe("inconclusive");
    expect(check(runWith([at(100, 110), at(110, 120)]), rule(1)).status).toBe("fail");
  });
  test("an outer step without an input does not hide what the inner ones prove", () => {
    const calls = times(3, () => 0).flatMap((_, index) => [at(100 + index * 100, 150 + index * 100, { arguments: lostArguments("missing") }), at(110 + index * 100, 115 + index * 100, { sameCallAs: `span-${index * 2 + 1}` })]);
    expect(check(runWith(calls)).status).toBe("fail");
  });
  test("a list that cannot be trusted proves no loop", () => {
    expect(check(runWith([{ ...lookup(), spanId: "one" }, { ...lookup(), spanId: "one" }]), rule(1)).status).toBe("inconclusive");
    expect(check(runWith([{ ...lookup(), endedAt: null }, { ...lookup(), endedAt: null }]), rule(1)).status).toBe("inconclusive");
  });
});
