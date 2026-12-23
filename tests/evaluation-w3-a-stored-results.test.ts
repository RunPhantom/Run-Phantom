import { describe, expect, test } from "bun:test";
import type { CallExpectation, CallsRule, CheckOutcome, JsonSource, Shape, Snapshot, ToolResultEvidence, ValueTest } from "../src/evaluations/protocol";
import { callsCheck } from "../src/evaluations/checks/calls";
import { limitCheck } from "../src/evaluations/checks/limit";
import { shown } from "../src/evaluations/checks/parsing";
import { shapeCheck } from "../src/evaluations/checks/shape";
import { valueCheck } from "../src/evaluations/checks/value";
import { jsonResult, replying, runWith, stored, textResult, toolCall } from "./helpers/evaluation-w3-a";

/** A saved result that was cut in any way loses its score in score distributions, so a certain answer must fit as it is. */
const value = (from: JsonSource, check: ValueTest, snapshot: Snapshot) => valueCheck.evaluate({ kind: "value", from, test: check }, snapshot);
const shape = (from: JsonSource, expected: Shape, snapshot: Snapshot) => shapeCheck.evaluate({ kind: "shape", from, shape: expected }, snapshot);
const calls = (rule: Omit<CallsRule, "kind">, snapshot: Snapshot) => callsCheck.evaluate({ kind: "calls", ...rule }, snapshot);
const lookups = (...results: ToolResultEvidence[]) => runWith(results.map(result => toolCall("lookup", {}, { result })));

describe("values from several calls", () => {
  const from = (choice: "any" | "every" | "last", path = "status"): JsonSource => ({ in: "toolResult", tool: "lookup", path, calls: choice });
  const pending = jsonResult({ status: "pending" }), empty = jsonResult({}), text = textResult("pending");
  test("a call that lacks the path adds no value and costs no score", () => {
    const table: Array<[ToolResultEvidence[], unknown]> = [
      [[pending, empty], ["pending"]], [[empty, pending], ["pending"]], [[pending, pending], ["pending", "pending"]], [[pending, empty, jsonResult({ status: null })], ["pending", null]],
      [[pending, text], ["pending"]], [[empty, empty], null], [[text, text], null], [[empty], null],
    ];
    for (const [results, actual] of table) {
      const checks = [value(from("any"), { is: "equals", value: "done" }, lookups(...results)), shape(from("any"), { type: "number" }, lookups(...results))];
      for (const outcome of checks) {
        expect(outcome.status).toBe("fail");
        expect(stored(outcome)).toMatchObject({ score: 0, truncated: false, redacted: false, actual });
      }
    }
  });
  test("every and last keep their score when a path is absent", () => {
    for (const choice of ["every", "last"] as const) expect(stored(value(from(choice), { is: "exists" }, lookups(pending, empty)))).toMatchObject({ score: 0, truncated: false, redacted: false, actual: null });
    expect(stored(value(from("every"), { is: "exists" }, lookups(pending, pending)))).toMatchObject({ score: 1, truncated: false, redacted: false, actual: ["pending", "pending"] });
  });
});

