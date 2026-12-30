import { describe, expect, test } from "bun:test";
import { decideGate } from "../src/evaluations/gate";
import { measuredChanges } from "../src/evaluations/measured-change";
import type { CaseResult, Experiment, SnapshotMetrics } from "../src/evaluations/protocol";
import { caseResult, experiment, side } from "./helpers/evaluation-w3-c";
import { daemon, says } from "./helpers/evaluation-w3-c-daemon";

type Numbers = Partial<Pick<SnapshotMetrics, "totalTokens" | "durationMs" | "costUsd">>;
type Change = (result: CaseResult, index: number) => CaseResult;
const measured = (result: CaseResult, metrics: Numbers): CaseResult => ({ ...result, snapshot: { ...result.snapshot, metrics: { ...result.snapshot.metrics, ...metrics } } });
/** One case per entry, each with its own run. */
const graded = (id: string, rows: Numbers[], change: Change = result => result): Experiment =>
  experiment(id, rows.map((row, index) => change(measured(caseResult(`c${index + 1}`, "pass", { runId: `${id}-${index + 1}` }), row), index)));
const time = (...values: Array<number | null>): Numbers[] => values.map(durationMs => ({ durationMs }));
/** One list of times per pass. */
const passes = (id: string, ...rows: Array<Array<number | null>>) => rows.map((row, index): Experiment => ({ ...graded(`${id}${index + 1}`, time(...row)), batch: { id, pass: index + 1, passes: rows.length, minPassing: rows.length } }));
const whole = (before: Experiment[], after: Experiment[]) => measuredChanges(side(...before), side(...after), before[0].results.map(item => item.caseId), 0);
const compare = (before: Experiment[], after: Experiment[], metric = "durationMs") => whole(before, after).metrics.find(item => item.metric === metric)!;

describe("measured change between two experiments", () => {
  test("a candidate that is slower in every case says so, although every case passed", () => {
    const after = [graded("b", time(5200, 5200, 5200, 5200, 5200, 5200, 5200, 9200))], before = [graded("a", time(1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500))];
    expect(compare(before, after)).toMatchObject({ measured: 8, unmeasured: 0, before: 1500, after: 5700, higher: 8, lower: 0, same: 0, verdict: "unlikelyChance", probability: 0.0078125, largest: { caseId: "c8", caseName: "Case c8", increase: 7700 } });
    expect(whole(before, after)).toMatchObject({ sameRun: 0, newCases: 0, notPassed: 0, runs: 1 });
  });
  test("one slow outlier moves the average, and the counts show that most cases went the other way", () => {
    expect(compare([graded("a", time(100, 100, 100, 100, 100, 100))], [graded("b", time(90, 90, 90, 90, 90, 900))])).toMatchObject({ before: 100, after: 225, higher: 1, lower: 5, verdict: "couldBeChance" });
  });
  test("only cases measured on both sides count, and zero is a measurement", () => {
    expect(compare([graded("a", time(100, null, 100, 0))], [graded("b", time(200, 900, null, 0))])).toMatchObject({ measured: 2, unmeasured: 2, before: 50, after: 100, higher: 1, lower: 0, same: 1, verdict: "tooFew" });
    expect(compare([graded("a", time(null))], [graded("b", time(5))])).toMatchObject({ measured: 0, unmeasured: 1, before: null, after: null, verdict: "notMeasured", probability: null, largest: null });
  });
  test("a small change is a change", () => {
    expect(compare([graded("a", time(1000))], [graded("b", time(1001))])).toMatchObject({ higher: 1, same: 0 });
  });
  test("a changed input, an incomplete capture and a value that cannot be real are not measurements", () => {
    const broken: Change[] = [item => ({ ...item, inputMatch: "mismatch" }), item => ({ ...item, snapshot: { ...item.snapshot, complete: false } }), item => measured(item, { durationMs: -1 }), item => measured(item, { durationMs: Infinity })];
    for (const breakIt of broken) for (const swap of [false, true]) {
      const good = [graded("a", time(100, 100))], bad = [graded("b", time(200, 200), (item, index) => index ? breakIt(item, index) : item)];
      expect(compare(...(swap ? [bad, good] as const : [good, bad] as const))).toMatchObject({ measured: 1, unmeasured: 1 });
    }
  });
  test("a case that one side never ran is counted as unmeasured", () => {
    const four = [graded("a", time(1, 1, 1, 1))], two = [graded("b", time(2, 2))];
    expect(compare(four, two)).toMatchObject({ measured: 2, unmeasured: 2 });
  });
  test("the same captured run on both sides is counted apart, also when only one of several is shared", () => {
    const shared: Change = (item, index) => index ? item : { ...item, runId: "shared" };
    const both = whole([graded("a", time(100, 100), shared)], [graded("b", time(100, 300), shared)]);
    expect(both).toMatchObject({ sameRun: 1 }); expect(both.metrics[0]).toMatchObject({ measured: 1, unmeasured: 0, before: 100, after: 300 });
    const [one, two] = passes("b", [300], [300]);
    expect(whole(passes("a", [100], [100]), [{ ...one, results: [{ ...one.results[0], runId: "a1-1" }] }, two])).toMatchObject({ sameRun: 1 });
  });
  test("cost is compared without the rounding noise of adding decimals", () => {
    const cost = [0.1, 0.2, 0.3].map((costUsd, index): Experiment => ({ ...graded(`a${index}`, [{ costUsd }]), batch: { id: "a", pass: index + 1, passes: 3, minPassing: 3 } }));
    expect(compare(cost, [graded("b", [{ costUsd: 0.2 }])], "costUsd")).toMatchObject({ before: expect.closeTo(0.2, 9), measured: 1, same: 1, higher: 0, lower: 0, verdict: "noChange" });
  });
  test("a cost that one side reports and the other takes from list prices is counted", () => {
    const listed: Change = item => ({ ...item, snapshot: { ...item.snapshot, metrics: { ...item.snapshot.metrics, costEstimated: true } } });
    const rows = [{ costUsd: 0.1, durationMs: 5 }, { costUsd: 0.2, durationMs: 5 }, { costUsd: null, durationMs: 5 }];
    const twice = (id: string, change?: Change) => [1, 2].map(pass => ({ ...graded(`${id}${pass}`, rows, change), batch: { id, pass, passes: 2, minPassing: 2 } }));
    const reported = twice("a"), first = twice("b", (item, index) => index === 1 ? item : listed(item, index)), all = twice("c", listed);
    expect(compare(reported, first, "costUsd")).toMatchObject({ measured: 2, twoWays: 1 }); expect(compare(first, reported, "costUsd").twoWays).toBe(1);
    expect(compare(first, all, "costUsd").twoWays).toBe(1); expect(compare(reported, [graded("d", rows, listed)], "costUsd").twoWays).toBe(2);
    for (const [one, other] of [[reported, twice("d")], [all, twice("e", listed)], [[reported[0]], [all[0]]]]) expect(compare(one, other, "costUsd")).not.toHaveProperty("twoWays");
    expect(compare(reported, first)).not.toHaveProperty("twoWays");
  });
  test("each case counts once with the average of its runs, on whichever side they are", () => {
    expect(compare(passes("a", [100, 10], [300, 10]), passes("b", [300, 10], [500, 10]))).toMatchObject({ measured: 2, before: 105, after: 205, higher: 1, same: 1, largest: { caseId: "c1", increase: 200 } });
    expect(whole(passes("a", [100], [300], [200]), [graded("b", time(200))]).runs).toBe(3);
  });
  test("a run that stands in two passes is one sample", () => {
    const [one, two, three] = passes("b", [100], [100], [400]);
    expect(compare([graded("a", time(50))], [one, { ...two, results: one.results }, three])).toMatchObject({ after: 250 });
  });
  test("a case with one unmeasured or missing run has no average, on either side", () => {
    const [full, holes] = passes("b", [100, 100], [200, null]), short = { ...holes, results: holes.results.slice(0, 1) }, single = [graded("a", time(50, 50))];
    for (const second of [holes, short]) {
      expect(compare(single, [full, second])).toMatchObject({ measured: 1, unmeasured: 1, before: 50, after: 150 });
      expect(compare([full, second], single)).toMatchObject({ measured: 1, unmeasured: 1, before: 150, after: 50 });
    }
  });
  test("every measured case with a run that did not pass is counted once, whichever side, verdict or number", () => {
    const status = (at: number, value: "fail" | "inconclusive"): Change => (item, index) => index === at ? { ...item, status: value } : item;
    for (const value of ["fail", "inconclusive"] as const) {
      expect(whole([graded("a", time(100, 100), status(0, value))], [graded("b", time(5, 100))]).notPassed).toBe(1);
      expect(whole([graded("a", time(100, 100))], [graded("b", time(5, 100), status(0, value))]).notPassed).toBe(1);
    }
    const apart: Numbers[] = [{ totalTokens: 5, durationMs: null }, { totalTokens: null, durationMs: 5 }], failed: Change = item => ({ ...item, status: "fail" });
    expect(whole([graded("a", apart)], [graded("b", apart, failed)]).notPassed).toBe(2);
    expect(whole([graded("a", [{ durationMs: null, totalTokens: null }])], [graded("b", [{ durationMs: 5, totalTokens: 5 }], failed)]).notPassed).toBe(0);
  });
});

