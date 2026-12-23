import { describe, expect, test } from "bun:test";
import type { CaseResult, Experiment, GatePolicy } from "../src/evaluations/protocol";
import { caseVerdict, foldPasses, MAX_PASSES, provenVerdict, recordRun, runsVerdict, runVerdict } from "../src/evaluations/batch-fold";
import { batch, caseResult, experiment, lettered, missing } from "./helpers/evaluation-w3-c";

const statuses = (passes: Experiment[]) => foldPasses(passes).cases.map(item => item.status);

describe("one verdict for several runs", () => {
  test("every split up to ten runs matches the rule and never passes on unknown runs", () => {
    for (let pass = 0; pass <= 10; pass++) for (let fail = 0; pass + fail <= 10; fail++) for (let inconclusive = 0; pass + fail + inconclusive <= 10; inconclusive++) {
      const total = pass + fail + inconclusive;
      for (let needed = 1; needed <= total; needed++) {
        const verdict = runsVerdict({ pass, fail, inconclusive, needed });
        // Settle each unknown run both ways: a verdict is given only when it could not have come out differently.
        const worst = pass >= needed, best = pass + inconclusive >= needed;
        expect(verdict).toBe(worst ? "pass" : best ? "inconclusive" : "fail");
      }
    }
  });
  test("four, three and five of five around a rule of four", () => {
    expect(runsVerdict({ pass: 5, fail: 0, inconclusive: 0, needed: 4 })).toBe("pass");
    expect(runsVerdict({ pass: 4, fail: 1, inconclusive: 0, needed: 4 })).toBe("pass");
    expect(runsVerdict({ pass: 3, fail: 2, inconclusive: 0, needed: 4 })).toBe("fail");
    expect(runsVerdict({ pass: 3, fail: 1, inconclusive: 1, needed: 4 })).toBe("inconclusive");
  });
  test("a rule that asks for nothing, or for more runs than exist, never passes", () => {
    for (const needed of [0, -1, 6, 1.5, NaN]) expect(runsVerdict({ pass: 5, fail: 0, inconclusive: 0, needed })).toBe("inconclusive");
    expect(runsVerdict({ pass: 0, fail: 0, inconclusive: 0, needed: 0 })).toBe("inconclusive");
    expect(runsVerdict({ pass: 1, fail: -1, inconclusive: 1, needed: 1 })).toBe("inconclusive");
  });
});

describe("the verdict of one saved result", () => {
  test("a stored pass needs matching input, complete evidence and every check", () => {
    const good = caseResult("a", "pass");
    expect(caseVerdict(good)).toBe("pass");
    expect(caseVerdict({ ...good, inputMatch: "mismatch" })).toBe("inconclusive");
    expect(caseVerdict({ ...good, snapshot: { ...good.snapshot, complete: false } })).toBe("inconclusive");
    expect(caseVerdict({ ...good, checks: [] })).toBe("inconclusive");
    expect(caseVerdict({ ...good, checks: [], case: { ...good.case, rules: [] } })).toBe("inconclusive");
    expect(caseVerdict({ ...good, case: { ...good.case, rules: [{ kind: "json" }, { kind: "json" }] } })).toBe("inconclusive");
    expect(caseVerdict({ ...good, checks: [{ ...good.checks[0], status: "fail" }] })).toBe("fail");
    expect(caseVerdict({ ...good, status: "inconclusive" })).toBe("inconclusive");
    expect(caseVerdict({ ...caseResult("a", "fail"), snapshot: { ...good.snapshot, complete: false } })).toBe("fail");
  });
});

