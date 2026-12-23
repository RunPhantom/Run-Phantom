import { describe, expect, test } from "bun:test";
import { latestPairs, readComparisons, readTrends, regressedRuns } from "../app/src/components/review-queues/failure-sources";
import { passFailField } from "../app/src/components/review-queues/pass-fail";
import type { Comparison, Experiment, ExperimentSummary, StandingTrend } from "../src/evaluations/protocol";
import type { ReviewField } from "../src/review-queues/protocol";

const experiment = (id: string, createdAt: number, changes: Partial<ExperimentSummary> = {}) => ({ id, name: id, datasetId: "d", datasetName: "Support", datasetVersion: 1, datasetHash: "h", evaluationVersion: 1, snapshotVersion: 1, status: "completed", createdAt, ...changes }) as ExperimentSummary;
const compared = (caseId: string, change: Comparison["cases"][number]["change"]) => ({ caseId, caseName: caseId, baseline: "pass", candidate: "fail", change, deltas: { totalTokens: null, durationMs: null, costUsd: null } }) as Comparison["cases"][number];
const result = (caseId: string, runId: string, output: { source: string; spanId: string | null } = { source: "agentRoot", spanId: "root" }) =>
  ({ caseId, caseName: `Case ${caseId}`, runId, status: "fail", checks: [{ status: "pass", reason: "fine" }, { status: "fail", reason: "issue_refund was called 2 times." }], snapshot: { output } }) as unknown as Experiment["results"][number];

const ids = (all: ExperimentSummary[]) => latestPairs(all).pairs.map(({ baseline, candidate, older }) => [baseline.id, candidate.id, older]);

describe("live check failures offered for review", () => {
  const check = { id: "c", name: "Refund once" }, day = (fail: number) => ({ day: "2026-01-01", pass: 1, fail, inconclusive: 0 });
  const trend = (days: number[], failed: number) => ({ days: days.map(day), recent: Array.from({ length: failed }, (_, index) => ({ runId: `r${index}`, runName: "agent", status: "fail", checkedAt: 1, checks: [] })) }) as unknown as StandingTrend;
  test("claims that nothing failed only when every check was read and no day counts a failure", () => {
    expect(readTrends([{ check, trend: trend([0, 0], 0) }])).toEqual({ sources: [], gaps: [], clean: "No live check failed in the last 7 days." });
    expect(readTrends([{ check, trend: trend([2, 1], 0) }])).toMatchObject({ clean: null, gaps: ["Refund once: 3 failed runs in the last 7 days are not listed here."] });
    expect(readTrends([{ check, trend: null }])).toMatchObject({ clean: null, gaps: ["1 live check could not be read."] });
    expect(readTrends([{ check, trend: trend([0], 0) }], 1)).toMatchObject({ clean: null, gaps: ["1 more live check was not looked at."] });
    expect(readTrends([]).clean).toBeNull();
    const some = readTrends([{ check, trend: trend([3], 2) }]);
    expect(some.sources.map(item => item.label)).toEqual(["Refund once: 2 recent runs failed this live check"]);
    expect(some.gaps).toEqual(["Refund once: 1 more failed run in the last 7 days is not listed here."]);
  });
});

