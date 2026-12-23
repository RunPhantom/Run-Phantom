import { describe, expect, test } from "bun:test";
import type { Experiment, GatePolicy, Status } from "../src/evaluations/protocol";
import type { RunRecord } from "../src/evaluations/batch-fold";
import { comparePasses } from "../src/evaluations/compare-new-cases";
import { decideGate, gateEvidence, type GateCase, type GateEvidence } from "../src/evaluations/gate";
import { checked, experiment, measure, side } from "./helpers/evaluation-w3-c";

/** Every rule the gate promises (see the top of gate.ts), checked over every small matrix instead of chosen examples. */
const STATUSES = ["pass", "fail", "inconclusive"] as const;
const product = <T>(lists: T[][]): T[][] => lists.reduce<T[][]>((rows, list) => rows.flatMap(row => list.map(item => [...row, item])), [[]]);
/** Order never matters, so each mix appears once. */
const mixes = <T>(items: T[], size: number, from = 0): T[][] => size === 0 ? [[]] : items.slice(from).flatMap((item, index) => mixes(items, size - 1, from + index).map(rest => [item, ...rest]));
const lists = (checks: number): Status[][] => product(Array.from({ length: checks }, () => [...STATUSES]));
const records = (checks: number): RunRecord[] => [...lists(checks), "fail", "inconclusive"];
const policy = (minPassRate: number, ...mustPassTags: string[]): GatePolicy => ({ minPassRate, mustPassTags });

type Facts = Pick<GateCase, "runs" | "baseline"> & Partial<GateCase>;
const evidence = (cases: Facts[], gate: GatePolicy, shape: { passes?: number; minPassing?: number; baselinePasses?: number } = {}): GateEvidence => ({
  baselineId: "base", policy: gate, passes: 1, minPassing: 1, baselinePasses: 1, ...shape, problems: [], baselineProblems: [], comparisonProblem: null, removedCases: [],
  cases: cases.map((item, index) => ({ caseId: `c${index}`, caseName: "Case", tags: ["t"], state: "ran", sameRun: false, deltas: null, ...item })),
});
const passes = (item: GateEvidence) => decideGate(item).decision === "passes";
const ensure = (holds: boolean, facts: unknown) => { if (!holds) throw new Error(JSON.stringify(facts)); };

/** Every world of up to three runs a side. The second case passed on both sides, so that a rate can matter. */
function* worlds(): Generator<GateEvidence> {
  const clean = (runs: number, before: number, checks: number): Facts => ({ tags: [], runs: Array.from({ length: runs }, () => Array<Status>(checks).fill("pass")), baseline: Array.from({ length: before }, () => Array<Status>(checks).fill("pass")) });
  for (const [checks, runs, before] of [[1, 1, 1], [2, 1, 1], [3, 1, 1], [2, 2, 1], [2, 2, 2], [2, 1, 2], [1, 3, 1], [1, 3, 2], [1, 3, 3]]) {
    const all = records(checks), present = Array.from({ length: runs }, (_, index) => mixes(all, index + 1)).flat(), old = Array.from({ length: before }, (_, index) => mixes(all, index + 1)).flat();
    for (const now of present) for (const then of [...old, "newCase" as const]) for (let minPassing = 1; minPassing <= runs; minPassing++) for (const rate of [0.5, 1]) {
      yield evidence([{ runs: now, baseline: then }, clean(runs, before, checks)], policy(rate), { passes: runs, minPassing, baselinePasses: before });
    }
  }
}
const replaceRun = (item: GateEvidence, index: number, run: RunRecord | null): GateEvidence =>
  ({ ...item, cases: [{ ...item.cases[0], runs: item.cases[0].runs.flatMap((old, at) => at !== index ? [old] : run === null ? [] : [run]) }, ...item.cases.slice(1)] });

/** Bun stops a test after 5 seconds, which a busy machine can need for one matrix. */
const SLOW = 60_000;