describe("the verdict of one saved result for a comparison", () => {
  test("a failure needs the same proof as a pass", () => {
    const failed = caseResult("a", "fail"), passed = caseResult("a", "pass");
    expect(provenVerdict(recordRun(failed))).toBe("fail");
    // One check failed for certain, so the unknown one cannot change the result.
    expect(provenVerdict(recordRun({ ...failed, checks: [failed.checks[0], { ...failed.checks[0], status: "inconclusive" }], case: { ...failed.case, rules: [{ kind: "json" }, { kind: "json" }] } }))).toBe("fail");
    const doubtful: CaseResult[] = [
      { ...failed, inputMatch: "mismatch" }, { ...failed, inputMatch: "unavailable" }, { ...failed, snapshot: { ...failed.snapshot, complete: false } },
      { ...failed, checks: [] }, { ...failed, checks: [], case: { ...failed.case, rules: [] } }, { ...failed, checks: passed.checks },
      { ...failed, case: { ...failed.case, rules: [{ kind: "json" }, { kind: "json" }] } }, { ...passed, checks: failed.checks }, { ...failed, status: "inconclusive" },
    ];
    for (const result of doubtful) {
      expect(provenVerdict(recordRun(result))).toBe("inconclusive");
      expect(caseVerdict(result)).toBe("fail");
    }
  });
  test("a record gives the same verdict as the result, and one in doubt keeps no check", () => {
    const all = ["pass", "fail", "inconclusive"] as const, base = caseResult("a", "pass");
    for (const status of all) for (const one of all) for (const two of all) for (const inputMatch of ["match", "mismatch"] as const) for (const complete of [true, false]) for (const rules of [1, 2]) {
      const result: CaseResult = { ...base, status, inputMatch, checks: [one, two].map(item => ({ ...base.checks[0], status: item })), snapshot: { ...base.snapshot, complete },
        case: { ...base.case, rules: Array.from({ length: rules }, () => ({ kind: "json" as const })) } };
      const record = recordRun(result);
      expect(runVerdict(record)).toBe(caseVerdict(result));
      if (inputMatch !== "match" || !complete || rules !== 2) expect(record).toBeString();
      else if (typeof record !== "string") expect(record).toEqual([one, two]);
    }
  });
  test("passes and unknown results read the same either way", () => {
    const passed = caseResult("a", "pass");
    for (const result of [passed, caseResult("a", "inconclusive"), { ...passed, inputMatch: "mismatch" as const }, { ...passed, checks: [] }]) expect(provenVerdict(recordRun(result))).toBe(caseVerdict(result));
  });
});

