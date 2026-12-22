import { describe, expect, test } from "bun:test";
import type { Snapshot, ValueRule, ValueSource, ValueTest } from "../src/evaluations/protocol";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { VALUE_LIMITS, valueCheck } from "../src/evaluations/checks/value";
import { jsonResult, lostArguments, lostResult, replying, runWith, textResult, toolCall } from "./helpers/evaluation-w3-a";

const parse = (from: unknown, check: unknown) => valueCheck.parse({ kind: "value", from, test: check });
const evaluate = (from: ValueSource, check: ValueTest, snapshot: Snapshot) => valueCheck.evaluate({ kind: "value", from, test: check }, snapshot);
const status = (from: ValueSource, check: ValueTest, snapshot: Snapshot) => evaluate(from, check, snapshot).status;
const json = (path = ""): ValueSource => ({ in: "responseJson", path });
const argument = (path: string, calls: "any" | "every" | "last" = "every"): ValueSource => ({ in: "toolArgument", tool: "refund", path, calls });
const result = (path: string, calls: "any" | "every" | "last" = "every"): ValueSource => ({ in: "toolResult", tool: "refund", path, calls });
const onJson = (check: ValueTest, value: unknown) => status(json("v"), check, replying(JSON.stringify({ v: value })));

describe("saving a value check", () => {
  test("rebuilds every source and test without adding empty options", () => {
    const sources: ValueSource[] = [{ in: "response" }, json("order.status"), json(), argument("amountUsd", "any"), result("", "last")];
    for (const from of sources) {
      const rule = parse(from, { is: "contains", text: "ok" });
      expect(rule).toEqual({ kind: "value", from, test: { is: "contains", text: "ok" } });
      expect(parse(rule.from, rule.test)).toEqual(rule);
    }
    const tests: ValueTest[] = [{ is: "equals", value: null }, { is: "equals", value: { a: [1] } }, { is: "oneOf", values: ["a", 1, null] }, { is: "contains", text: "a" }, { is: "notContains", text: "a" },
      { is: "startsWith", text: "a", ignoreCase: true }, { is: "endsWith", text: "a" }, { is: "containsAny", texts: ["a", "b"], ignoreCase: true }, { is: "pattern", pattern: "a{any}" },
      { is: "atLeast", number: -1.5 }, { is: "atMost", number: 0 }, { is: "between", min: -1, max: 1 }, { is: "length", min: 1 }, { is: "length", max: 0 }, { is: "length", min: 1, max: 2 }, { is: "type", type: "null" }, { is: "exists" }];
    for (const check of tests) {
      const rule = parse(json("a"), check);
      expect(rule.test).toEqual(check);
      expect(JSON.stringify(rule)).not.toContain("undefined");
      expect(JSON.parse(JSON.stringify(rule))).toEqual(rule);
    }
  });
  test("not containing text on a tool must cover every call", () => {
    for (const source of [argument("note"), result("note")]) {
      expect(parse(source, { is: "notContains", text: "error" })).toBeObject();
      for (const calls of ["any", "last"]) expect(() => parse({ ...source, calls }, { is: "notContains", text: "error" })).toThrow(/every/);
    }
  });
  test("number tests on plain response text are refused and point to a pattern", () => {
    for (const check of [{ is: "atLeast", number: 1 }, { is: "atMost", number: 1 }, { is: "between", min: 1, max: 2 }]) {
      expect(() => parse({ in: "response" }, check)).toThrow(/pattern/);
      expect(parse(json("a"), check)).toBeObject();
    }
  });
  test("a test that no evidence could fail is refused", () => {
    expect(() => parse(json("a"), { is: "pattern", pattern: "{any}{any}" })).toThrow(/any text/);
    for (const pattern of ["{number}", "{word}{space}{integer}", "{any}{word}", "{any}!"]) expect(parse(json("a"), { is: "pattern", pattern })).toBeObject();
    expect(() => parse(json("a"), { is: "length", min: 0 })).toThrow(/every length/);
    expect(() => parse({ in: "response" }, { is: "type", type: "string" })).toThrow(/always text/);
    expect(() => parse(json("a"), { is: "length" })).toThrow(EvaluationError);
    for (const is of ["contains", "startsWith", "endsWith", "notContains"]) expect(() => parse(json("a"), { is, text: "" })).toThrow(EvaluationError);
    expect(() => parse(json("a"), { is: "containsAny", texts: ["ok", ""] })).toThrow(EvaluationError);
  });
  test("malformed rules are refused", () => {
    const from = json("a");
    for (const check of [null, {}, { is: "matches" }, { is: "equals" }, { is: "oneOf", values: [] }, { is: "contains", text: 5 }, { is: "contains", text: "a", ignoreCase: false }, { is: "contains", text: "a", ignoreCase: null },
      { is: "atLeast", number: "5" }, { is: "atLeast", number: NaN }, { is: "atLeast", number: Infinity }, { is: "between", min: 2, max: 1 }, { is: "between", min: 1 }, { is: "length", min: -1 }, { is: "length", min: 1.5 }, { is: "length", max: 1.5 }, { is: "length", max: -1 }, { is: "length", min: 2, max: 1 }, { is: "length", min: null, max: 1 },
      { is: "type", type: "text" }, { is: "exists", value: true }, { is: "pattern", pattern: "{digits}" }, { is: "equals", value: 1, ignoreCase: true }, { is: "equals", value: "[REDACTED]" }]) {
      expect(() => parse(from, check)).toThrow(EvaluationError);
    }
    expect(() => parse(from, { is: "pattern", pattern: "{digits}" })).toThrow(/{integer}/);
    for (const source of [null, {}, { in: "input" }, { in: "input", tool: "refund", path: "a", calls: "any" }, { in: "response", path: "a" }, { in: "responseJson" }, { in: "responseJson", path: "a..b" }, { in: "responseJson", path: "__proto__" }, { in: "responseJson", path: "user.password" },
      { in: "toolResult", tool: "refund", path: "a" }, { in: "toolResult", tool: " refund", path: "a", calls: "any" }, { in: "toolResult", tool: "refund", path: "a", calls: "all" }, { in: "toolResult", tool: "refund", path: "a", calls: "any", match: "all" }]) {
      expect(() => parse(source, { is: "exists" })).toThrow(EvaluationError);
    }
    expect(() => valueCheck.parse({ kind: "value", from, test: { is: "exists" }, note: "x" })).toThrow(EvaluationError);
  });
  test("limits hold at, below and above their boundary", () => {
    const values = (count: number) => Array.from({ length: count }, (_, index) => `v${index}`);
    for (const count of [VALUE_LIMITS.MAX_CHOICES - 1, VALUE_LIMITS.MAX_CHOICES]) {
      expect(parse(json("a"), { is: "oneOf", values: values(count) })).toBeObject();
      expect(parse(json("a"), { is: "containsAny", texts: values(count) })).toBeObject();
    }
    expect(() => parse(json("a"), { is: "oneOf", values: values(VALUE_LIMITS.MAX_CHOICES + 1) })).toThrow(EvaluationError);
    expect(() => parse(json("a"), { is: "containsAny", texts: values(VALUE_LIMITS.MAX_CHOICES + 1) })).toThrow(EvaluationError);
    // JSON.stringify adds two quotes, and the shared limit covers the serialized value.
    for (const length of [4093, 4094]) expect(parse(json("a"), { is: "contains", text: "a".repeat(length) })).toBeObject();
    expect(() => parse(json("a"), { is: "contains", text: "a".repeat(4095) })).toThrow(EvaluationError);
    for (const segments of [31, 32]) expect(parse(json(Array(segments).fill("a").join(".")), { is: "exists" })).toBeObject();
    expect(() => parse(json(Array(33).fill("a").join(".")), { is: "exists" })).toThrow(EvaluationError);
    for (const length of [1023, 1024]) expect(parse(json("a".repeat(length)), { is: "exists" })).toBeObject();
    expect(() => parse(json("a".repeat(1025)), { is: "exists" })).toThrow(EvaluationError);
    expect(parse(json("a"), { is: "pattern", pattern: "a".repeat(256) })).toBeObject();
    expect(() => parse(json("a"), { is: "pattern", pattern: "a".repeat(257) })).toThrow(EvaluationError);
  });
  test("a minimum may equal the maximum and then accepts one value", () => {
    for (const [check, good, bad] of [[{ is: "between", min: 5, max: 5 }, 5, [4, 6]], [{ is: "length", min: 5, max: 5 }, "a".repeat(5), ["a".repeat(4), "a".repeat(6)]], [{ is: "length", min: 0, max: 0 }, "", ["a"]]] as Array<[ValueTest, unknown, unknown[]]>) {
      expect(parse(json("v"), check).test).toEqual(check);
      expect(onJson(check, good)).toBe("pass");
      for (const other of bad) expect(onJson(check, other)).toBe("fail");
    }
  });
});

