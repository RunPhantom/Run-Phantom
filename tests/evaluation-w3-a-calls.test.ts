import { describe, expect, test } from "bun:test";
import type { CallExpectation, CallsRule, Snapshot, Status } from "../src/evaluations/protocol";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { CALLS_LIMITS, callsCheck } from "../src/evaluations/checks/calls";
import { firstDifference, ignoreTree } from "../src/evaluations/checks/json-difference";
import { givenArguments, lostArguments, randomFrom, runWith, toolCall } from "./helpers/evaluation-w3-a";

const parse = (rule: Record<string, unknown>) => callsCheck.parse({ kind: "calls", order: "any", extra: "forbid", ...rule });
type Options = Partial<Pick<CallsRule, "order" | "extra">>;
const evaluate = (calls: CallExpectation[], snapshot: Snapshot, options: Options = {}) => callsCheck.evaluate({ kind: "calls", order: "any", extra: "forbid", calls, ...options }, snapshot);
const status = (calls: CallExpectation[], snapshot: Snapshot, options?: Options) => evaluate(calls, snapshot, options).status;
const exact = (name: string, value: unknown, ignore?: string[]): CallExpectation => ({ name, args: { match: "exact", value, ...(ignore ? { ignore } : {}) } });
const partial = (name: string, value: unknown, ignore?: string[]): CallExpectation => ({ name, args: { match: "partial", value, ...(ignore ? { ignore } : {}) } });
const named = (...names: string[]): CallExpectation[] => names.map(name => ({ name }));
const ran = (...names: string[]) => runWith(names.map(name => toolCall(name)));
const at = (name: string, startedAt: number, endedAt: number, args: unknown = {}) => toolCall(name, args, { startedAt, endedAt });

describe("saving a tool path", () => {
  test("rebuilds the rule without adding empty options", () => {
    const rule: CallsRule = { kind: "calls", order: "same", extra: "allow", calls: [{ name: "lookup" }, exact("refund", { id: 1 }), partial("refund", {}, ["requestId", "meta.at"])] };
    expect(callsCheck.parse({ ...rule })).toEqual(rule);
    expect(JSON.parse(JSON.stringify(callsCheck.parse({ ...rule })))).toEqual(rule);
    expect(parse({ calls: [exact("refund", null)] }).calls[0].args).toEqual({ match: "exact", value: null });
    expect(parse({ calls: [{ name: "refund", args: { match: "partial", value: { a: 1 }, ignore: [] } }] }).calls[0].args).toEqual({ match: "partial", value: { a: 1 } });
  });
  test("malformed paths are refused", () => {
    for (const rule of [{}, { calls: [] }, { calls: named("a"), order: "sorted" }, { calls: named("a"), extra: "ignore" }, { calls: ["refund"] }, { calls: [{ name: " refund" }] }, { calls: [{ name: "refund", args: null }] }, { calls: [{ name: "refund", args: { match: "exact" } }] },
      { calls: [{ name: "refund", args: { match: "some", value: {} } }] }, { calls: [{ name: "refund", args: { match: "exact", value: { password: "x" } } }] }, { calls: [exact("refund", {}, [""])] }, { calls: [exact("refund", {}, ["a..b"])] }, { calls: [exact("refund", {}, ["__proto__"])] },
      { calls: [{ name: "refund", args: { match: "exact", value: {}, ignore: null } }] }, { calls: named("a"), note: "x" }, { calls: [{ name: "refund", min: 1 }] }]) {
      expect(() => parse(rule)).toThrow(EvaluationError);
    }
  });
  test("limits hold at, below and above their boundary", () => {
    expect(CALLS_LIMITS.MAX_CALLS).toBe(20);
    for (const count of [19, 20]) expect(parse({ calls: named(...Array<string>(count).fill("refund")) })).toBeObject();
    expect(() => parse({ calls: named(...Array<string>(21).fill("refund")) })).toThrow(/20/);
    const ignored = (count: number) => [exact("refund", {}, Array.from({ length: count }, (_, index) => `f${index}`))];
    for (const count of [CALLS_LIMITS.MAX_IGNORED - 1, CALLS_LIMITS.MAX_IGNORED]) expect(parse({ calls: ignored(count) })).toBeObject();
    expect(() => parse({ calls: ignored(CALLS_LIMITS.MAX_IGNORED + 1) })).toThrow(EvaluationError);
    // Four values of 4,094 characters and their quotes fill 16 KiB exactly.
    const filled = (last: number) => [4094, 4094, 4094, last].map(length => exact("refund", "x".repeat(length)));
    for (const last of [4093, 4094]) expect(parse({ calls: filled(last) })).toBeObject();
    expect(() => parse({ calls: [...filled(4094), exact("refund", 1)] })).toThrow(/16384/);
    expect(() => parse({ calls: [exact("refund", "x".repeat(4095))] })).toThrow(EvaluationError);
    for (const segments of [31, 32]) expect(parse({ calls: [exact("refund", {}, [Array(segments).fill("a").join(".")])] })).toBeObject();
    expect(() => parse({ calls: [exact("refund", {}, [Array(33).fill("a").join(".")])] })).toThrow(EvaluationError);
  });
  test("ignored paths count towards the same total as expected arguments", () => {
    // A path of 1,022 characters takes 1,024 with its quotes, and the empty object takes 2. So 16 paths fill 16 KiB when the last one has 1,020.
    const ignoring = (count: number, last: number) => exact("refund", {}, [...Array<number>(count - 1).fill(1022), last].map(length => "p".repeat(length)));
    const quarter = exact("refund", "x".repeat(4094));
    const paths: Array<(last: number) => CallExpectation[]> = [last => [ignoring(16, last)], last => [quarter, quarter, ignoring(8, last)], last => [ignoring(8, last), quarter, quarter]];
    for (const calls of paths) {
      for (const last of [1019, 1020]) expect(parse({ calls: calls(last) })).toBeObject();
      expect(() => parse({ calls: calls(1021) })).toThrow(/ignored paths.*16384/);
    }
    expect(() => parse({ calls: Array.from({ length: 20 }, () => ignoring(20, 1022)) })).toThrow(/16384/);
  });
});

