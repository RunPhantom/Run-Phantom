import { describe, expect, test } from "bun:test";
import type { CaseResult, Experiment } from "../src/evaluations/protocol";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { COMPARISON_PROBLEMS, comparePasses, comparisonProblem } from "../src/evaluations/compare-new-cases";
import { batch, checked, experiment, lettered, measure, missing, side } from "./helpers/evaluation-w3-c";

const regraded = (experiment: Experiment, newCases: string[] = [], removedCases: string[] = []): Experiment => ({
  ...experiment, derivedFrom: { experimentId: "approved", mode: "rules", removedCases },
  ...(newCases.length ? { partial: { missing: newCases.map(id => missing(id, "newCase")) } } : {}),
});
const compare = (baseline: Experiment, candidate: Experiment) => comparePasses(side(baseline), side(candidate), measure);
const refused = (baseline: Experiment[], candidate: Experiment[]) => {
  const problem = comparisonProblem(side(...baseline), side(...candidate));
  if (problem === null) expect(() => comparePasses(side(...baseline), side(...candidate), measure)).not.toThrow();
  else {
    let thrown: unknown;
    try { comparePasses(side(...baseline), side(...candidate), measure); } catch (cause) { thrown = cause; }
    expect(thrown).toBeInstanceOf(EvaluationError);
    expect((thrown as EvaluationError).status).toBe(409);
    expect(COMPARISON_PROBLEMS[problem]).toEndWith(".");
  }
  return problem;
};

describe("comparing two ordinary experiments", () => {
  test("every pair of verdicts gives today's result, with no new fields", () => {
    const comparison = compare(lettered("base", "pppfffiii"), lettered("next", "pfipfipfi"));
    expect(comparison.cases.map(item => item.change)).toEqual(["unchanged", "regression", "inconclusive", "improvement", "unchanged", "inconclusive", "inconclusive", "inconclusive", "inconclusive"]);
    expect(comparison.summary).toEqual({ regressions: 1, improvements: 1, unchanged: 2, inconclusive: 5 });
    expect(Object.keys(comparison)).toEqual(["baselineId", "candidateId", "datasetHash", "summary", "cases"]);
    expect(comparison).toMatchObject({ baselineId: "base", candidateId: "next", datasetHash: "hash-6" });
    expect(comparison.cases[1]).toEqual({ caseId: "c2", caseName: "Case c2", baseline: "pass", candidate: "fail", change: "regression", deltas: { totalTokens: 0, durationMs: 0, costUsd: null } });
  });
  test("a stored pass without complete evidence is compared as unknown", () => {
    const candidate = lettered("next", "p");
    candidate.results[0].snapshot.complete = false;
    expect(compare(lettered("base", "p"), candidate).cases[0]).toMatchObject({ candidate: "inconclusive", change: "inconclusive" });
  });
  test("the same run on both sides could not be compared", () => {
    const comparison = compare(lettered("base", "pp", {}, { 1: { runId: "shared" } }), lettered("next", "pp", {}, { 1: { runId: "shared" } }));
    expect(comparison.cases[0]).toMatchObject({ baseline: "pass", candidate: "pass", change: "inconclusive", deltas: { totalTokens: null, durationMs: null, costUsd: null } });
    expect(comparison.summary).toEqual({ regressions: 0, improvements: 0, unchanged: 1, inconclusive: 1 });
  });
});