describe("reasons", () => {
  /** Quotes take two bytes in JSON and Japanese characters take three, so characters alone do not measure a reason. */
  const letters = ["n", '"', "語", "🙂"];
  const paths = letters.flatMap(letter => [1, 79, 80, 81, 520, 700, 1024].map(length => letter.repeat(Math.floor(length / letter.length))).filter(path => path));
  const names = letters.map(letter => letter.repeat(Math.floor(128 / new TextEncoder().encode(letter).byteLength)));
  const complete = (outcome: CheckOutcome, status: string, ...phrases: string[]) => {
    expect(outcome.status).toBe(status as "fail");
    expect(stored(outcome)).toMatchObject({ reason: outcome.reason, redacted: false });
    expect(outcome.reason).toEndWith(".");
    for (const phrase of phrases) expect(outcome.reason).toContain(phrase);
    for (const letter of letters) expect(outcome.reason).not.toContain(letter.repeat(81));
  };
  test("an absent path is named as absent at every length", () => {
    for (const path of paths) {
      const rule = valueCheck.parse({ kind: "value", from: { in: "responseJson", path }, test: { is: "exists" } }), outcome = valueCheck.evaluate(rule, replying("{}"));
      complete(outcome, "fail", "is absent.");
      expect(stored(outcome)).toMatchObject({ truncated: false, redacted: false, score: 0 });
    }
  });
  test("a long tool name and a long path fit together, whatever the check finds", () => {
    for (const tool of names) for (const path of paths) for (const choice of ["any", "every", "last"] as const) for (const source of ["toolArgument", "toolResult"] as const) {
      const from: JsonSource = { in: source, tool, path, calls: choice };
      const run = (held: unknown, result: ToolResultEvidence = jsonResult(held)) => runWith([1, 2].map(() => toolCall(tool, held, { result })));
      complete(value(from, { is: "exists" }, run({})), "fail", "is absent.");
      complete(value(from, { is: "equals", value: { [names[0]]: { [names[1]]: 1 } } }, run({ [path]: { [names[0]]: { [names[1]]: null } } })), "fail", "is null, not a number.");
      complete(shape(from, { type: "object", fields: { [names[0]]: { type: "array", items: { type: "object", fields: { [names[2]]: { type: "boolean" } } } } } }, run({ [path]: { [names[0]]: [{ [names[2]]: "x" }] } })), "fail", "is text. Expected true or false.");
      if (source === "toolResult") complete(value(from, { is: "exists" }, run({}, textResult("x"))), "fail", "is absent.");
      complete(value({ ...from, calls: "last" }, { is: "exists" }, runWith([toolCall(tool, { [path]: 1 }, { startedAt: 0, endedAt: 1, result: jsonResult({ [path]: 1 }) }), toolCall(tool, {}, { startedAt: 0, endedAt: 1, result: jsonResult({}) })])), "inconclusive", "overlap");
    }
  });
  test("two nested field names of 120 characters keep the explanation", () => {
    const [outer, inner] = ["外", "内"].map(letter => letter.repeat(120));
    const expected: Shape = { type: "object", fields: { [outer]: { type: "object", fields: { [inner]: { type: "string" } } } } };
    complete(shape({ in: "responseJson", path: "" }, expected, replying(JSON.stringify({ [outer]: { [inner]: 5 } }))), "fail", "is a number. Expected text.");
    complete(shape({ in: "responseJson", path: "" }, expected, replying(JSON.stringify({ [outer]: {} }))), "fail", "is missing.");
    let deep: Shape = { type: "string" }, held: unknown = 5;
    for (let depth = 1; depth < 8; depth++) { deep = { type: "object", fields: { [outer]: deep } }; held = { [outer]: held }; }
    complete(shape({ in: "responseJson", path: "" }, deep, replying(JSON.stringify(held))), "fail", "is a number. Expected text.");
  });
  test("tool paths and limits name long tools without losing the explanation", () => {
    const longest = letters.map(letter => (index: number) => letter.repeat(Math.floor(120 / new TextEncoder().encode(letter).byteLength)) + index);
    for (const name of longest) {
      const seven = [0, 1, 2, 3, 4, 5, 6].map(name), [a, b, c, d] = seven, ran = (...tools: string[]) => runWith(tools.map(tool => toolCall(tool, { [a]: { [b]: { [c]: { [d]: 1 } } } })));
      const named = (...tools: string[]): CallExpectation[] => tools.map(tool => ({ name: tool }));
      complete(calls({ order: "any", extra: "forbid", calls: named(...seven) }, ran(a)), "fail", "was never called.");
      complete(calls({ order: "any", extra: "forbid", calls: named(a) }, ran(...seven)), "fail", "was called but is not in the expected path.");
      complete(calls({ order: "any", extra: "forbid", calls: named(a) }, ran(a, a)), "fail", "was called 2 times. Expected 1.");
      complete(calls({ order: "same", extra: "forbid", calls: named(a, a) }, runWith([0, 1].map(() => toolCall(a, {}, { startedAt: 0, endedAt: 1 })))), "inconclusive", "overlap, so their order is unclear.");
      complete(calls({ order: "same", extra: "forbid", calls: named(a, b) }, ran(b, a)), "fail", "Step 1 was");
      const args = (held: unknown): CallExpectation => ({ name: b, args: { match: "exact", value: held } });
      complete(calls({ order: "same", extra: "allow", calls: [{ name: a }, args({ [a]: { [b]: { [c]: { [d]: 1 } } } })] }, ran(b, a)), "fail", "was not called with the expected arguments after");
      complete(calls({ order: "any", extra: "forbid", calls: [args({ [a]: { [b]: { [c]: { [d]: 2 } } } })] }, ran(b)), "fail", "is different.");
      complete(calls({ order: "any", extra: "forbid", calls: [args({})] }, runWith([toolCall(b, {}, { arguments: undefined })])), "inconclusive", "were not captured, so this path cannot be confirmed.");
      for (const measure of ["toolCalls", "toolTimeTotalMs", "toolTimeSlowestMs"] as const) complete(limitCheck.evaluate({ kind: "limit", measure, tool: a, min: 1e300 }, ran(a, a)), "fail", "The minimum is 1e+300.");
      complete(limitCheck.evaluate({ kind: "limit", measure: "toolTimeTotalMs", tool: a, max: 1 }, ran(b)), "inconclusive", "was never called, so it has no time to compare.");
    }
  });
  test("a name is shortened in the middle only when it needs more than 80 bytes of JSON", () => {
    for (const name of ["", "refund", "n".repeat(79), "n".repeat(80), '"'.repeat(40), "語".repeat(26)]) expect(shown(name)).toBe(name);
    expect(shown("n".repeat(81))).toBe(`${"n".repeat(39)}…${"n".repeat(38)}`);
    expect(shown(`order.${"x".repeat(200)}.postalCode`)).toMatch(/^order\.x+…x+\.postalCode$/);
    for (const name of ['"'.repeat(41), "語".repeat(27), "🙂".repeat(300), "\ud83d".repeat(30)]) {
      const short = shown(name), size = new TextEncoder().encode(JSON.stringify(short)).byteLength - 2;
      expect(short).toContain("…");
      expect(size).toBeLessThanOrEqual(80);
      expect(size).toBeGreaterThan(70);
      expect([...short].every(character => character === "…" || name.startsWith(character))).toBe(true);
    }
  });
});