describe("any order", () => {
  test("one real call can satisfy only one expected call", () => {
    const refund = partial("refund", { orderId: "4471" });
    expect(status([refund, refund], runWith([toolCall("refund", { orderId: "4471" })]))).toBe("fail");
    expect(status([refund, refund], runWith([toolCall("refund", { orderId: "4471" })]), { extra: "allow" })).toBe("fail");
    expect(status([refund, refund], runWith([toolCall("refund", { orderId: "4471" }), toolCall("refund", { orderId: "4471", again: true })]))).toBe("pass");
  });
  test("overlapping partial matches are paired correctly in every listing order", () => {
    const loose = partial("refund", {}), strict = partial("refund", { orderId: 1 });
    const one = toolCall("refund", { orderId: 1 }), two = toolCall("refund", { orderId: 2 });
    for (const expected of [[loose, strict], [strict, loose]]) for (const calls of [[one, two], [two, one]]) {
      expect(status(expected, runWith(calls))).toBe("pass");
      expect(status(expected, runWith([two, two]))).toBe("fail");
    }
    // Greedy pairing gives the loose expectation the only call that the second strict one needs.
    expect(status([strict, strict, loose], runWith([one, two, two]))).toBe("fail");
  });
  test("a second refund is named as the extra call", () => {
    const outcome = evaluate(named("lookup", "refund"), ran("lookup", "refund", "refund"));
    expect(outcome).toMatchObject({ status: "fail", spanIds: ["span-3"], actual: ["lookup", "refund", "refund"] });
    expect(outcome.reason).toBe("refund was called 2 times. Expected 1.");
    expect(status(named("lookup", "refund"), ran("lookup", "refund", "refund"), { extra: "allow" })).toBe("pass");
  });
  test("reasons name the missing call, the unlisted call and the argument that differs", () => {
    expect(evaluate(named("lookup", "check", "refund"), ran("lookup", "refund")).reason).toBe("check was never called.");
    expect(evaluate(named("lookup"), ran("lookup", "delete_account")).reason).toBe("delete_account was called but is not in the expected path.");
    expect(evaluate(named("check", "refund"), ran("refund", "refund")).reason).toBe("check was never called. refund was called 2 times. Expected 1.");
    const wrong = evaluate([exact("refund", { amountUsd: 100, order: { id: 1 } })], runWith([toolCall("refund", { amountUsd: 129, order: { id: 1 } })]));
    expect(wrong).toMatchObject({ status: "fail", actual: 129, expected: 100, spanIds: ["span-1"] });
    expect(wrong.reason).toBe("refund call 1: argument amountUsd is different.");
    expect(evaluate([exact("refund", { a: 1 })], runWith([toolCall("refund", { a: 1, marker: 2 })])).reason).toBe("refund call 1: the arguments have a field that was not expected.");
    expect(evaluate([exact("refund", { a: 1 })], runWith([toolCall("refund", {})])).reason).toBe("refund call 1: argument a is missing.");
    expect(evaluate([exact("refund", 5)], runWith([toolCall("refund", 6)])).reason).toBe("refund call 1: the arguments are different.");
    expect(evaluate([exact("refund", { ids: [1, 2] })], runWith([toolCall("refund", { ids: [1] })])).reason).toBe("refund call 1: argument ids has a different number of entries.");
  });
  test("ignored arguments are removed from both sides", () => {
    const run = runWith([toolCall("refund", { orderId: 1, requestId: "new" })]);
    expect(status([exact("refund", { orderId: 1, requestId: "old" })], run)).toBe("fail");
    expect(status([exact("refund", { orderId: 1, requestId: "old" }, ["requestId"])], run)).toBe("pass");
    expect(status([exact("refund", { orderId: 1 }, ["requestId"])], run)).toBe("pass");
    expect(status([exact("refund", { orderId: 2, requestId: "old" }, ["requestId"])], run)).toBe("fail");
  });
  test("text and number arguments differ", () => {
    expect(status([partial("refund", { amount: 129 })], runWith([toolCall("refund", { amount: "129" })]))).toBe("fail");
  });
});