describe("new, removed and unanswered cases", () => {
  test("a new case is listed by name and is neither a regression nor an improvement", () => {
    for (const [letter, candidate] of [["p", "pass"], ["f", "fail"], ["i", "inconclusive"]] as const) {
      const comparison = compare(regraded(lettered("base", "pf"), ["c3"]), lettered("next", `pf${letter}`));
      expect(comparison.newCases).toEqual([{ caseId: "c3", caseName: "Case c3", candidate }]);
      expect(comparison.cases.map(item => item.caseId)).toEqual(["c1", "c2"]);
      expect(comparison.summary).toEqual({ regressions: 0, improvements: 0, unchanged: 2, inconclusive: 0 });
    }
  });
  test("a new case that neither side ran is still listed as unknown", () => {
    const candidate = { ...lettered("next", "p"), partial: { missing: [missing("c2", "newCase" as const)] } };
    expect(compare(regraded(lettered("base", "p"), ["c2"]), candidate).newCases).toEqual([{ caseId: "c2", caseName: "Case c2", candidate: "inconclusive" }]);
  });
  test("renaming, retagging or changing the input of a regressed case does not make it new", () => {
    const renamed = { name: "Friendlier name", tags: ["later"] };
    expect(compare(regraded(lettered("base", "p", {}, { 1: renamed })), lettered("next", "f", {}, { 1: renamed })).cases[0])
      .toMatchObject({ caseName: "Friendlier name", change: "regression" });
    const baseline = regraded(lettered("base", "p"));
    baseline.results[0].inputMatch = "mismatch";
    const comparison = compare(baseline, lettered("next", "f"));
    expect(comparison.cases[0]).toMatchObject({ baseline: "inconclusive", candidate: "fail", change: "inconclusive" });
    expect(comparison.newCases).toBeUndefined();
  });
  test("deleting a regressed case names it, and adding it again makes it a new case", () => {
    const comparison = compare(regraded(lettered("base", "p"), ["c2"], ["Cancel an order"]), lettered("next", "pf", {}, { 2: { name: "Cancel an order" } }));
    expect(comparison.removedCases).toEqual(["Cancel an order"]);
    expect(comparison.newCases).toEqual([{ caseId: "c2", caseName: "Cancel an order", candidate: "fail" }]);
  });
  test("removed cases come from either side, and two cases with one name stay two", () => {
    expect(compare(regraded(lettered("base", "p"), [], ["A", "A", "B"]), regraded(lettered("next", "p"), [], ["B", "C"])).removedCases).toEqual(["A", "A", "B", "C"]);
  });
  test("a name removed more often on one side is listed that often, whichever side it is", () => {
    const names = (before: string[], after: string[]) => compare(regraded(lettered("base", "p"), [], before), regraded(lettered("next", "p"), [], after)).removedCases;
    expect(names(["A"], ["A", "A"])).toEqual(["A", "A"]);
    expect(names(["A", "A"], ["A"])).toEqual(["A", "A"]);
    expect(names(["A", "B"], ["B", "A", "B", "C"])).toEqual(["A", "B", "B", "C"]);
    expect(names([], ["A", "A"])).toEqual(["A", "A"]);
  });
  test("a case the candidate did not run stays in the comparison as unknown", () => {
    for (const reason of ["noRun", "notSelected", "newCase"] as const) {
      const candidate = { ...lettered("next", "p"), partial: { missing: [missing("c2", reason)] } };
      expect(compare(lettered("base", "pp"), candidate)).toMatchObject({
        summary: { regressions: 0, improvements: 0, unchanged: 1, inconclusive: 1 },
        cases: [{ caseId: "c1" }, { caseId: "c2", baseline: "pass", candidate: "inconclusive", change: "inconclusive", deltas: { totalTokens: null } }],
      });
    }
  });
  test("a baseline may lack new cases only", () => {
    const base = lettered("base", "p"), next = lettered("next", "pp");
    expect(refused([regraded(base, ["c2"])], [next])).toBeNull();
    for (const reason of ["noRun", "notSelected"] as const) expect(refused([{ ...regraded(base), partial: { missing: [missing("c2", reason)] } }], [next])).toBe("partialBaseline");
    // Only a regrade can know that a case is new.
    expect(refused([{ ...base, partial: { missing: [missing("c2", "newCase")] } }], [next])).toBe("partialBaseline");
  });
  test("a case that only one side knows about is refused, never dropped", () => {
    expect(refused([lettered("base", "p")], [lettered("next", "pp")])).toBe("caseList");
    expect(refused([lettered("base", "pp")], [lettered("next", "p")])).toBe("caseList");
    expect(refused([regraded(lettered("base", "p"), ["c3"])], [lettered("next", "pp")])).toBe("caseList");
  });
});