describe("cited steps", () => {
  test("no outcome cites more steps than a saved result keeps", () => {
    for (const count of [4, 5, 6, 20]) {
      const run = runWith(Array.from({ length: count }, () => toolCall("a", { v: 1 }))), from = { in: "toolArgument", tool: "a", path: "v" } as const, expected = Array.from({ length: count }, () => ({ name: "a" }));
      const outcomes: CheckOutcome[] = [
        value({ ...from, calls: "every" }, { is: "equals", value: 1 }, run), value({ ...from, calls: "any" }, { is: "equals", value: 2 }, run), shape({ ...from, calls: "every" }, { type: "integer" }, run),
        calls({ order: "same", extra: "forbid", calls: expected }, run), calls({ order: "any", extra: "forbid", calls: expected }, run), calls({ order: "any", extra: "forbid", calls: [{ name: "b" }] }, run),
        calls({ order: "same", extra: "allow", calls: [{ name: "b" }, { name: "a" }] }, runWith([...run.tools, toolCall("b", {}, { spanId: "last", startedAt: 900, endedAt: 901 })])),
        ...(["toolCalls", "toolTimeTotalMs", "toolTimeSlowestMs"] as const).flatMap(measure => [1, 1000].map(max => limitCheck.evaluate({ kind: "limit", measure, max }, run))),
      ];
      for (const outcome of outcomes) {
        expect(outcome.spanIds).not.toHaveLength(0);
        expect(new Set(outcome.spanIds).size).toBe(outcome.spanIds!.length);
        expect(stored(outcome)).toMatchObject({ truncated: false, redacted: false, score: outcome.status === "pass" ? 1 : 0 });
      }
      const together = runWith(Array.from({ length: count }, (_, index) => toolCall("a", { v: index }, { startedAt: 0, endedAt: 1 }))), unclear = value({ ...from, calls: "last" }, { is: "equals", value: 1 }, together);
      expect(stored(unclear)).toMatchObject({ status: "inconclusive", truncated: false, redacted: false });
      expect(unclear.spanIds).toHaveLength(Math.min(count, 5));
    }
  });
});