describe("unreadable arguments", () => {
  const one = partial("refund", { orderId: 1 });
  const lost = toolCall("refund", {}, { arguments: lostArguments("redacted") });
  test("are inconclusive when they could change the answer and ignored when they cannot", () => {
    expect(status([one, one, one], runWith([toolCall("refund", { orderId: 1 }), lost, toolCall("refund", { orderId: 1 })]))).toBe("inconclusive");
    expect(status([one], runWith([toolCall("refund", { orderId: 1 }), lost]), { extra: "allow" })).toBe("pass");
    expect(status([one], runWith([toolCall("refund", { orderId: 2 }), lost]), { extra: "allow" })).toBe("inconclusive");
    expect(status([one, one], runWith([toolCall("refund", { orderId: 2 }), lost]))).toBe("fail");
    expect(status(named("refund", "refund"), runWith([lost, lost]))).toBe("pass");
    expect(status([one], runWith([lost, lost]))).toBe("fail");
    expect(status([partial("other", { orderId: 1 })], runWith([lost]))).toBe("fail");
    expect(evaluate([one], runWith([lost])).reason).toBe("The arguments of refund call 1 were redacted, so this path cannot be confirmed.");
  });
  test("covers every way that arguments can be unusable", () => {
    for (const evidence of [undefined, ...(["missing", "withheld", "redacted", "truncated", "invalid", "incomplete"] as const).map(lostArguments),
      { ...givenArguments({ orderId: 1 }), source: null }, givenArguments({ orderId: 1, note: "[TRUNCATED]" }), givenArguments(undefined)]) {
      for (const order of ["same", "any"] as const) expect(status([one], runWith([toolCall("refund", {}, { arguments: evidence })]), { order })).toBe("inconclusive");
    }
  });
});