describe("value tests", () => {
  test("text and numbers are never equal", () => {
    expect(onJson({ is: "equals", value: 129 }, 129)).toBe("pass");
    expect(onJson({ is: "equals", value: 129 }, "129")).toBe("fail");
    expect(onJson({ is: "equals", value: "129" }, 129)).toBe("fail");
    expect(onJson({ is: "oneOf", values: [1, 2] }, "1")).toBe("fail");
    expect(onJson({ is: "oneOf", values: ["1", 1] }, 1)).toBe("pass");
    expect(onJson({ is: "equals", value: { a: [1, null] } }, { a: [1, null] })).toBe("pass");
    expect(onJson({ is: "equals", value: { a: 1 } }, { a: 1, b: 2 })).toBe("fail");
    for (const check of [{ is: "atLeast", number: 1 }, { is: "atMost", number: 100 }, { is: "between", min: 1, max: 100 }] as const) {
      const outcome = evaluate(json("v"), check, replying('{"v":"12"}'));
      expect(outcome.status).toBe("fail");
      expect(outcome.reason).toContain("The value is text, not a number");
      for (const value of [null, true, [12], { v: 12 }]) expect(onJson(check, value)).toBe("fail");
    }
  });
  test("number bounds include their limit and compare the recorded decimals", () => {
    expect([99, 100, 100.01].map(value => onJson({ is: "atMost", number: 100 }, value))).toEqual(["pass", "pass", "fail"]);
    expect([99.99, 100, 101].map(value => onJson({ is: "atLeast", number: 100 }, value))).toEqual(["fail", "pass", "pass"]);
    expect([0.09, 0.1, 0.2, 0.3, 0.31].map(value => onJson({ is: "between", min: 0.1, max: 0.3 }, value))).toEqual(["fail", "pass", "pass", "pass", "fail"]);
    expect(onJson({ is: "atMost", number: -1 }, -0.5)).toBe("fail");
    expect(status(json("v"), { is: "atMost", number: 0.3 }, replying('{"v":0.30000000000000004}'))).toBe("fail");
  });
  test("a number that cannot be held exactly is inconclusive for every test", () => {
    for (const token of ["9007199254740993", "0.1234567890123456789", "1e400", "1e-400"]) {
      for (const check of [{ is: "atLeast", number: 1 }, { is: "equals", value: Number(token) === Infinity ? 0 : Number(token) }, { is: "exists" }] as ValueTest[]) {
        expect(status(json("v"), check, replying(`{"v":${token}}`))).toBe("inconclusive");
      }
    }
    expect(status(json("v"), { is: "atLeast", number: 1 }, replying('{"v":9007199254740992}'))).toBe("pass");
  });
  test("text tests read text only, so another type never passes them", () => {
    const table: Array<[ValueTest, string, string]> = [
      [{ is: "contains", text: "end" }, "pending", "done"], [{ is: "notContains", text: "end" }, "done", "pending"], [{ is: "startsWith", text: "pe" }, "pending", "open"], [{ is: "endsWith", text: "ing" }, "pending", "ingot"],
      [{ is: "containsAny", texts: ["x", "nd"] }, "pending", "done"], [{ is: "pattern", pattern: "p{word}" }, "pending", "open"],
    ];
    for (const [check, good, bad] of table) {
      expect(onJson(check, good)).toBe("pass");
      expect(onJson(check, bad)).toBe("fail");
      for (const other of [5, null, true, ["pending"], { status: "pending" }]) expect(onJson(check, other)).toBe("fail");
    }
  });
  test("case matters unless the rule says otherwise", () => {
    for (const [plain, folded] of [[{ is: "contains", text: "REFUND" }, true], [{ is: "startsWith", text: "REFUND" }, true], [{ is: "endsWith", text: "SENT" }, true], [{ is: "containsAny", texts: ["REFUND"] }, true], [{ is: "pattern", pattern: "REFUND{any}" }, true]] as Array<[ValueTest, true]>) {
      expect(onJson(plain, "Refund sent")).toBe("fail");
      expect(onJson({ ...plain, ignoreCase: folded } as ValueTest, "Refund sent")).toBe("pass");
    }
    expect(onJson({ is: "notContains", text: "ERROR", ignoreCase: true }, "an error")).toBe("fail");
  });
  test("length counts characters or entries and refuses other types", () => {
    expect([1, 2, 3, 4].map(size => onJson({ is: "length", min: 2, max: 3 }, "🙂".repeat(size)))).toEqual(["fail", "pass", "pass", "fail"]);
    expect([0, 1, 2].map(size => onJson({ is: "length", max: 1 }, Array(size).fill(0)))).toEqual(["pass", "pass", "fail"]);
    for (const value of [5, null, { length: 2 }]) expect(onJson({ is: "length", min: 0, max: 5 }, value)).toBe("fail");
  });
  test("types are JSON types and a whole number is also a number", () => {
    const values = { string: "a", number: 1.5, integer: 2, boolean: false, null: null, array: [], object: {} };
    for (const type of ["string", "number", "integer", "boolean", "null", "array", "object"] as const) {
      for (const [name, value] of Object.entries(values)) {
        const accepted = name === type || type === "number" && name === "integer";
        expect([type, name, onJson({ is: "type", type }, value)]).toEqual([type, name, accepted ? "pass" : "fail"]);
      }
    }
  });
  test("exists passes for null and fails for an absent path or a blank response", () => {
    for (const value of [null, "", " ", 0, false]) expect(onJson({ is: "exists" }, value)).toBe("pass");
    expect(status(json("typo"), { is: "exists" }, replying('{"v":1}'))).toBe("fail");
    expect(status({ in: "response" }, { is: "exists" }, replying("hello"))).toBe("pass");
    for (const blank of ["", " \n"]) expect(status({ in: "response" }, { is: "exists" }, replying(blank))).toBe("fail");
  });
  test("text above 16 KiB is not decided by a pattern", () => {
    const rule: ValueTest = { is: "pattern", pattern: "a{any}" };
    expect(status({ in: "response" }, rule, replying("a".repeat(16 * 1024)))).toBe("pass");
    expect(status({ in: "response" }, rule, replying("a".repeat(16 * 1024 + 1)))).toBe("inconclusive");
  });
  test("a saved pattern that no longer parses decides nothing", () => {
    expect(status({ in: "response" }, { is: "pattern", pattern: "{digits}" }, replying("{digits}"))).toBe("inconclusive");
  });
  test("reasons say what was found and where", () => {
    const table: Array<[ValueTest, unknown, string]> = [
      [{ is: "length", min: 3 }, "ab", "The text has 2 characters. The minimum is 3."], [{ is: "length", max: 0 }, ["a"], "The list has 1 entry. The maximum is 0."], [{ is: "length", max: 1 }, 5, "The value is a number, not text or a list."],
      [{ is: "equals", value: 1 }, 2, "The value is not the expected value."], [{ is: "equals", value: { a: { b: 1 } } }, { a: { b: "1" } }, "The value at a.b is text, not a number."], [{ is: "equals", value: { a: 1 } }, {}, "The value at a is missing."],
      [{ is: "equals", value: {} }, { a: 1 }, "The value has a field that was not expected."], [{ is: "equals", value: { a: {} } }, { a: { b: 1 } }, "The value at a has a field that was not expected."],
      [{ is: "type", type: "integer" }, 1.5, "The value is not a whole number."], [{ is: "type", type: "integer" }, "1", "The value is text."], [{ is: "type", type: "string" }, 1, "The value is a number."],
    ];
    for (const [check, held, reason] of table) expect(evaluate(json("v"), check, replying(JSON.stringify({ v: held })))).toMatchObject({ status: "fail", reason: `Response JSON, v: ${reason}` });
    expect(evaluate(json(), { is: "equals", value: 1 }, replying("2")).reason).toBe("Response JSON: The value is not the expected value.");
    const run = runWith([toolCall("refund", { a: 1 }, { result: jsonResult(1) }), toolCall("refund", { a: 5 }, { result: jsonResult({}) })]);
    expect(evaluate(argument("a"), { is: "atMost", number: 1 }, run).reason).toBe("refund call 2 input, a: The value is above the maximum of 1.");
    expect(evaluate(result("a", "last"), { is: "exists" }, run).reason).toBe("refund call 2 result: a is absent.");
    expect(evaluate(argument("a", "any"), { is: "atMost", number: 0 }, run).reason).toBe("None of the 2 calls to refund meets this check. refund call 1 input, a: The value is above the maximum of 0.");
    expect(evaluate(argument("a"), { is: "exists" }, run).reason).toBe("All 2 calls to refund meet this check.");
  });
});

