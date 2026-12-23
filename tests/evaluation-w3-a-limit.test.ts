import { describe, expect, test } from "bun:test";
import type { LimitRule, Snapshot } from "../src/evaluations/protocol";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { limitCheck } from "../src/evaluations/checks/limit";
import { runWith, toolCall } from "./helpers/evaluation-w3-a";

const parse = (rule: Record<string, unknown>) => limitCheck.parse({ kind: "limit", ...rule });
const evaluate = (rule: Omit<LimitRule, "kind">, snapshot: Snapshot) => limitCheck.evaluate({ kind: "limit", ...rule }, snapshot);
const status = (rule: Omit<LimitRule, "kind">, snapshot: Snapshot) => evaluate(rule, snapshot).status;
const timed = (name: string, startedAt: number, endedAt: number) => toolCall(name, {}, { startedAt, endedAt });

describe("saving a limit", () => {
  test("rebuilds the rule without adding empty bounds", () => {
    for (const rule of [{ measure: "modelCalls", max: 3 }, { measure: "toolCalls", tool: "refund", min: 1 }, { measure: "toolCalls", max: 0 }, { measure: "toolTimeTotalMs", min: 0.5, max: 0.5 }, { measure: "toolTimeSlowestMs", tool: "refund", max: 1500.25 }]) {
      expect(parse(rule)).toEqual({ kind: "limit", ...rule } as LimitRule);
    }
  });
  test("needs a bound that some run could miss", () => {
    expect(() => parse({ measure: "toolCalls" })).toThrow(/minimum or a maximum/);
    expect(() => parse({ measure: "toolCalls", min: 0 })).toThrow(/minimum of 0/);
    expect(parse({ measure: "toolCalls", min: 0, max: 2 })).toBeObject();
  });
  test("a tool is accepted only for the tool measures", () => {
    expect(() => parse({ measure: "modelCalls", tool: "refund", max: 1 })).toThrow(/tool/);
    for (const measure of ["toolCalls", "toolTimeTotalMs", "toolTimeSlowestMs"]) expect(parse({ measure, tool: "refund", max: 1 })).toBeObject();
  });
  test("malformed limits are refused", () => {
    for (const rule of [{ max: 1 }, { measure: "tokens", max: 1 }, { measure: "toolCalls", max: 1.5 }, { measure: "modelCalls", max: -1 }, { measure: "toolCalls", max: "1" }, { measure: "toolCalls", min: 3, max: 2 }, { measure: "toolTimeTotalMs", max: Infinity }, { measure: "toolCalls", min: null, max: 1 },
      { measure: "toolCalls", max: 1, tool: "" }, { measure: "toolCalls", max: 1, tool: null }, { measure: "toolCalls", max: 1, name: "refund" }]) {
      expect(() => parse(rule)).toThrow(EvaluationError);
    }
  });
});