describe("same order", () => {
  test("compares position and tolerates listed extras only when allowed", () => {
    const path = named("lookup", "check", "refund");
    expect(status(path, ran("lookup", "check", "refund"), { order: "same" })).toBe("pass");
    expect(status(path, ran("check", "lookup", "refund"), { order: "same" })).toBe("fail");
    expect(status(path, ran("check", "lookup", "refund"), { order: "any" })).toBe("pass");
    expect(status(path, ran("lookup", "email", "check", "refund"), { order: "same" })).toBe("fail");
    expect(status(path, ran("lookup", "email", "check", "refund", "refund"), { order: "same", extra: "allow" })).toBe("pass");
    expect(status(path, ran("refund", "lookup", "check"), { order: "same", extra: "allow" })).toBe("fail");
    expect(evaluate(path, ran("check", "lookup", "refund"), { order: "same" }).reason).toBe("Step 1 was check. Expected lookup.");
    expect(evaluate(path, ran("refund", "lookup", "check"), { order: "same", extra: "allow" })).toMatchObject({ reason: "refund was not called after check.", spanIds: ["span-1"] });
    expect(evaluate([{ name: "check" }, exact("refund", { id: 1 })], runWith([toolCall("refund", { id: 1 }), toolCall("check"), toolCall("refund", { id: 2 })]), { order: "same", extra: "allow" }).reason).toBe("refund was not called with the expected arguments after check.");
  });
  test("the same tool in the wrong order fails on its arguments", () => {
    const path = [exact("refund", { id: 1 }), exact("refund", { id: 2 })];
    const run = runWith([toolCall("refund", { id: 2 }), toolCall("refund", { id: 1 })]);
    expect(status(path, run)).toBe("pass");
    expect(evaluate(path, run, { order: "same" })).toMatchObject({ status: "fail", reason: "refund call 1: argument id is different.", actual: 2, expected: 1 });
  });
  test("overlapping calls are inconclusive unless no pairing exists at all", () => {
    const path = named("lookup", "refund");
    const overlapping = runWith([at("lookup", 0, 20), at("refund", 10, 30)]);
    expect(status(path, overlapping, { order: "same" })).toBe("inconclusive");
    expect(status(path, overlapping)).toBe("pass");
    expect(status(path, runWith([at("lookup", 0, 10), at("refund", 10, 30)]), { order: "same" })).toBe("pass");
    expect(status(path, runWith([at("lookup", 5, 5), at("refund", 5, 9)]), { order: "same" })).toBe("inconclusive");
    expect(status(named("lookup", "email"), overlapping, { order: "same" })).toBe("fail");
    expect(status(path, runWith([at("lookup", 0, 20), at("refund", 10, 30), at("refund", 12, 30)]), { order: "same" })).toBe("fail");
    // The reason names the two calls that overlap, not the clear ones before them.
    expect(evaluate(named("lookup", "refund", "refund"), runWith([at("lookup", 0, 5), at("refund", 10, 30), at("refund", 12, 30)]), { order: "same" })).toMatchObject({ status: "inconclusive", spanIds: ["span-2", "span-3"], reason: "refund call 1 and refund call 2 overlap, so their order is unclear." });
  });
  test("calls that overlap beside the path do not blur it when extras are allowed", () => {
    const allow = { order: "same", extra: "allow" } as const;
    expect(status(named("lookup", "refund"), runWith([at("log", 0, 50), at("trace", 5, 40), at("lookup", 10, 20), at("refund", 30, 45)]), allow)).toBe("pass");
    expect(status(named("lookup", "refund"), runWith([at("lookup", 0, 10), at("lookup", 5, 15), at("refund", 20, 30)]), allow)).toBe("pass");
    expect(status(named("lookup", "refund"), runWith([at("refund", 0, 9), at("log", 0, 50), at("lookup", 10, 20)]), allow)).toBe("fail");
  });
  test("a chain is found even when the first matching call ends too late", () => {
    const run = runWith([at("lookup", 0, 100), at("lookup", 10, 20), at("refund", 30, 40)]);
    expect(status(named("lookup", "refund"), run, { order: "same", extra: "allow" })).toBe("pass");
  });
  test("of two calls with the same end, the one that took time can still be followed at that moment", () => {
    const run = [at("lookup", 0, 10), at("lookup", 10, 10), at("refund", 10, 20)];
    for (const calls of [run, [...run].reverse()]) {
      expect(evaluate(named("lookup", "refund"), runWith(calls.map((call, index) => ({ ...call, spanId: `s${index}` }))), { order: "same", extra: "allow" }).status).toBe("pass");
    }
    expect(status(named("lookup", "refund"), runWith(run.slice(1)), { order: "same", extra: "allow" })).toBe("inconclusive");
  });
});