describe("one run on each side", () => {
  /** Written from the rules, not from the code: may this case be part of a release that passes? */
  const allowed = ({ runs: [now], baseline }: Facts, mustPass: boolean): "passed" | "excused" | "no" => {
    const before = baseline === "newCase" || !baseline ? null : baseline[0];
    if (typeof now === "string" || now.includes("inconclusive")) return "no";
    if (!now.includes("fail")) return !before || typeof before !== "string" && (before.includes("fail") || !before.includes("inconclusive")) ? "passed" : "no";
    return before && typeof before !== "string" && !mustPass && now.every((status, index) => status === "pass" || before[index] === "fail") ? "excused" : "no";
  };
  test("two cases with two checks pass exactly when the rules allow both", () => {
    const facts = records(2).flatMap(now => [...records(2), "newCase" as const].map((then): Facts => ({ runs: [now], baseline: then === "newCase" ? then : [then] })));
    let checkedWorlds = 0, passed = 0;
    for (const gate of [policy(0), policy(0.5), policy(1), policy(0.5, "t")]) {
      const verdicts = facts.map(item => allowed(item, gate.mustPassTags.length > 0));
      for (let a = 0; a < facts.length; a++) for (let b = a; b < facts.length; b++) {
        const pair = [verdicts[a], verdicts[b]], expected = !pair.includes("no") && pair.filter(item => item === "passed").length / 2 >= gate.minPassRate;
        const item = evidence([facts[a], facts[b]], gate);
        ensure(passes(item) === expected, { item, expected });
        checkedWorlds++; passed += Number(expected);
      }
    }
    expect(checkedWorlds).toBe(4 * facts.length * (facts.length + 1) / 2);
    expect(passed).toBeGreaterThan(200);
  }, SLOW);
});

describe("up to three runs on each side", () => {
  const count = (runs: readonly RunRecord[], index: number, status: Status) => runs.filter(run => typeof run !== "string" && run[index] === status).length;
  test("nothing that passed before fails in a release that passes", () => {
    let seen = 0;
    for (const item of worlds()) {
      if (!passes(item)) continue;
      const { runs, baseline } = item.cases[0], needed = item.minPassing, before = item.baselinePasses!;
      if (!Array.isArray(baseline)) continue;
      const checks = Math.max(0, ...[...runs, ...baseline].map(run => typeof run === "string" ? 0 : run.length));
      for (let index = 0; index < checks; index++) {
        const passed = count(baseline, index, "pass") >= (before === item.passes ? needed : before), fails = count(runs, index, "fail") > item.passes - needed;
        ensure(!(passed && fails), item);
      }
      seen++;
    }
    expect(seen).toBeGreaterThan(1000);
  }, SLOW);
  test("a release that passes would pass however its unknowns had turned out", () => {
    const settle = (runs: readonly RunRecord[], total: number, checks: number): RunRecord[][] => product<RunRecord>(Array.from({ length: total }, (_, at) => {
      const run = runs[at];
      // A run in doubt, or one that is missing, could have been anything.
      return product<Status>(Array.from({ length: checks }, (_unused, index) => run === undefined || typeof run === "string" || run[index] === "inconclusive" ? ["pass", "fail"] : [run[index]]));
    }));
    let settled = 0;
    for (const item of worlds()) {
      if (!passes(item)) continue;
      const { runs, baseline } = item.cases[0], checks = (item.cases[1].runs[0] as Status[]).length;
      const olds = Array.isArray(baseline) ? settle(baseline, item.baselinePasses!, checks) : ["newCase" as const];
      for (const now of settle(runs, item.passes, checks)) for (const then of olds) {
        const world = { ...item, cases: [{ ...item.cases[0], runs: now, baseline: then }, item.cases[1]] };
        ensure(passes(world), { item, now, then });
        settled++;
      }
    }
    expect(settled).toBeGreaterThan(1000);
  }, SLOW);
  test("failing more never unblocks, apart from an unknown that proves to be an allowed failure", () => {
    let worse = 0, settled = 0;
    for (const item of worlds()) {
      if (passes(item)) continue;
      const { runs, baseline } = item.cases[0];
      for (const [at, run] of runs.entries()) {
        if (runs.length > 1) ensure(!passes(replaceRun(item, at, null)), { item, at, removed: true });
        for (const doubt of ["fail", "inconclusive"] as const) if (run !== "fail" && run !== doubt) ensure(!passes(replaceRun(item, at, doubt)), { item, at, doubt });
        if (typeof run === "string") continue;
        for (const [index, status] of run.entries()) for (const next of ["fail", "inconclusive"] as const) {
          if (status === "fail" || status === next) continue;
          const changed = passes(replaceRun(item, at, run.map((old, position) => position === index ? next : old)));
          worse++;
          if (!changed) continue;
          const failed = Array.isArray(baseline) ? count(baseline, index, "fail") : 0;
          const failedBefore = item.baselinePasses === item.passes ? failed > item.passes - item.minPassing : failed === item.baselinePasses;
          const tolerated = count(runs, index, "fail") + 1 <= item.passes - item.minPassing;
          ensure(status === "inconclusive" && next === "fail" && (failedBefore || tolerated), { item, at, index, next });
          settled++;
        }
      }
    }
    expect(worse).toBeGreaterThan(10_000);
    expect(settled).toBeGreaterThan(0);
  }, SLOW);
  test("a stricter policy, a shared run or a problem on either side never unblocks", () => {
    let seen = 0;
    for (const item of worlds()) {
      const before = passes(item);
      if (item.policy.minPassRate === 0.5 && !before) for (const gate of [policy(0.75), policy(1), policy(0.5, "t"), policy(1, "t")]) ensure(!passes({ ...item, policy: gate }), { item, gate });
      if (Array.isArray(item.cases[0].baseline)) ensure(!passes({ ...item, cases: [{ ...item.cases[0], sameRun: true }, item.cases[1]] }), item);
      if (!before) continue;
      for (const problem of ["unknownVersion", "invalidGate", "unfinished", "promptRun", "passMissing", "inconsistent", "countMismatch", "interrupted", "verdictMismatch"] as const) {
        for (const damaged of [{ ...item, problems: [problem] }, { ...item, baselineProblems: [problem] }]) ensure(decideGate(damaged).decision === "noDecision", damaged);
      }
      seen++;
    }
    expect(seen).toBeGreaterThan(1000);
  }, SLOW);
  test("the groups always add up, a pass has no open requirement, and JSON changes nothing", () => {
    for (const item of worlds()) {
      const result = decideGate(item), { notChecked, ...groups } = result.counts;
      ensure(Object.values(groups).reduce((sum, value) => sum + value) === 2 && notChecked <= 2, { item, result });
      ensure((result.decision === "passes") === result.requirements.every(need => need.state === "met"), { item, result });
      ensure((result.decision === "passes") === (result.reasons.length === 0), { item, result });
      ensure(JSON.stringify(decideGate(JSON.parse(JSON.stringify(item)) as GateEvidence)) === JSON.stringify(result), { item, result });
    }
  }, SLOW);
});