const app = daemon();
describe("with the decision", () => {
  test("the page gets the measured change, and the gate only speaks about results", async () => {
    app.run("a", "Answer", { tokens: 10 }); app.run("b", "Answer", { tokens: 30 });
    const set = app.dataset([{}]), before = await app.grade(set, ["a"]), after = await app.grade(set, ["b"]);
    const { body } = await app.api(`/experiments/${after.id}/release?baseline=${before.id}`);
    expect(body.measured.metrics[1]).toMatchObject({ metric: "totalTokens", before: 10, after: 30, higher: 1 });
    expect((await app.api(`/experiments/${after.id}/release`)).body.measured).toBeNull();
    expect(decideGate(body.evidence).summary).toBe("The only case passed and no result got worse.");
  });
  test("cases without a run and new cases are not dropped without a word, and two revisions have no numbers", async () => {
    for (const id of ["a", "b", "c", "d"]) app.run(id);
    const set = app.dataset([{}, {}]), before = await app.grade(set, ["a", "b"]), half = await app.grade(set, ["c"], "Half", { allowMissing: true });
    const measuredFor = async (candidate: string, baseline: string) => (await app.api(`/experiments/${candidate}/release?baseline=${baseline}`)).body.measured;
    expect((await measuredFor(half.id, before.id)).metrics[0]).toMatchObject({ measured: 1, unmeasured: 1 });
    const next = app.edit(set, cases => [...cases, { name: "New", input: "Question", rules: [says("Answer")] }]), later = await app.grade(next, ["c", "d", "a"]);
    expect(await measuredFor(later.id, before.id)).toBeNull();
    const again = await app.regrade(before.id, next.version, { allowMissing: true });
    expect(await measuredFor(later.id, again.id)).toMatchObject({ newCases: 1, sameRun: 0 });
  });
});