describe("folding passes", () => {
  test("an ordinary experiment is one pass that must pass", () => {
    const fold = foldPasses([lettered("e", "pfi")]);
    expect(fold).toMatchObject({ passes: 1, problem: null, omitted: [] });
    expect(fold.cases.map(({ status, pass, fail, inconclusive, needed }) => ({ status, pass, fail, inconclusive, needed }))).toEqual([
      { status: "pass", pass: 1, fail: 0, inconclusive: 0, needed: 1 }, { status: "fail", pass: 0, fail: 1, inconclusive: 0, needed: 1 },
      { status: "inconclusive", pass: 0, fail: 0, inconclusive: 1, needed: 1 }]);
  });
  test("a clean first pass does not speak for the rest, in any order", () => {
    const passes = batch("b", ["pp", "pf", "pf", "pf", "pf"], 4);
    expect(statuses(passes)).toEqual(["pass", "fail"]);
    expect(foldPasses([...passes].reverse())).toEqual(foldPasses(passes));
  });
  test("four of five passes an ordinary case and fails a must-pass case", () => {
    const gate = { minPassRate: 1, mustPassTags: ["safety"] };
    const fold = foldPasses(batch("b", ["pp", "pp", "pp", "pp", "ff"], 4, { gate }, { 2: { tags: ["safety"] } }));
    expect(fold.cases.map(({ needed, mustPass, status }) => ({ needed, mustPass, status }))).toEqual([
      { needed: 4, mustPass: false, status: "pass" }, { needed: 5, mustPass: true, status: "fail" }]);
    expect(foldPasses(batch("b", ["p", "p", "p", "p", "i"], 4, { gate }, { 1: { tags: ["safety"] } })).cases[0].status).toBe("inconclusive");
  });
  test("a case without a run in one pass counts as unknown, never as passed or absent", () => {
    const passes = batch("b", ["pp", "pp", "pp"], 3);
    passes[2] = { ...passes[2], results: passes[2].results.slice(0, 1), partial: { missing: [missing("c2", "noRun")] } };
    expect(foldPasses(passes).cases[1]).toMatchObject({ pass: 2, fail: 0, inconclusive: 1, status: "inconclusive", noRun: false });
    // The same gap with no record of why the case is absent.
    passes[2] = { ...passes[2], partial: undefined };
    expect(foldPasses(passes)).toMatchObject({ problem: "inconsistent", cases: [{}, { pass: 2, inconclusive: 1, status: "inconclusive" }] });
  });
  test("a case that never ran keeps its place and says so", () => {
    const fold = foldPasses([{ ...lettered("e", "p"), partial: { missing: [missing("c2", "noRun")] } }]);
    expect(fold.cases[1]).toMatchObject({ caseId: "c2", caseName: "Case c2", noRun: true, tags: null, status: "inconclusive" });
  });
  test("cases left out on purpose are listed apart, and every pass must leave out the same ones", () => {
    const left = { partial: { missing: [missing("c2", "notSelected")] } };
    expect(foldPasses([{ ...lettered("e", "p"), ...left }])).toMatchObject({ omitted: [{ caseId: "c2", caseName: "Case c2" }], cases: [{ caseId: "c1" }] });
    const passes = batch("b", ["pp", "pp"], 1);
    passes[1] = { ...passes[1], results: passes[1].results.slice(0, 1), ...left };
    // One of two would satisfy the rule, but nobody chose to judge this case once.
    expect(foldPasses(passes)).toMatchObject({ problem: "inconsistent", omitted: [], cases: [{ caseId: "c1" }, { caseId: "c2", pass: 1, inconclusive: 1, status: "inconclusive" }] });
  });
  test("a case may be unanswered in one pass and left out in none", () => {
    const passes = batch("b", ["pp", "pp"], 1);
    const second = (reason: "noRun" | "newCase" | "notSelected") => foldPasses([passes[0], { ...passes[1], results: passes[1].results.slice(0, 1), partial: { missing: [missing("c2", reason)] } }]).problem;
    expect([second("noRun"), second("newCase"), second("notSelected")]).toEqual([null, null, "inconsistent"]);
  });
  test("one experiment with two results for a case is refused", () => {
    expect(foldPasses([experiment("e", [caseResult("c1", "pass", { runId: "a" }), caseResult("c1", "fail", { runId: "b" })])]).problem).toBe("inconsistent");
    expect(foldPasses([{ ...lettered("e", "p"), partial: { missing: [missing("c1", "noRun")] } }]).problem).toBe("inconsistent");
  });
  test("one captured run cannot count as two passes", () => {
    const passes = batch("b", ["p", "p"], 2, {}, { 1: { runId: "same" } });
    expect(foldPasses(passes).cases[0]).toMatchObject({ pass: 1, inconclusive: 1, status: "inconclusive" });
    for (const letters of [["p", "f"], ["f", "p"]]) {
      expect(foldPasses(batch("b", letters, 1, {}, { 1: { runId: "same" } })).cases[0]).toMatchObject({ pass: 0, fail: 0, inconclusive: 2, status: "inconclusive" });
    }
  });
  test("a missing or unfinished pass is a problem even when every present run passed", () => {
    const passes = batch("b", ["p", "p", "p"], 2);
    expect(foldPasses(passes).problem).toBeNull();
    expect(foldPasses(passes.slice(0, 2)).problem).toBe("passMissing");
    expect(foldPasses([passes[0]]).problem).toBe("passMissing");
    for (const status of ["queued", "running", "cancelled"] as const) expect(foldPasses([passes[0], passes[1], { ...passes[2], status }]).problem).toBe("unfinished");
    // Progress is still shown: two of three needed two.
    expect(foldPasses(passes.slice(0, 2)).cases[0]).toMatchObject({ pass: 2, inconclusive: 1, status: "pass" });
  });
  test("passes that do not belong together give no usable verdict", () => {
    const [first, second] = batch("b", ["p", "p"], 1);
    const other = (change: Partial<Experiment>) => foldPasses([first, { ...second, ...change }]);
    const link = second.batch!;
    const wrong: Array<Partial<Experiment>> = [
      { batch: { ...link, id: "other" } }, { batch: { ...link, pass: 1 } }, { batch: { ...link, pass: 0 } }, { batch: { ...link, pass: 3 } },
      { batch: { ...link, passes: 3 } }, { batch: { ...link, minPassing: 2 } }, { batch: undefined },
      { datasetHash: "hash-7" }, { datasetVersion: 7 }, { datasetId: "other" }, { origin: "promptRun" },
      { gate: { minPassRate: 0.5, mustPassTags: [] } }, { gate: { minPassRate: 1, mustPassTags: ["x"] } },
      { results: [caseResult("c1", "pass", { runId: "r2", evaluatorVersion: "code:1" })] },
      { results: [caseResult("c1", "pass", { runId: "r2" }), caseResult("c1", "pass", { runId: "r3" })] },
      { partial: { missing: [missing("c1", "noRun")] } },
      { results: [caseResult("c1", "pass", { runId: "r2", tags: ["safety"] })] },
      { derivedFrom: { experimentId: "a", mode: "rules", removedCases: [] } },
    ];
    for (const change of wrong) {
      const fold = other(change);
      expect({ change, problem: fold.problem }).toEqual({ change, problem: "inconsistent" });
      expect(fold.cases.every(item => item.status === "inconclusive")).toBe(true);
    }
    expect(foldPasses([lettered("a", "p"), lettered("b", "p")]).problem).toBe("inconsistent");
    expect(other({ gate: { minPassRate: 1, mustPassTags: [] } }).problem).toBeNull();
  });
  test("regraded passes must agree on what was removed, whatever their order", () => {
    const passes = (first: string[], second: string[]) => batch("b", ["p", "p"], 1).map((pass, index): Experiment =>
      ({ ...pass, derivedFrom: { experimentId: `source-${index}`, mode: "rules", removedCases: [first, second][index] } }));
    expect(foldPasses(passes(["A", "B"], ["B", "A"])).problem).toBeNull();
    for (const [first, second] of [[[], ["Refund"]], [["Refund"], []], [["A"], ["A", "A"]]]) expect(foldPasses(passes(first, second)).problem).toBe("inconsistent");
    const [one, two] = passes([], []);
    expect(foldPasses([one, { ...two, derivedFrom: { ...two.derivedFrom!, mode: "unfinished" } }]).problem).toBe("inconsistent");
  });
  test("a version this build does not know gives no usable verdict", () => {
    const known = lettered("e", "p"), snapshot = caseResult("c1", "pass");
    const unknown = [{ ...known, evaluationVersion: 2 }, { ...known, snapshotVersion: 9 }, { ...known, evaluationVersion: undefined },
      { ...known, results: [{ ...snapshot, snapshot: { ...snapshot.snapshot, version: 2 } }] }] as unknown as Experiment[];
    for (const experiment of unknown) expect(foldPasses([experiment])).toMatchObject({ problem: "unknownVersion", cases: [{ status: "inconclusive" }] });
    const passes = batch("b", ["p", "p"], 1);
    expect(foldPasses([passes[0], { ...passes[1], evaluationVersion: 2 } as unknown as Experiment]).problem).toBe("unknownVersion");
    expect(foldPasses(passes.map(pass => ({ ...pass, evaluationVersion: 2 }) as unknown as Experiment)).problem).toBe("unknownVersion");
  });
  test("a frozen gate that cannot be read gives no usable verdict and does not throw", () => {
    for (const gate of [{ minPassRate: null, mustPassTags: [] }, { minPassRate: 1, mustPassTags: null }, { minPassRate: 1, mustPassTags: "safety" }, { minPassRate: 1 }, 5]) {
      expect(foldPasses([lettered("e", "p", { gate: gate as unknown as GatePolicy })])).toMatchObject({ problem: "invalidGate", cases: [{ status: "inconclusive" }] });
    }
  });
  test("one to ten passes are accepted and the rule must fit them", () => {
    expect(MAX_PASSES).toBe(10);
    for (const total of [1, 9, 10]) expect(foldPasses(batch("b", Array<string>(total).fill("p")))).toMatchObject({ problem: null, passes: total });
    expect(foldPasses(batch("b", Array<string>(11).fill("p"))).problem).toBe("inconsistent");
    for (const minPassing of [1, 2, 3]) expect(foldPasses(batch("b", ["p", "p", "p"], minPassing)).problem).toBeNull();
    for (const minPassing of [0, 4, 1.5]) expect(foldPasses(batch("b", ["p", "p", "p"], minPassing)).problem).toBe("inconsistent");
    expect(() => foldPasses([])).toThrow(RangeError);
  });
  test("at most 50 cases are folded", () => {
    for (const total of [49, 50]) expect(foldPasses([lettered("e", "p".repeat(total))]).problem).toBeNull();
    expect(foldPasses([lettered("e", "p".repeat(51))]).problem).toBe("inconsistent");
    expect(foldPasses([{ ...lettered("e", "p".repeat(50)), partial: { missing: [missing("c51", "noRun")] } }]).problem).toBe("inconsistent");
  });
  test("prompt runs are recognised from the experiment or from any of its evidence", () => {
    expect(foldPasses([lettered("e", "p")]).promptRun).toBe(false);
    expect(foldPasses([lettered("e", "p", { origin: "promptRun" })]).promptRun).toBe(true);
    const hidden = caseResult("c2", "pass");
    hidden.snapshot.origin = "promptRun";
    expect(foldPasses([experiment("e", [caseResult("c1", "pass"), hidden])]).promptRun).toBe(true);
  });
  test("folding changes none of its input", () => {
    const passes = batch("b", ["pf", "ip"], 1, { gate: { minPassRate: 1, mustPassTags: ["z", "a"] } });
    const before = structuredClone(passes);
    foldPasses(passes);
    expect(passes).toEqual(before);
  });
});