describe("saved experiments", () => {
  const letters = product([["p", "f", "i"], ["p", "f", "i"]]).map(item => item.join(""));
  const pair = (before: string, after: string, extra: Partial<Experiment> = {}): [Experiment, Experiment] =>
    [experiment("base", [checked("c1", before, "b1"), checked("c2", "pp", "b2")]), experiment("next", [checked("c1", after, "n1"), checked("c2", "pp", "n2")], extra)];
  test("the comparison on the page and the gate never disagree", () => {
    for (const before of letters) for (const after of letters) {
      const [base, next] = pair(before, after, { gate: policy(0) }), comparison = comparePasses(side(base), side(next), measure), rows = comparison.cases;
      const clean = !comparison.summary.regressions && !comparison.summary.inconclusive && rows.every(item => !item.notExcused);
      const result = decideGate(gateEvidence(side(next), side(base), measure));
      expect({ before, after, passes: result.decision === "passes" }).toEqual({ before, after, passes: clean });
      expect(result.counts).toMatchObject({ regressions: comparison.summary.regressions, fixed: comparison.summary.improvements, notCompared: comparison.summary.inconclusive + rows.filter(item => item.notExcused?.failure === "unclear" && item.change === "unchanged").length });
    }
  }, SLOW);
  test("the same damage on either side leaves no decision, whatever the results", () => {
    const damage: Array<(item: Experiment) => Experiment> = [
      item => ({ ...item, error: "Interrupted" }), item => ({ ...item, status: "cancelled" }), item => ({ ...item, status: "running" }), item => ({ ...item, completedAt: null }),
      item => ({ ...item, verdict: null }), item => ({ ...item, verdict: item.verdict === "pass" ? "fail" : "pass" }), item => ({ ...item, evaluationVersion: 2 as 1 }), item => ({ ...item, snapshotVersion: 2 as 1 }),
      item => ({ ...item, summary: { ...item.summary, total: 3 } }), item => ({ ...item, summary: { ...item.summary, pass: item.summary.pass + 1 } }), item => ({ ...item, gate: policy(-1) }),
      item => ({ ...item, origin: "promptRun" }), item => ({ ...item, batch: { id: "x", pass: 1, passes: 2, minPassing: 1 } }), item => ({ ...item, results: item.results.slice(0, 1) }), item => ({ ...item, results: [item.results[0], item.results[0]] }),
    ];
    for (const before of letters) for (const after of letters) for (const [index, change] of damage.entries()) {
      const [base, next] = pair(before, after, { gate: policy(0) });
      for (const [left, right] of [[change(base), next], [base, change(next)], [change(base), change(next)]]) {
        const { decision, exitCode } = decideGate(gateEvidence(side(right), side(left), measure));
        expect({ index, before, after, decision, exitCode }).toEqual({ index, before, after, decision: "noDecision", exitCode: 2 });
      }
    }
  }, SLOW);
});