describe("agreement with an exhaustive reference", () => {
  const values: unknown[] = [{}, { a: 1 }, { a: 1, b: 2 }, { a: 2 }, { z: 9 }, 5];
  type Known = { name: string; value: unknown };
  const fits = (call: Known, expected: CallExpectation) => call.name === expected.name && (!expected.args || firstDifference(call.value, expected.args.value, expected.args.match, ignoreTree([])) === null);
  /** Tries every assignment of real calls to expected calls. */
  function holds(rule: Pick<CallsRule, "order" | "extra" | "calls">, run: Known[], row = 0, used: number[] = []): boolean {
    if (row === rule.calls.length) return rule.extra === "allow" || used.length === run.length;
    return run.some((call, index) => !used.includes(index) && (rule.order === "any" || index > (used.at(-1) ?? -1)) && fits(call, rule.calls[row]) && holds(rule, run, row + 1, [...used, index]));
  }
  function worlds(run: Array<Known | { name: string }>): Known[][] {
    return run.reduce<Known[][]>((all, call) => all.flatMap(known => "value" in call ? [[...known, call]] : values.map(value => [...known, { name: call.name, value }])), [[]]);
  }
  test("passes only if every reading of the unreadable calls passes, and fails only if none does", () => {
    const pick = randomFrom(20261222), seen: Record<Status, number> = { pass: 0, fail: 0, inconclusive: 0 };
    const name = () => ["refund", "lookup"][pick(4) === 0 ? 1 : 0];
    for (let round = 0; round < 3000; round++) {
      const calls = Array.from({ length: 1 + pick(3) }, (): CallExpectation => { const value = values[pick(4)]; return pick(4) === 0 ? { name: name() } : pick(2) ? exact(name(), value) : partial(name(), value); });
      const run = Array.from({ length: pick(5) }, () => pick(4) === 0 ? { name: name() } : { name: name(), value: values[pick(4)] });
      const rule = { order: pick(2) ? "same" as const : "any" as const, extra: pick(2) ? "allow" as const : "forbid" as const, calls };
      const answers = new Set(worlds(run).map(world => holds(rule, world)));
      const reference: Status = answers.size === 2 ? "inconclusive" : answers.has(true) ? "pass" : "fail";
      const snapshot = runWith(run.map(call => "value" in call ? toolCall(call.name, call.value) : toolCall(call.name, {}, { arguments: lostArguments("missing") })));
      const verdict = status(calls, snapshot, rule);
      expect({ rule, run, verdict }).toEqual({ rule, run, verdict: reference });
      seen[verdict]++;
    }
    expect(Math.min(seen.pass, seen.fail, seen.inconclusive)).toBeGreaterThan(100);
  });
  test("with overlapping calls, a pass or a fail holds for every order the times allow", () => {
    const pick = randomFrom(31), seen: Record<Status, number> = { pass: 0, fail: 0, inconclusive: 0 };
    const orders = (run: Array<Known & { start: number; end: number }>): Array<typeof run> => run.length === 0 ? [[]] : run.flatMap((first, index) => {
      const rest = run.filter((_, other) => other !== index);
      return rest.some(other => other.end <= first.start && other.start < first.start) ? [] : orders(rest).map(tail => [first, ...tail]);
    });
    for (let round = 0; round < 3000; round++) {
      const calls = Array.from({ length: 1 + pick(3) }, () => ({ name: ["refund", "lookup", "check"][pick(3)] }));
      const run = Array.from({ length: pick(5) }, () => { const start = pick(12); return { name: ["refund", "lookup", "check"][pick(3)], value: {}, start, end: start + pick(4) }; });
      const rule = { order: "same" as const, extra: pick(2) ? "allow" as const : "forbid" as const, calls };
      const answers = new Set(orders(run).map(order => holds(rule, order)));
      const verdict = status(calls, runWith(run.map(call => at(call.name, call.start, call.end))), rule);
      if (verdict !== "inconclusive") expect({ rule, run, answers: [...answers] }).toEqual({ rule, run, answers: [verdict === "pass"] });
      seen[verdict]++;
    }
    expect(Math.min(seen.pass, seen.fail, seen.inconclusive)).toBeGreaterThan(50);
  });
});

test("labels and schema describe the path", () => {
  const label = (calls: CallExpectation[], options: Options = {}) => callsCheck.label({ kind: "calls", order: "any", extra: "forbid", calls, ...options });
  expect(label(named("lookup", "refund"), { order: "same" })).toBe("Tool path in the same order, no other calls: lookup, refund");
  expect(label([exact("refund", { a: 1 }), partial("email", {}, ["id"])], { extra: "allow" })).toBe("Tool path in any order, other calls allowed: refund (all arguments), email (some arguments, ignoring id)");
  expect(callsCheck).toMatchObject({ kind: "calls", version: "calls:2", schema: { type: "object", additionalProperties: false, required: ["kind", "order", "extra", "calls"] } });
});