describe("where the value comes from", () => {
  test("a response that is missing, shortened, redacted or unfinished is inconclusive", () => {
    for (const snapshot of [replying(null), replying("done", false), replying("[REDACTED]"), replying("x [TRUNCATED]"), { ...replying("done"), complete: false }]) {
      expect(status({ in: "response" }, { is: "notContains", text: "error" }, snapshot)).toBe("inconclusive");
      expect(status(json(), { is: "exists" }, snapshot)).toBe("inconclusive");
    }
  });
  test("a complete response that is not JSON fails and duplicate keys stay undecided", () => {
    expect(status(json("v"), { is: "notContains", text: "x" }, replying("plain text"))).toBe("fail");
    expect(status(json("v"), { is: "equals", value: 1 }, replying('{"v":2,"v":1}'))).toBe("inconclusive");
    expect(status(json(), { is: "equals", value: "done" }, replying('"done"'))).toBe("pass");
  });
  test("a number with many zeros is read in time that grows with its length", () => {
    // Quadratic work takes seconds at this length and linear work about a millisecond, so the limit is not sensitive to a busy machine.
    const zeros = "0".repeat(64 * 1024);
    for (const [reply, expected] of [[`0.1${zeros}1`, "inconclusive"], [`1${zeros}1`, "inconclusive"], [`0.1${zeros}`, "pass"], [`0.${zeros}`, "pass"], [`[${"100100,".repeat(9000)}1]`, "pass"]] as const) {
      const before = performance.now(), found = status(json(), { is: "exists" }, replying(reply));
      expect([reply.slice(0, 8), found, performance.now() - before < 500]).toEqual([reply.slice(0, 8), expected, true]);
    }
  });
  test("any, every and last choose between captured calls", () => {
    const run = runWith([toolCall("refund", { amount: 5 }), toolCall("other", { amount: 1 }), toolCall("refund", { amount: 50 })]);
    const small: ValueTest = { is: "atMost", number: 10 }, large: ValueTest = { is: "atLeast", number: 40 };
    expect(["any", "every", "last"].map(calls => status(argument("amount", calls as "any"), small, run))).toEqual(["pass", "fail", "fail"]);
    expect(["any", "every", "last"].map(calls => status(argument("amount", calls as "any"), large, run))).toEqual(["pass", "fail", "pass"]);
    expect(evaluate(argument("amount"), small, run)).toMatchObject({ actual: 50, expected: 10, spanIds: ["span-3"] });
    expect(evaluate(argument("amount", "any"), small, run)).toMatchObject({ actual: 5, spanIds: ["span-1"] });
  });
  test("an unreadable call decides nothing unless another call already settles it", () => {
    const small: ValueTest = { is: "atMost", number: 10 };
    const good = toolCall("refund", { amount: 5 }), bad = toolCall("refund", { amount: 50 }), lost = toolCall("refund", {}, { arguments: lostArguments("redacted") });
    expect(status(argument("amount", "any"), small, runWith([good, lost]))).toBe("pass");
    expect(status(argument("amount", "any"), small, runWith([bad, lost]))).toBe("inconclusive");
    expect(status(argument("amount", "every"), small, runWith([good, lost]))).toBe("inconclusive");
    expect(status(argument("amount", "every"), small, runWith([bad, lost]))).toBe("fail");
    expect(status(argument("amount", "last"), small, runWith([bad, lost]))).toBe("inconclusive");
    expect(status(argument("amount", "last"), small, runWith([lost, good]))).toBe("pass");
  });
  test("overlapping calls have no last call unless they agree", () => {
    const at = (startedAt: number, endedAt: number, amount: number) => toolCall("refund", { amount }, { startedAt, endedAt });
    const small: ValueTest = { is: "atMost", number: 10 }, from = argument("amount", "last");
    expect(status(from, small, runWith([at(0, 100, 50), at(10, 20, 5)]))).toBe("inconclusive");
    expect(status(from, small, runWith([at(0, 100, 5), at(10, 20, 5)]))).toBe("pass");
    expect(status(from, small, runWith([at(0, 100, 50), at(10, 20, 50)]))).toBe("fail");
    expect(status(from, small, runWith([at(0, 15, 50), at(10, 20, 5)]))).toBe("pass");
    expect(status(from, small, runWith([at(10, 10, 5), at(10, 10, 50)]))).toBe("inconclusive");
    expect(status(from, small, runWith([at(0, 5, 50), at(10, 30, 5), at(12, 20, 50), at(40, 50, 5)]))).toBe("pass");
  });
  test("an overlapping call that ends at the same moment is not known to be the last one", () => {
    const at = (startedAt: number, endedAt: number, amount: number) => toolCall("refund", { amount }, { startedAt, endedAt });
    const small: ValueTest = { is: "atMost", number: 10 }, from = argument("amount", "last"), last = (...calls: Array<ReturnType<typeof at>>) => status(from, small, runWith(calls));
    expect(last(at(0, 10, 50), at(5, 10, 5))).toBe("inconclusive");
    expect(last(at(0, 10, 50), at(5, 11, 5))).toBe("pass");
    expect(last(at(0, 10, 50), at(5, 9, 5))).toBe("inconclusive");
    expect(last(at(0, 10, 5), at(5, 10, 5))).toBe("pass");
    // A call that starts when the other one ends is later, even if it takes no time.
    expect(last(at(0, 10, 50), at(10, 10, 5))).toBe("pass");
    expect(last(at(0, 10, 5), at(10, 10, 50))).toBe("fail");
    // Calls that start together have no order, as in a tool path.
    expect(last(at(10, 10, 50), at(10, 12, 5))).toBe("inconclusive");
  });
  test("a plain-text result can be read only at the empty path", () => {
    const run = runWith([toolCall("refund", {}, { result: textResult("refund pending") })]);
    expect(status(result(""), { is: "contains", text: "pending" }, run)).toBe("pass");
    expect(status(result("status"), { is: "exists" }, run)).toBe("fail");
    expect(status(result("length"), { is: "exists" }, run)).toBe("fail");
    expect(status(result("status"), { is: "equals", value: "pending" }, runWith([toolCall("refund", {}, { result: jsonResult({ status: "pending" }) })]))).toBe("pass");
  });
  test("results that are missing, shed, redacted, shortened or never captured are inconclusive", () => {
    for (const evidence of [undefined, ...(["missing", "withheld", "redacted", "truncated", "invalid", "incomplete", "shed"] as const).map(lostResult),
      { ...jsonResult({ status: "ok" }), source: null }, { ...jsonResult({ status: "ok" }), format: null }, jsonResult({ status: "ok", note: "[TRUNCATED]" }), { ...textResult("x"), value: 5 }]) {
      const run = runWith([toolCall("refund", {}, { result: evidence })]);
      for (const check of [{ is: "notContains", text: "error" }, { is: "exists" }, { is: "equals", value: "ok" }] as ValueTest[]) expect(status(result("status"), check, run)).toBe("inconclusive");
    }
  });
});