describe("regressions offered for review", () => {
  test("pairs the newest finished experiment of each dataset with a comparable earlier one", () => {
    const all = [experiment("a1", 1), experiment("a2", 2), experiment("a3", 3, { status: "running" }), experiment("b1", 4, { datasetId: "b" }), experiment("c1", 5, { datasetId: "c" }), experiment("c2", 6, { datasetId: "c", datasetVersion: 2 })];
    expect(ids(all)).toEqual([["a1", "a2", false]]);
    expect(latestPairs(all).without).toBe(1);
  });
  test("skips an experiment with missing cases as the earlier one, and uses an older pair when the newest has none", () => {
    const partial = { partial: { missing: [] } };
    expect(ids([experiment("a1", 1), experiment("a2", 2, partial), experiment("a3", 3)])).toEqual([["a1", "a3", false]]);
    expect(ids([experiment("a1", 1), experiment("a2", 2, partial)])).toEqual([["a1", "a2", false]]);
    expect(ids([experiment("a1", 1), experiment("a2", 2), experiment("a3", 3, { datasetVersion: 2 })])).toEqual([["a1", "a2", true]]);
  });
  test("says that no case got worse only when every pair was compared in full", () => {
    const { pairs } = latestPairs([experiment("a1", 1), experiment("a2", 2)]), summary = (changes = {}) => ({ regressions: 0, improvements: 0, unchanged: 1, inconclusive: 0, ...changes });
    expect(readComparisons(pairs, 0, [summary()])).toMatchObject({ clean: "No case got worse between the two latest experiments of a dataset.", gaps: [] });
    expect(readComparisons(pairs, 0, [null])).toMatchObject({ clean: null, gaps: ["The experiments of 1 dataset could not be compared."] });
    expect(readComparisons(pairs, 0, [summary({ inconclusive: 2 })])).toMatchObject({ clean: null, gaps: ["2 cases could not be compared."] });
    expect(readComparisons(pairs, 2, [summary({ regressions: 1 })])).toMatchObject({ clean: null, gaps: ["The experiments of 2 datasets could not be compared."], regressed: [{ count: 1 }] });
    expect(readComparisons([], 0, []).clean).toBe("No dataset has two finished experiments to compare.");
  });
  test("a reason that only names the method gives way to the two values", () => {
    const failing = (check: object) => regressedRuns({ cases: [compared("1", "regression")] } as Comparison, [{ results: [{ ...result("1", "r1"), checks: [{ status: "fail", reason: "Compared the selected JSON value using structural equality", ...check }] }] as Experiment["results"] }])[0]!.reason;
    expect(failing({ expected: "paid", actual: "declined" })).toBe('Expected "paid", got "declined".');
    expect(failing({ expected: { a: 1 }, actual: "declined" })).toBe("Passed before, fails now.");
    expect(failing({ reason: "Applied contains to the selected captured response", expected: "Done", actual: "No" })).toBe('The answer does not contain "Done".');
    expect(failing({ reason: "Applied notContains to the selected captured response", expected: "sorry", actual: "sorry" })).toBe('The answer contains "sorry".');
  });
  test("the passes of a batch are one experiment, and only their failed runs are offered", () => {
    const pass = (id: string, createdAt: number, batch: string) => experiment(id, createdAt, { batch: { id: batch, pass: 1, passes: 3, minPassing: 3 } });
    expect(ids([pass("a1", 1, "A"), pass("a2", 2, "A"), pass("b1", 3, "B"), pass("b2", 4, "B"), pass("b3", 5, "B")])).toEqual([["a2", "b3", false]]);
    expect(latestPairs([pass("a1", 1, "A"), pass("a2", 2, "A")])).toEqual({ pairs: [], without: 0 });
    const good = { ...result("1", "ok"), status: "pass" } as Experiment["results"][number];
    expect(regressedRuns({ cases: [compared("1", "regression")] } as Comparison, [{ results: [good] }, { results: [result("1", "bad")] }]).map(run => run.runId)).toEqual(["bad"]);
  });
  test("takes only cases that got worse, once per run, with the reason that failed", () => {
    const comparison = { cases: [compared("1", "regression"), compared("2", "inconclusive"), compared("3", "unchanged"), compared("4", "regression"), compared("5", "regression")] } as Comparison;
    const results = [result("1", "r1"), result("2", "r2"), result("3", "r3"), result("4", "r1"), result("5", "r1", { source: "selected", spanId: "s9" })];
    expect(regressedRuns(comparison, [{ results }])).toEqual([
      { runId: "r1", title: "Case 1", reason: "issue_refund was called 2 times." }, { runId: "r1", outputSpanId: "s9", title: "Case 5", reason: "issue_refund was called 2 times." },
    ]);
  });
});

test("P and F fill a field only when it names both outcomes, and only one such field exists", () => {
  const field = (key: string, choices: ReviewField["choices"], type: ReviewField["type"] = "enum"): ReviewField => ({ key, label: key, type, required: true, mapping: { kind: "jsonPath", path: "" }, choices });
  expect(passFailField({ fields: [field("verdict", ["Failed", "Passed"])] })).toEqual({ key: "verdict", label: "verdict", pass: "Passed", fail: "Failed" });
  for (const fields of [[field("ok", undefined, "boolean")], [field("state", ["accepted", "needs changes"])], [field("state", ["pass", "fail", "unsure"])], [field("a", ["pass", "fail"]), field("b", ["pass", "fail"])]]) expect(passFailField({ fields })).toBeNull();
});
