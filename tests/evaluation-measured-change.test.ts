import { describe, expect, test } from "bun:test";
import { measuredChanges } from "../src/evaluations/measured-change";
import type { CaseResult, Experiment, SnapshotMetrics } from "../src/evaluations/protocol";
import { batch, caseResult, experiment, side } from "./helpers/evaluation-w3-c";
import { daemon } from "./helpers/evaluation-w3-c-daemon";

type Numbers = Partial<Pick<SnapshotMetrics, "totalTokens" | "durationMs" | "costUsd">>;
const measured = (result: CaseResult, metrics: Numbers): CaseResult => ({ ...result, snapshot: { ...result.snapshot, metrics: { ...result.snapshot.metrics, ...metrics } } });
/** One case per entry, each with its own run. */
const graded = (id: string, rows: Numbers[], change: (result: CaseResult, index: number) => CaseResult = result => result): Experiment =>
  experiment(id, rows.map((row, index) => change(measured(caseResult(`c${index + 1}`, "pass", { runId: `${id}-${index + 1}` }), row), index)));
const time = (...values: Array<number | null>): Numbers[] => values.map(durationMs => ({ durationMs }));
const compare = (before: Experiment[], after: Experiment[], metric = "durationMs") => measuredChanges(side(...before), side(...after)).find(item => item.metric === metric)!;

describe("measured change between two experiments", () => {
  test("a candidate that is slower in every case says so, although every case passed", () => {
    const change = compare([graded("a", time(1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500))], [graded("b", time(5200, 5200, 5200, 5200, 5200, 5200, 5200, 9200))]);
    expect(change).toMatchObject({ cases: 8, measured: 8, before: 1500, after: 5700, higher: 8, lower: 0, same: 0, verdict: "unlikelyChance", probability: 0.0078125, notPassed: 0, largest: { caseId: "c8", caseName: "Case c8", increase: 7700 } });
  });
  test("one slow outlier moves the average, and the counts show that most cases went the other way", () => {
    expect(compare([graded("a", time(100, 100, 100, 100, 100, 100))], [graded("b", time(90, 90, 90, 90, 90, 900))]))
      .toMatchObject({ before: 100, after: 225, higher: 1, lower: 5, verdict: "couldBeChance" });
  });
  test("only cases measured on both sides count, and zero is a measurement", () => {
    expect(compare([graded("a", time(100, null, 100, 0))], [graded("b", time(200, 900, null, 0))]))
      .toMatchObject({ cases: 4, measured: 2, before: 50, after: 100, higher: 1, lower: 0, same: 1, verdict: "tooFew" });
    expect(compare([graded("a", time(null))], [graded("b", time(5))])).toMatchObject({ cases: 1, measured: 0, before: null, after: null, verdict: "notMeasured", probability: null, largest: null });
  });
  test("a changed input, an incomplete capture and a value that cannot be real are not measurements", () => {
    const broken = [(item: CaseResult): CaseResult => ({ ...item, inputMatch: "mismatch" }), (item: CaseResult): CaseResult => ({ ...item, snapshot: { ...item.snapshot, complete: false } }), (item: CaseResult) => measured(item, { durationMs: -1 }), (item: CaseResult) => measured(item, { durationMs: Infinity })];
    for (const breakIt of broken) for (const swap of [false, true]) {
      const good = graded("a", time(100, 100)), bad = graded("b", time(200, 200), (item, index) => index ? breakIt(item) : item);
      expect(compare(...(swap ? [[bad], [good]] : [[good], [bad]]) as [Experiment[], Experiment[]]).measured).toBe(1);
    }
  });
  test("one captured run on both sides is no measurement of a change", () => {
    const shared = (item: CaseResult): CaseResult => ({ ...item, runId: `shared-${item.caseId}` });
    expect(compare([graded("a", time(100), shared)], [graded("b", time(100), shared)])).toMatchObject({ measured: 0, verdict: "notMeasured" });
  });
  test("cost is compared without the rounding noise of adding decimals", () => {
    const cost = (...values: number[]) => values.map(costUsd => ({ costUsd }));
    const [one, two, three] = [0.1, 0.2, 0.3].map((value, index) => experiment(`a-${index}`, [measured(caseResult("c1", "pass", { runId: `a-${index}` }), { costUsd: value })], { batch: { id: "a", pass: index + 1, passes: 3, minPassing: 3 } }));
    expect(compare([one, two, three], [graded("b", cost(0.2))], "costUsd")).toMatchObject({ measured: 1, same: 1, higher: 0, lower: 0, verdict: "noChange" });
  });
  test("each case counts once, with the average of its runs", () => {
    const passes = (id: string, values: number[][]) => batch(id, values.map(row => "p".repeat(row.length))).map((item, pass) => ({ ...item, results: item.results.map((result, index) => measured(result, { durationMs: values[pass][index] })) }));
    expect(compare(passes("a", [[100, 10], [300, 10]]), passes("b", [[300, 10], [500, 10]]))).toMatchObject({ cases: 2, measured: 2, before: 105, after: 205, higher: 1, same: 1, largest: { caseId: "c1", increase: 200 } });
  });
  test("a case with one unmeasured or missing run has no average", () => {
    const one = graded("b-1", time(100, 100)), two = graded("b-2", time(200, null)), own = (item: Experiment, pass: number): Experiment => ({ ...item, batch: { id: "b", pass, passes: 2, minPassing: 2 } });
    expect(compare([graded("a", time(50, 50))], [own(one, 1), own(two, 2)])).toMatchObject({ measured: 1, before: 50, after: 150 });
    const short = { ...own(two, 2), results: two.results.slice(0, 1) };
    expect(compare([graded("a", time(50, 50))], [own(one, 1), short])).toMatchObject({ measured: 1 });
  });
  test("a run that failed may have stopped early, so those cases are counted", () => {
    const failing = (item: CaseResult, index: number): CaseResult => index === 0 ? { ...item, status: "fail" } : item;
    expect(compare([graded("a", time(100, 100))], [graded("b", time(5, 100), failing)])).toMatchObject({ lower: 1, notPassed: 1 });
    expect(compare([graded("a", time(100, null), failing)], [graded("b", time(5, 100), failing)])).toMatchObject({ measured: 1, notPassed: 1 });
  });
  test("a case that is new in the candidate has nothing to compare with", () => {
    expect(compare([graded("a", time(100))], [graded("b", time(100, 5000))])).toMatchObject({ cases: 1, measured: 1, after: 100 });
  });
});

const app = daemon();
test("the page gets the measured change with the decision, and the gate only speaks about results", async () => {
  app.run("a", "Answer", { tokens: 10 }); app.run("b", "Answer", { tokens: 30 });
  const set = app.dataset([{}]), before = await app.grade(set, ["a"]), after = await app.grade(set, ["b"]);
  const { body } = await app.api(`/experiments/${after.id}/release?baseline=${before.id}`);
  expect(body.measured.find((item: { metric: string }) => item.metric === "totalTokens")).toMatchObject({ before: 10, after: 30, higher: 1 });
  expect((await app.api(`/experiments/${after.id}/release`)).body.measured).toEqual([]);
  const { decideGate } = await import("../src/evaluations/gate");
  expect(decideGate(body.evidence).summary).toBe("The only case passed and no result got worse.");
});