describe("labels and schema", () => {
  test("every rule has a plain sentence", () => {
    const label = (rule: Omit<ValueRule, "kind">) => valueCheck.label({ kind: "value", ...rule });
    expect(label({ from: { in: "response" }, test: { is: "notContains", text: "sorry", ignoreCase: true } })).toBe('Response does not contain "sorry", ignoring case');
    expect(label({ from: { in: "response" }, test: { is: "contains", text: "sorry" } })).toBe('Response contains "sorry"');
    expect(label({ from: json("order.total"), test: { is: "between", min: 1, max: 5 } })).toBe("Response JSON order.total is between 1 and 5");
    expect(label({ from: argument("amountUsd"), test: { is: "atMost", number: 100 } })).toBe("Every refund call: input amountUsd is at most 100");
    expect(label({ from: result("", "last"), test: { is: "oneOf", values: ["ok", 1] } })).toBe('Last refund call: result is one of "ok", 1');
    expect(label({ from: result("a", "any"), test: { is: "length", min: 1 } })).toBe("At least one refund call: result a has a length of at least 1");
  });
  test("the schema lists the kind, sources and tests that parse accepts", () => {
    const text = JSON.stringify(valueCheck.schema);
    for (const word of ["value", "response", "responseJson", "toolArgument", "toolResult", "equals", "oneOf", "contains", "notContains", "startsWith", "endsWith", "containsAny", "pattern", "atLeast", "atMost", "between", "length", "type", "exists"]) expect(text).toContain(`"${word}"`);
    expect(valueCheck).toMatchObject({ kind: "value", version: "value:1", schema: { type: "object", additionalProperties: false, required: ["kind", "from", "test"] } });
  });
});

describe("the Turkish dotless i", () => {
  const response: ValueSource = { in: "response" };
  test("is a letter of its own when case is ignored", () => {
    // "sınır" is a border and "sinir" is a nerve.
    expect(status(response, { is: "contains", text: "sinir", ignoreCase: true }, replying("sınır"))).toBe("fail");
    expect(status(response, { is: "notContains", text: "sinir", ignoreCase: true }, replying("sınır"))).toBe("pass");
    expect(status(response, { is: "containsAny", texts: ["kisa"], ignoreCase: true }, replying("kısa"))).toBe("fail");
    expect(status(response, { is: "pattern", pattern: "Durum: kisa", ignoreCase: true }, replying("Durum: kısa"))).toBe("fail");
    expect(status(response, { is: "contains", text: "sınır", ignoreCase: true }, replying("Sınır"))).toBe("pass");
    expect(status(response, { is: "contains", text: "INFO", ignoreCase: true }, replying("info"))).toBe("pass");
  });
});