describe("experiments that cannot be compared", () => {
  test("each mismatch has its own reason", () => {
    const base = lettered("base", "p"), next = lettered("next", "p");
    expect(refused([base], [next])).toBeNull();
    expect(refused([base], [base])).toBe("sameExperiment");
    expect(refused([{ ...base, status: "cancelled" }], [next])).toBe("unfinished");
    expect(refused([base], [{ ...next, status: "running" }])).toBe("unfinished");
    for (const change of [{ datasetId: "x" }, { datasetVersion: 7 }, { datasetHash: "x" }]) expect(refused([base], [{ ...next, ...change }])).toBe("differentRevision");
    expect(refused([base], [lettered("next", "p", {}, { 1: { evaluatorVersion: "code:1" } })])).toBe("differentCheckVersions");
    // An older or newer build could have written either number, on one side or on both.
    for (const change of [{ evaluationVersion: 2 }, { snapshotVersion: 2 }]) {
      const [left, right] = [base, next].map(item => ({ ...item, ...change }) as unknown as Experiment);
      expect([refused([base], [right]), refused([left], [next]), refused([left], [right])]).toEqual(["unknownVersion", "unknownVersion", "unknownVersion"]);
    }
    const longer = lettered("next", "p");
    longer.results[0].checks.push(longer.results[0].checks[0]);
    expect(refused([base], [longer])).toBe("differentCheckVersions");
  });
  test("a prompt run and an agent run are never compared", () => {
    const prompt = lettered("prompt", "p", { origin: "promptRun" });
    expect(refused([lettered("base", "p")], [prompt])).toBe("promptAgainstAgent");
    expect(refused([prompt], [lettered("next", "p")])).toBe("promptAgainstAgent");
    expect(refused([prompt], [lettered("prompt-2", "p", { origin: "promptRun" })])).toBeNull();
    const unlabelled = lettered("next", "p");
    unlabelled.results[0].snapshot.origin = "promptRun";
    expect(refused([lettered("base", "p")], [unlabelled])).toBe("promptAgainstAgent");
  });
  test("the messages other code relies on are unchanged", () => {
    const base = lettered("base", "p");
    expect(() => compare(base, base)).toThrow("Choose two different experiments to compare");
    for (const candidate of [lettered("next", "p", { datasetVersion: 7 }), lettered("next", "p", { status: "running" }), lettered("next", "pp")]) {
      expect(() => compare(base, candidate)).toThrow("Comparison requires completed experiments with identical dataset revisions and evaluator versions");
    }
  });
});

describe("a candidate that ran several times", () => {
  const base = lettered("base", "pp");
  test("asking about any pass gives the verdict of all of them", () => {
    const passes = batch("b", ["pp", "pf", "pf", "pf", "pf"]);
    const answers = passes.map(({ id }) => comparePasses(side(base), { id, passes }, measure));
    for (const [index, answer] of answers.entries()) {
      expect(answer.candidateId).toBe(`b-${index + 1}`);
      expect({ ...answer, candidateId: "" }).toEqual({ ...answers[0], candidateId: "" });
    }
    expect(answers[0].summary).toEqual({ regressions: 1, improvements: 0, unchanged: 1, inconclusive: 0 });
    expect(answers[0].runs).toEqual([{ caseId: "c1", pass: 5, fail: 0, inconclusive: 0, needed: 5 }, { caseId: "c2", pass: 1, fail: 4, inconclusive: 0, needed: 5 }]);
    expect(answers[0].cases.every(item => Object.values(item.deltas).every(value => value === null))).toBe(true);
  });
  test("a batch of one keeps its measurements and shows no run counts", () => {
    const comparison = comparePasses(side(base), side(...batch("b", ["pp"])), measure);
    expect(comparison.runs).toBeUndefined();
    expect(comparison.cases[0].deltas.totalTokens).toBe(0);
  });
  test("one pass alone, an unfinished pass or two passes of one batch are refused", () => {
    const passes = batch("b", ["pp", "pp"]);
    expect(refused([base], [passes[0]])).toBe("passMissing");
    expect(refused([passes[0]], [lettered("next", "pp")])).toBe("passMissing");
    expect(refused([base], [passes[0], { ...passes[1], status: "running" }])).toBe("unfinished");
    expect(refused([base], [passes[0], passes[0]])).toBe("inconsistent");
    expect(comparisonProblem({ id: "b-1", passes }, { id: "b-2", passes })).toBe("sameExperiment");
    expect(comparisonProblem(side(base), { id: "elsewhere", passes })).toBe("inconsistent");
  });
  test("a baseline run hidden in a later pass is still the same run", () => {
    const passes = batch("b", ["pp", "pp"], 1);
    passes[1].results[1].runId = base.results[1].runId;
    expect(comparePasses(side(base), side(...passes), measure).cases.map(item => item.change)).toEqual(["unchanged", "inconclusive"]);
  });
  test("a new case in a batch keeps its run counts", () => {
    const comparison = comparePasses(side(regraded(lettered("base", "p"), ["c2"])), side(...batch("b", ["pp", "pf"])), measure);
    expect(comparison.newCases).toEqual([{ caseId: "c2", caseName: "Case c2", candidate: "fail" }]);
    expect(comparison.runs?.map(item => item.caseId)).toEqual(["c1", "c2"]);
  });
  test("both sides may be batches, and measurements are then left out", () => {
    const comparison = comparePasses(side(...batch("a", ["pp", "pf"], 1)), side(...batch("b", ["pf", "pf"], 1)), measure);
    expect(comparison.cases.map(item => item.change)).toEqual(["unchanged", "regression"]);
    expect(comparePasses(side(...batch("a", ["pp", "pp"])), side(lettered("next", "pp")), measure).cases[0].deltas.totalTokens).toBeNull();
  });
});

