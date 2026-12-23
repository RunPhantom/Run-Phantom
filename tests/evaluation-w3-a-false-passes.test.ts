import { describe, expect, test } from "bun:test";
import type { CallsRule, LimitRule, Shape, ShapeRule, Snapshot, ToolResultEvidence, ValueRule, ValueTest } from "../src/evaluations/protocol";
import { callsCheck } from "../src/evaluations/checks/calls";
import { limitCheck } from "../src/evaluations/checks/limit";
import { shapeCheck } from "../src/evaluations/checks/shape";
import { valueCheck } from "../src/evaluations/checks/value";
import { jsonResult, lostArguments, lostResult, replying, runWith, textResult, toolCall } from "./helpers/evaluation-w3-a";

/** One block for each false pass that the check logic can rule out by itself. */
type AnyRule = CallsRule | LimitRule | ShapeRule | ValueRule;
function evaluate(rule: AnyRule, snapshot: Snapshot) {
  if (rule.kind === "calls") return callsCheck.evaluate(rule, snapshot);
  if (rule.kind === "limit") return limitCheck.evaluate(rule, snapshot);
  if (rule.kind === "shape") return shapeCheck.evaluate(rule, snapshot);
  return valueCheck.evaluate(rule, snapshot);
}
const refundIs = (check: ValueTest, calls: "any" | "every" | "last" = "every", source: "toolArgument" | "toolResult" = "toolResult", path = "status"): ValueRule =>
  ({ kind: "value", from: { in: source, tool: "refund", path, calls }, test: check });
/** Every rule here passes on `healthy`, so a changed status below comes from the evidence alone. */
const toolRules: AnyRule[] = [
  { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "refund" }] }, { kind: "calls", order: "any", extra: "allow", calls: [{ name: "refund", args: { match: "partial", value: { amount: 5 } } }] },
  { kind: "limit", measure: "toolCalls", tool: "delete_account", max: 0 }, { kind: "limit", measure: "toolCalls", max: 1 }, { kind: "limit", measure: "toolTimeTotalMs", max: 100 }, { kind: "limit", measure: "toolTimeSlowestMs", tool: "refund", max: 100 },
  ...(["any", "every", "last"] as const).flatMap((calls): AnyRule[] => [refundIs({ is: "equals", value: "ok" }, calls), refundIs({ is: "atMost", number: 5 }, calls, "toolArgument", "amount"), { kind: "shape", from: { in: "toolResult", tool: "refund", path: "status", calls }, shape: { type: "string" } }]),
  refundIs({ is: "notContains", text: "error" }),
];
const healthy = runWith([toolCall("refund", { amount: 5 }, { result: jsonResult({ status: "ok" }) })]);

test("the rules used below pass on a healthy run", () => {
  for (const rule of toolRules) expect(evaluate(rule, healthy)).toMatchObject({ status: "pass" });
});

describe("the model asked for a tool that has no step", () => {
  const { toolInventory: _inventory, ...unreconciled } = healthy;
  const { toolInventory: _absent, ...nothingRecorded } = runWith();
  const cases: Array<[string, Snapshot]> = [
    ["no step was recorded at all", { ...nothingRecorded, toolsComplete: false }], ["one of two requests has a step", { ...unreconciled, toolsComplete: false }], ["the requests could not be read", { ...nothingRecorded, toolsComplete: false, truncated: true }],
    ["the run was saved before requests were matched", unreconciled], ["an empty run was saved before requests were matched", nothingRecorded], ["the inventory claims to be reconciled but is incomplete", { ...healthy, toolsComplete: false }],
    ["the count and the list disagree", { ...healthy, metrics: { ...healthy.metrics, toolCalls: 2 } }], ["the count is unknown", { ...healthy, metrics: { ...healthy.metrics, toolCalls: null } }],
    ["one step is listed twice", runWith([healthy.tools[0], healthy.tools[0]])], ["a step has no usable name", runWith([healthy.tools[0], toolCall("")])], ["a step has no end", runWith([{ ...healthy.tools[0], endedAt: null }])], ["a step ends before it starts", runWith([{ ...healthy.tools[0], endedAt: 1 }])], ["a step has no start", runWith([{ ...healthy.tools[0], startedAt: null }])], ["a step has no time at all", runWith([{ ...healthy.tools[0], startedAt: null, endedAt: null }])],
    ...([["startedAt", -Infinity], ["startedAt", NaN], ["endedAt", Infinity], ["endedAt", NaN]] as const).map(([field, time]): [string, Snapshot] => [`a step has ${field} ${time}`, runWith([{ ...healthy.tools[0], [field]: time }])]),
    ["the trace has no end", { ...healthy, complete: false }], ["the result came from a prompt run", { ...healthy, origin: "promptRun" }],
  ];
  for (const [name, snapshot] of cases) test(name, () => {
    for (const rule of toolRules) expect(evaluate(rule, snapshot).status).toBe("inconclusive");
  });
});

