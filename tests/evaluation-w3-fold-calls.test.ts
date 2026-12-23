import { describe, expect, test } from "bun:test";
import { expandLines, foldCalls, type FoldStep, type StepLine } from "../src/evaluations/fold-calls";

let clock = 0;
const call = (name: string, changes: Partial<FoldStep> = {}): FoldStep => {
  const startedAt = clock += 10;
  return { id: `s${startedAt}`, parentId: "agent", kind: "tool", name, failed: false, startedAt, endedAt: startedAt + 5, ...changes };
};
const calls = (name: string, count: number) => Array.from({ length: count }, () => call(name));
const shape = (lines: ReadonlyArray<StepLine<FoldStep>>) => lines.map(line => line.type === "step" ? line.step.name : `${line.label} | open ${line.open.map(item => item.reasons.join("+")).join(", ") || "none"}`);
const none = new Set<string>();

describe("folding", () => {
  test("repeats become one line with counts, and failures stay open", () => {
    const steps = [call("plan"), ...calls("search_docs", 5), call("search_docs", { failed: true }), call("search_docs", { failed: true }), ...calls("search_docs", 6), call("refund")];
    const lines = foldCalls(steps, none);
    expect(shape(lines)).toEqual(["plan", "search_docs, 13 calls, 2 failed, 2 retries | open failed, failed+retry, retry", "refund"]);
    expect(lines[1]).toMatchObject({ calls: 13, failed: 2, retries: 2, failedChecks: 0, unclear: 0, hidden: 10 });
  });
  test("every fold expands to the exact steps, in order", () => {
    const steps = [call("plan"), ...calls("a", 4), ...calls("b", 3), call("a", { failed: true }), ...calls("a", 3), call("note", { kind: "other" }), ...calls("a", 2)];
    const lines = foldCalls(steps, new Set([steps[2].id]));
    expect(lines.length).toBeLessThan(steps.length);
    expandLines(lines).forEach((step, index) => expect(step).toBe(steps[index]));
    expect(expandLines(lines)).toHaveLength(steps.length);
  });
  test("a step named by a failed check stays open", () => {
    const steps = calls("search", 4), [line] = foldCalls(steps, new Set([steps[1].id]));
    expect(line).toMatchObject({ label: "search, 4 calls, 1 failed check", open: [{ step: steps[1], reasons: ["failedCheck"] }], hidden: 3 });
  });
  test("an unknown outcome is open and counted, never taken as success", () => {
    const steps = [...calls("search", 3), call("search", { failed: null })];
    expect(shape(foldCalls(steps, none))).toEqual(["search, 4 calls, 1 with unknown result | open unclear"]);
  });
  test("folds only when that hides something", () => {
    expect(foldCalls([call("a"), call("a", { failed: true })], none).map(line => line.type)).toEqual(["step", "step"]);
    expect(foldCalls(calls("a", 1), none)).toHaveLength(1);
    expect(foldCalls(calls("a", 2), none)).toMatchObject([{ type: "fold", calls: 2 }]);
    expect(foldCalls([], none)).toEqual([]);
  });
});

describe("what never folds together", () => {
  test("other tools, other parents, other kinds and names that were withheld", () => {
    for (const steps of [
      [call("a"), call("b"), call("a"), call("b")], [call("a"), call("a", { parentId: "sub" }), call("a")], [call("a"), call("A")],
      [call("a", { kind: "other" }), call("a", { kind: "other" })], [call("[REDACTED]"), call("[REDACTED]")], [call(" "), call(" ")],
    ]) expect(foldCalls(steps, none).every(line => line.type === "step")).toBe(true);
  });
  test("a call that contains other steps stands alone, so nothing is hidden under it", () => {
    const steps = calls("delegate", 5), child = call("inner", { parentId: steps[2].id });
    expect(shape(foldCalls([...steps, child], none))).toEqual(["delegate, 2 calls | open none", "delegate", "delegate, 2 calls | open none", "inner"]);
  });
  test("a list with a repeated id is left as it is", () => {
    const step = call("a");
    expect(foldCalls([step, step, call("a")], none).every(line => line.type === "step")).toBe(true);
  });
});

describe("retries", () => {
  test("a call after a failure is a retry, even with a message in between", () => {
    const steps = [call("a", { failed: true }), call("note", { kind: "other" }), ...calls("a", 3)];
    expect(shape(foldCalls(steps, none))).toEqual(["a", "note", "a, 3 calls, 1 retry | open retry"]);
  });
  test("a call that began before the failure ended is not a retry", () => {
    const failed = call("a", { failed: true, endedAt: 1e6 });
    expect(foldCalls([...calls("a", 2), failed, call("a")], none)).toMatchObject([{ failed: 1, retries: 0 }]);
  });
  test("a failure is remembered past calls that ran beside it", () => {
    const at = (startedAt: number, endedAt: number | null, failed = false) => call("a", { startedAt, endedAt, failed });
    const retried = (steps: FoldStep[]) => foldCalls(steps, none).flatMap(line => line.type === "fold" ? line.open : [line]).filter(item => item.reasons.includes("retry")).map(item => steps.indexOf(item.step));
    expect(retried([at(0, 10, true), at(1, 5), at(20, 30), at(40, 50)])).toEqual([2]);
    // Two failures at once can have two retries.
    expect(retried([at(0, 10, true), at(1, 12, true), at(20, 30), at(21, 31), at(40, 50), at(60, 70)])).toEqual([2, 3]);
    // The start of the second call is unknown, so the third may be the real retry.
    expect(retried([at(0, 10, true), call("a", { startedAt: null }), at(20, 30), at(40, 50), at(60, 70)])).toEqual([1, 2]);
  });
  test("with an unknown time or outcome before it, the call stays open", () => {
    expect(foldCalls([...calls("a", 2), call("a", { failed: true, endedAt: null }), call("a")], none)).toMatchObject([{ retries: 1 }]);
    expect(foldCalls([...calls("a", 2), call("a", { failed: null }), call("a")], none)).toMatchObject([{ unclear: 1, retries: 0 }]);
  });
  test("a call with other arguments is not a retry, and unknown arguments may be", () => {
    const failed = call("a", { failed: true, args: "page 2" });
    expect(foldCalls([call("a", { args: "page 1" }), failed, call("a", { args: "page 3" }), call("a", { args: "page 4" })], none)).toMatchObject([{ failed: 1, retries: 0, hidden: 3 }]);
    expect(foldCalls([failed, call("a", { args: "page 3" }), call("a", { args: "page 2" }), call("a", { args: "page 4" })], none)).toMatchObject([{ retries: 1 }]);
    expect(foldCalls([failed, call("a", { args: null }), call("a", { args: "page 4" }), call("a", { args: "page 5" })], none)).toMatchObject([{ retries: 1 }]);
  });
  test("another agent's failure does not make a retry", () => {
    expect(foldCalls([call("a", { failed: true, parentId: "other" }), ...calls("a", 3)], none)[1]).toMatchObject({ retries: 0, hidden: 3 });
  });
});