describe("a baseline failure excuses nothing while it is in doubt", () => {
  const failing = (change: (result: CaseResult) => void) => { const baseline = lettered("base", "f"); change(baseline.results[0]); return baseline; };
  test.each<[string, (result: CaseResult) => void]>([
    ["its input changed", result => { result.inputMatch = "mismatch"; }],
    ["its input is unavailable", result => { result.inputMatch = "unavailable"; }],
    ["its evidence is incomplete", result => { result.snapshot.complete = false; }],
    ["its only check passed", result => { result.checks[0].status = "pass"; }],
    ["a check is missing", result => { result.case.rules = [{ kind: "json" }, { kind: "json" }]; }],
  ])("when %s", (_name, change) => {
    for (const letter of ["f", "p"]) expect(compare(failing(change), lettered("next", letter)).cases[0]).toMatchObject({ baseline: "inconclusive", change: "inconclusive" });
    expect(compare(failing(() => undefined), lettered("next", "f")).cases[0]).toMatchObject({ baseline: "fail", change: "unchanged" });
  });
  test("an unproven failure of the candidate is shown as failed and is not excused", () => {
    const candidate = lettered("next", "f"), versus = (letter: string) => compare(lettered("base", letter), candidate).cases[0];
    expect(versus("f")).toMatchObject({ baseline: "fail", candidate: "fail", change: "unchanged" });
    candidate.results[0].inputMatch = "mismatch";
    expect(versus("f")).toMatchObject({ baseline: "fail", candidate: "fail", change: "inconclusive" });
    expect(versus("p")).toMatchObject({ candidate: "fail", change: "regression" });
    // Two of three must pass: one proven failure is not enough to call the case failed.
    const passes = batch("b", ["p", "f", "f"], 2);
    passes[1].results[0].snapshot.complete = false;
    expect(comparePasses(side(lettered("base", "f")), side(...passes), measure).cases[0]).toMatchObject({ candidate: "fail", change: "inconclusive" });
  });
  test("one doubtful pass of a baseline batch leaves its failure unproven", () => {
    const passes = batch("a", ["p", "f", "f"], 2);
    const candidate = side(...batch("b", ["f", "f", "f"], 2));
    expect(comparePasses(side(...passes), candidate, measure).cases[0]).toMatchObject({ baseline: "fail", change: "unchanged" });
    passes[2].results[0].inputMatch = "mismatch";
    expect(comparePasses(side(...passes), candidate, measure).cases[0]).toMatchObject({ baseline: "inconclusive", change: "inconclusive" });
  });
});

describe("the candidate's rule judges both sides", () => {
  const versus = (baseline: Experiment[], candidate: Experiment[]) => comparePasses(side(...baseline), side(...candidate), measure).cases[0];
  const tagged = { 1: { tags: ["safety"] } }, safety = { gate: { minPassRate: 0.5, mustPassTags: ["safety"] } };
  test("a baseline that failed only by its stricter rule hides no regression", () => {
    const strictByTag = batch("a", ["p", "p", "p", "p", "f"], 4, safety, tagged), strictByCount = batch("a", ["p", "p", "p", "p", "f"], 5);
    for (const baseline of [strictByTag, strictByCount]) {
      expect(versus(baseline, batch("b", ["p", "p", "p", "f", "f"], 4, {}, tagged))).toMatchObject({ baseline: "pass", candidate: "fail", change: "regression" });
    }
    // Fewer passing runs are not an improvement because less is asked of them.
    expect(versus(batch("a", ["p", "p", "f"], 3), batch("b", ["p", "f", "f"], 1)).change).toBe("unchanged");
  });
  test("other numbers of runs count only when every baseline run agrees", () => {
    expect(versus(batch("a", ["p", "f", "f"], 3), batch("b", ["f", "f", "f"], 2))).toMatchObject({ baseline: "fail", change: "unchanged" });
    expect(versus(batch("a", ["f", "f"], 1), batch("b", ["p", "f", "f"], 2)).change).toBe("unchanged");
    expect(versus(batch("a", ["p", "p"], 1), batch("b", ["p", "f", "f"], 2)).change).toBe("regression");
    expect(versus(batch("a", ["p", "f"], 1), batch("b", ["p", "f", "f"], 2)).change).toBe("inconclusive");
  });
  test("a baseline batch that failed some runs does not excuse one failing run", () => {
    expect(versus(batch("a", ["p", "p", "p", "p", "f"], 5), [lettered("next", "f")]).change).toBe("inconclusive");
    expect(versus(batch("a", ["f", "f", "f", "f", "f"], 5), [lettered("next", "f")]).change).toBe("unchanged");
    expect(versus(batch("a", ["p", "p", "p", "p", "f"], 5), [lettered("next", "p")]).change).toBe("inconclusive");
    // "Two of three" says nothing about five runs, although one pass is fewer than two.
    expect(versus(batch("a", ["p", "f", "f", "f", "f"], 5), batch("b", ["p", "f", "f"], 2)).change).toBe("inconclusive");
  });
  test("the rule the baseline was saved with changes nothing", () => {
    const rolls = ["ppp", "ppf", "pff", "fff", "ppi", "pif", "iif", "iii"];
    for (const before of rolls) for (const after of rolls) for (const needed of [1, 2, 3]) {
      const rows = [1, 2, 3].map(own => versus(batch("a", [...before], own), batch("b", [...after], needed)));
      for (const row of rows) expect(row).toEqual(rows[0]);
    }
  });
});