test("one real call never satisfies two expected calls", () => {
  const refund = { name: "refund", args: { match: "partial" as const, value: { amount: 5 } } };
  for (const order of ["same", "any"] as const) for (const extra of ["allow", "forbid"] as const) {
    expect(evaluate({ kind: "calls", order, extra, calls: [refund, refund] }, healthy).status).toBe("fail");
    expect(evaluate({ kind: "calls", order, extra, calls: [{ name: "refund" }, refund] }, healthy).status).toBe("fail");
  }
});

test("unreadable arguments are never taken as a match", () => {
  const rule = (count: number): CallsRule => ({ kind: "calls", order: "any", extra: "allow", calls: Array.from({ length: count }, () => ({ name: "refund", args: { match: "exact" as const, value: { amount: 5 } } })) });
  const run = runWith([toolCall("refund", { amount: 5 }), toolCall("refund", {}, { arguments: lostArguments("redacted") }), toolCall("refund", { amount: 5 })]);
  expect([1, 2, 3, 4].map(count => evaluate(rule(count), run).status)).toEqual(["pass", "pass", "inconclusive", "fail"]);
});

test("not containing text never passes because nothing was captured", () => {
  const rule = refundIs({ is: "notContains", text: "error" });
  const evidence: Array<ToolResultEvidence | undefined> = [undefined, lostResult("missing"), lostResult("shed"), lostResult("redacted"), lostResult("truncated"), lostResult("withheld"), lostResult("invalid"), lostResult("incomplete"), jsonResult({ status: "[REDACTED]" })];
  for (const result of evidence) {
    expect(evaluate(rule, runWith([toolCall("refund", {}, { result })])).status).toBe("inconclusive");
    expect(evaluate(rule, runWith([healthy.tools[0], toolCall("refund", {}, { result })])).status).toBe("inconclusive");
  }
  expect(evaluate(rule, runWith([toolCall("lookup")])).status).toBe("fail");
  expect(evaluate(rule, runWith()).status).toBe("fail");
  for (const snapshot of [replying(null), replying("fine", false)]) expect(evaluate({ kind: "value", from: { in: "response" }, test: { is: "notContains", text: "error" } }, snapshot).status).toBe("inconclusive");
});

test("a typo in a path fails every test", () => {
  const tests: ValueTest[] = [{ is: "equals", value: null }, { is: "oneOf", values: [null] }, { is: "contains", text: "a" }, { is: "notContains", text: "a" }, { is: "startsWith", text: "a" }, { is: "endsWith", text: "a" }, { is: "containsAny", texts: ["a"] }, { is: "pattern", pattern: "a{any}" },
    { is: "atLeast", number: 0 }, { is: "atMost", number: 0 }, { is: "between", min: 0, max: 0 }, { is: "length", max: 0 }, { is: "type", type: "null" }, { is: "exists" }];
  for (const check of tests) for (const path of ["statsu", "status.code", "0", "toString"]) {
    expect(evaluate(refundIs(check, "every", "toolResult", path), healthy).status).toBe("fail");
    expect(evaluate({ kind: "value", from: { in: "responseJson", path }, test: check }, replying('{"status":"ok"}')).status).toBe("fail");
  }
  expect(evaluate({ kind: "shape", from: { in: "responseJson", path: "statsu" }, shape: { type: "any", nullable: true } }, replying('{"status":"ok"}')).status).toBe("fail");
});

test("text and numbers are not equal, and a number that is too long is not decided", () => {
  const equals = (value: unknown): ValueRule => ({ kind: "value", from: { in: "responseJson", path: "total" }, test: { is: "equals", value } });
  expect(evaluate(equals(129), replying('{"total":"129"}')).status).toBe("fail");
  expect(evaluate(equals("129"), replying('{"total":129}')).status).toBe("fail");
  expect(evaluate(equals(9007199254740992), replying('{"total":9007199254740993}')).status).toBe("inconclusive");
});