describe("measuring", () => {
  test("counts pass at and inside both bounds", () => {
    const run = (count: number) => runWith([toolCall("lookup"), ...Array.from({ length: count }, () => toolCall("refund"))]);
    expect([0, 1, 2, 3].map(count => status({ measure: "toolCalls", tool: "refund", min: 1, max: 2 }, run(count)))).toEqual(["fail", "pass", "pass", "fail"]);
    expect([0, 1, 2].map(count => status({ measure: "toolCalls", max: 2 }, run(count)))).toEqual(["pass", "pass", "fail"]);
    expect(status({ measure: "toolCalls", tool: "delete_account", max: 0 }, run(1))).toBe("pass");
    expect(evaluate({ measure: "toolCalls", tool: "refund", max: 1 }, run(2))).toMatchObject({ actual: 2, expected: { max: 1 }, reason: "refund was called 2 times. The maximum is 1.", spanIds: ["span-2", "span-3"] });
  });
  test("model calls come from their own count, which older runs do not have", () => {
    expect([1, 2, 3].map(modelCalls => status({ measure: "modelCalls", min: 2, max: 2 }, runWith([], { modelCalls })))).toEqual(["fail", "pass", "fail"]);
    const { modelCalls: _missing, ...older } = runWith();
    for (const snapshot of [older, runWith([], { modelCalls: null }), runWith([], { modelCalls: NaN }), runWith([], { modelCalls: 1.5 }), runWith([], { modelCalls: -1 })]) expect(status({ measure: "modelCalls", max: 5 }, snapshot)).toBe("inconclusive");
    expect(evaluate({ measure: "modelCalls", max: 5 }, older).reason).toContain("Run this case once more");
    expect(status({ measure: "modelCalls", max: 5 }, runWith([], { toolsComplete: false }))).toBe("pass");
    // No recorded call does not show that no call was made.
    expect(evaluate({ measure: "modelCalls", max: 0 }, runWith([], { modelCalls: 0 }))).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("Turn on tracing of model calls") });
    expect(status({ measure: "modelCalls", max: 5 }, runWith([], { complete: false }))).toBe("inconclusive");
  });
  test("total time adds every call and slowest takes the longest one", () => {
    const run = runWith([timed("lookup", 0, 40), timed("refund", 10, 110), timed("refund", 200, 250)]);
    expect([189, 190, 191].map(max => status({ measure: "toolTimeTotalMs", max }, run))).toEqual(["fail", "pass", "pass"]);
    expect([149, 150, 151].map(min => status({ measure: "toolTimeTotalMs", tool: "refund", min }, run))).toEqual(["pass", "pass", "fail"]);
    expect([99, 100, 101].map(max => status({ measure: "toolTimeSlowestMs", tool: "refund", max }, run))).toEqual(["fail", "pass", "pass"]);
    expect(evaluate({ measure: "toolTimeSlowestMs", max: 50 }, run)).toMatchObject({ actual: 100, spanIds: ["span-2"], reason: "The slowest tool call took 100 ms. The maximum is 50." });
    expect(evaluate({ measure: "toolTimeTotalMs", tool: "refund", min: 1 }, run).reason).toBe("Calls to refund took 150 ms in total.");
    expect(evaluate({ measure: "toolTimeTotalMs", min: 1 }, run).reason).toBe("Tool calls took 190 ms in total.");
    expect(evaluate({ measure: "toolCalls", max: 9 }, run).reason).toBe("Tools were called 3 times.");
    // Of two equally slow calls, the first is cited.
    expect(evaluate({ measure: "toolTimeSlowestMs", tool: "refund", max: 50 }, runWith([timed("refund", 0, 20), timed("refund", 30, 50)])).spanIds).toEqual(["span-1"]);
  });
  test("fractions of a millisecond are added without rounding error", () => {
    const calls = [timed("refund", 0, 0.1), timed("refund", 10, 10.2)];
    expect(0.1 + (10.2 - 10) === 0.3).toBe(false);
    expect(status({ measure: "toolTimeTotalMs", max: 0.3 }, runWith(calls))).toBe("pass");
    expect(status({ measure: "toolTimeTotalMs", min: 0.3 }, runWith(calls))).toBe("pass");
    const epoch = 1766361600000;
    expect(status({ measure: "toolTimeSlowestMs", max: 0.125 }, runWith([timed("refund", epoch, epoch + 0.125)]))).toBe("pass");
    expect(status({ measure: "toolTimeTotalMs", max: 100 }, runWith([timed("refund", 0, 100), timed("refund", 0, 1e-17)]))).toBe("fail");
  });
  test("a time limit on a tool that never ran is inconclusive, and no tools at all take no time", () => {
    for (const measure of ["toolTimeTotalMs", "toolTimeSlowestMs"] as const) {
      expect(status({ measure, tool: "refund", max: 100 }, runWith([toolCall("lookup")]))).toBe("inconclusive");
      expect(status({ measure, max: 100 }, runWith())).toBe("pass");
      expect(status({ measure, min: 1 }, runWith())).toBe("fail");
    }
  });
  test("labels read as sentences", () => {
    const label = (rule: Omit<LimitRule, "kind">) => limitCheck.label({ kind: "limit", ...rule });
    expect(label({ measure: "toolCalls", tool: "refund", max: 1 })).toBe("refund calls: at most 1");
    expect(label({ measure: "modelCalls", min: 1, max: 4 })).toBe("Model calls: between 1 and 4");
    expect(label({ measure: "toolTimeTotalMs", min: 5 })).toBe("Total tool time: at least 5 ms");
    expect(label({ measure: "toolTimeSlowestMs", tool: "refund", max: 100 })).toBe("Slowest refund call: at most 100 ms");
    expect(label({ measure: "toolCalls", max: 0 })).toBe("Tool calls: at most 0");
    expect(limitCheck).toMatchObject({ kind: "limit", version: "limit:2", schema: { type: "object", additionalProperties: false, required: ["kind", "measure"] } });
  });
});