describe("a failure that is more than the old one", () => {
  const row = (before: string, after: string) => compare(experiment("base", [checked("c1", before, "b")]), experiment("next", [checked("c1", after, "n")])).cases[0];
  test("keeps today's change and says which checks are behind it", () => {
    expect(row("fp", "pf")).toMatchObject({ change: "unchanged", notExcused: { failure: "new", checks: [1] } });
    expect(row("fpp", "fff")).toMatchObject({ change: "unchanged", notExcused: { failure: "new", checks: [1, 2] } });
    expect(row("fp", "fi")).toMatchObject({ change: "unchanged", notExcused: { failure: "unclear", checks: [1] } });
    expect(row("fi", "ff")).toMatchObject({ change: "unchanged", notExcused: { failure: "unclear", checks: [1] } });
    // Another check that was in doubt before does not blur the one that certainly broke.
    expect(row("fpi", "ffp")).toMatchObject({ change: "unchanged", notExcused: { failure: "new", checks: [1] } });
    // Even an old failure has to be seen again before it can be excused.
    expect(row("ffp", "fip")).toMatchObject({ change: "unchanged", notExcused: { failure: "unclear", checks: [1] } });
    const once = ["fp", "ip", "fp"].map((letters, index) => experiment(`b-${index}`, [checked("c1", letters, `b${index}`)], { batch: { id: "b", pass: index + 1, passes: 3, minPassing: 2 } }));
    expect(comparePasses(side(experiment("base", [checked("c1", "fp", "a")])), side(...once), measure).cases[0]).toMatchObject({ change: "unchanged", notExcused: { failure: "unclear", checks: [0] } });
    // Two other checks failed once each. Each is within "two of three", but together they fail the case without the old failure.
    const three = (id: string, runs: string[]) => runs.map((letters, index) => experiment(`${id}-${index}`, [checked("c1", letters, `${id}${index}`)], { batch: { id, pass: index + 1, passes: 3, minPassing: 2 } }));
    expect(comparePasses(side(...three("a", ["fpp", "fpp", "fpp"])), side(...three("b", ["fpp", "ffp", "fpf"])), measure).cases[0]).toMatchObject({ change: "unchanged", notExcused: { failure: "new", checks: [] } });
    for (const [before, after] of [["fp", "fp"], ["ff", "pf"], ["pp", "pf"], ["pf", "pp"]]) expect(row(before, after).notExcused).toBeUndefined();
  });
});

test("comparing changes none of its input", () => {
  const baseline = regraded(lettered("base", "pf"), ["c3"], ["Old"]), candidate = lettered("next", "fpp");
  const before = structuredClone([baseline, candidate]);
  const comparison = compare(baseline, candidate);
  comparison.removedCases!.push("changed");
  expect([baseline, candidate]).toEqual(before);
});
test("50 cases are compared and 51 are refused", () => {
  for (const total of [49, 50]) expect(refused([lettered("base", "p".repeat(total))], [lettered("next", "p".repeat(total))])).toBeNull();
  expect(refused([lettered("base", "p".repeat(51))], [lettered("next", "p".repeat(51))])).toBe("inconsistent");
});