test("an empty list is disclosed in the label and can be refused", () => {
  const rule: ShapeRule = { kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "array", items: { type: "object", fields: { price: { type: "number" } } } } };
  expect(evaluate(rule, replying("[]")).status).toBe("pass");
  expect(shapeCheck.label(rule)).toContain("an empty list is allowed");
  expect(evaluate({ ...rule, shape: { type: "array", items: { type: "any" }, minItems: 1 } }, replying("[]")).status).toBe("fail");
});

test("a result that was dropped for size affects only the checks that read it", () => {
  const run = runWith([toolCall("refund", { amount: 5 }, { result: lostResult("shed") })]);
  const affected = toolRules.filter(rule => (rule.kind === "value" || rule.kind === "shape") && rule.from.in === "toolResult");
  for (const rule of toolRules) expect(evaluate(rule, run).status).toBe(affected.includes(rule) ? "inconclusive" : "pass");
});

test("a reason never repeats captured text, wherever it was captured", () => {
  const marker = "MARKER-7f3a", held = { [marker]: marker, status: marker, amount: marker, list: [marker, { [marker]: 1 }] };
  const run = { ...runWith([toolCall("refund", held, { result: jsonResult(held) }), toolCall("refund", held, { result: textResult(marker) })]), output: { value: JSON.stringify(held), spanId: "reply", source: "agentRoot" as const, complete: true } };
  const tests: ValueTest[] = [{ is: "equals", value: { status: "x" } }, { is: "oneOf", values: ["x"] }, { is: "contains", text: "x" }, { is: "notContains", text: marker }, { is: "startsWith", text: "x" }, { is: "endsWith", text: "x" }, { is: "containsAny", texts: ["x"] }, { is: "pattern", pattern: "x{any}" },
    { is: "atLeast", number: 1 }, { is: "atMost", number: 1 }, { is: "between", min: 0, max: 1 }, { is: "length", max: 1 }, { is: "type", type: "number" }, { is: "exists" }];
  const shapes: Array<Record<string, Shape>> = [{ status: { type: "number" } }, { list: { type: "array", items: { type: "string" } } }, { list: { type: "array", items: { type: "any" }, maxItems: 1 } }, { status: { type: "string", oneOf: ["x"] } }, { missing: { type: "any" } }];
  const rules: AnyRule[] = [
    ...tests.flatMap((check): AnyRule[] => ["", "status", "list", "list.0", "absent"].flatMap((path): AnyRule[] => [{ kind: "value", from: { in: "responseJson", path }, test: check }, refundIs(check, "every", "toolArgument", path), refundIs(check, "any", "toolResult", path), refundIs(check, "last", "toolResult", path)])),
    ...tests.map((check): AnyRule => ({ kind: "value", from: { in: "response" }, test: check })),
    ...shapes.map((fields): AnyRule => ({ kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "object", fields } })),
    { kind: "shape", from: { in: "toolArgument", tool: "refund", path: "", calls: "every" }, shape: { type: "object", fields: {}, extra: "forbid" } },
    ...(["exact", "partial"] as const).flatMap((match): AnyRule[] => [{}, { status: "x" }, { list: ["x"] }, { list: ["x", {}] }, { gone: 1 }].flatMap((value): AnyRule[] => (["same", "any"] as const).map(order => ({ kind: "calls", order, extra: "forbid", calls: [{ name: "refund", args: { match, value } }, { name: "refund" }] })))),
  ];
  let failed = 0;
  for (const rule of rules) {
    const outcome = evaluate(rule, run);
    expect(outcome.reason).not.toContain(marker);
    expect(outcome.reason.length).toBeGreaterThan(10);
    if (outcome.status === "fail") failed++;
  }
  expect(failed).toBeGreaterThan(200);
});

test("a check on the reply does not depend on tool evidence", () => {
  const { toolInventory: _inventory, ...older } = replying('{"status":"ok"}');
  expect(evaluate({ kind: "value", from: { in: "responseJson", path: "status" }, test: { is: "equals", value: "ok" } }, { ...older, toolsComplete: false }).status).toBe("pass");
});
