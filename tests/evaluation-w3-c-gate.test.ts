import { describe, expect, test } from "bun:test";
import type { Experiment, GatePolicy, Status } from "../src/evaluations/protocol";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { DEFAULT_GATE, decideGate, gateEvidence, gatePolicyProblem, MAX_MUST_PASS_TAGS, noDecision, tightenGate, type GateCase, type GateEvidence, type GateLimits } from "../src/evaluations/gate";
import { batch, checked, experiment, lettered, measure, missing, side } from "./helpers/evaluation-w3-c";

const gate = (minPassRate: number, ...mustPassTags: string[]): GatePolicy => ({ minPassRate, mustPassTags });
function judge(candidate: Experiment | Experiment[], baseline?: Experiment, limits?: GateLimits) {
  const passes = Array.isArray(candidate) ? candidate : [candidate];
  return decideGate(gateEvidence(side(...passes), baseline ? side(baseline) : null, measure), limits);
}
type CaseStatus = Status | "noRun" | "notSelected";
type Against = Status | "newCase" | "notComparable";
/** Cases with one check that ran once, described by their verdict now and in the baseline. */
const evidence = (cases: Array<Partial<GateCase> & { status?: CaseStatus; against?: Against }>, policy = DEFAULT_GATE, compared = true): GateEvidence => ({
  baselineId: compared ? "base" : null, policy, passes: 1, minPassing: 1, baselinePasses: compared ? 1 : null, problems: [], baselineProblems: [], comparisonProblem: null, removedCases: [],
  cases: cases.map(({ status = "pass", against = "pass", ...item }, index): GateCase => {
    const state = status === "noRun" || status === "notSelected" ? status : "ran";
    return { caseId: `c${index + 1}`, caseName: `Case ${index + 1}`, state, runs: status === "noRun" || status === "notSelected" ? [] : [[status]],
      baseline: !compared ? null : against === "newCase" ? "newCase" : [[against === "notComparable" ? "pass" : against]], sameRun: compared && against === "notComparable" && state === "ran", deltas: null, ...item, tags: state === "ran" ? item.tags ?? [] : null };
  }),
});

describe("what passes", () => {
  test("every case passed and nothing got worse", () => {
    expect(judge(lettered("next", "ppp"), lettered("base", "ppf"))).toMatchObject({ decision: "passes", exitCode: 0, reasons: [], summary: "All 3 cases passed and no result got worse.",
      counts: { regressions: 0, stillFailing: 0, fixed: 1, stillPassing: 2, notCompared: 0, newCases: 0, notChecked: 0 } });
    expect(judge(lettered("next", "ppp"))).toMatchObject({ decision: "passes", exitCode: 0, summary: "All 3 cases passed. No baseline was compared." });
  });
  test("a lower rate allows only failures the baseline already had", () => {
    const allowed = judge(lettered("next", "pppppppppf", { gate: gate(0.9) }), lettered("base", "pppppppppf"));
    expect(allowed).toMatchObject({ decision: "passes", exitCode: 0, reasons: [], summary: "9 of 10 cases passed and no result got worse. 1 case also failed in the baseline." });
  });
  test("a new case that passed is named and does not block", () => {
    const baseline = lettered("base", "p", { derivedFrom: { experimentId: "a", mode: "rules", removedCases: [] }, partial: { missing: [missing("c2", "newCase")] } });
    expect(judge(lettered("next", "pp"), baseline)).toMatchObject({ decision: "passes", newCases: [{ caseId: "c2", caseName: "Case c2", candidate: "pass" }], counts: { regressions: 0, fixed: 0, newCases: 1 } });
  });
});

describe("false passes", () => {
  test("leaving out the failing case gives no decision, and a case with no run blocks", () => {
    const partial = (reason: "noRun" | "notSelected") => judge({ ...lettered("next", "pp"), partial: { missing: [missing("c3", reason)] } }, lettered("base", "ppf"));
    expect(partial("notSelected")).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "Only 2 of 3 cases were run." });
    expect(partial("noRun")).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 case could not be checked." });
  });
  test("a rerun of the failed cases gives no decision, whatever else is wrong", () => {
    const rerun = { ...lettered("next", "pff"), partial: { missing: Array.from({ length: 8 }, (_, index) => missing(`c${index + 4}`, "notSelected")) } };
    const result = judge(rerun, lettered("base", "ppppppppppp"));
    expect(result).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "Only 3 of 11 cases were run." });
    expect(result.counts.regressions).toBe(2);
  });
  test("one clean pass of five is blocked by the other four, whichever is asked about", () => {
    const passes = batch("b", ["pp", "pf", "pf", "pf", "pf"]), baseline = lettered("base", "pp");
    for (const { id } of passes) {
      expect(decideGate(gateEvidence({ id, passes }, side(baseline), measure))).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 regression." });
    }
    expect(judge(passes)).toMatchObject({ decision: "blocked", exitCode: 1 });
  });
  test("a pass that skipped or lost a case gives no decision, although the rest satisfy the rule", () => {
    for (const partial of [{ missing: [missing("c2", "notSelected")] }, undefined]) {
      const passes = batch("b", ["pp", "pp", "pf"], 2);
      expect(judge(passes).decision).toBe("passes");
      passes[2] = { ...lettered("b-3", "p", { batch: passes[2].batch }), partial };
      expect(judge(passes)).toMatchObject({ decision: "noDecision", exitCode: 2 });
    }
  });
  test("a missing or unfinished pass gives no decision", () => {
    const passes = batch("b", ["p", "p", "p"], 1);
    expect(judge([passes[0]])).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "Some passes of this batch are missing." });
    expect(judge([passes[0], passes[1], { ...passes[2], status: "running" }])).toMatchObject({ decision: "noDecision", summary: "This experiment has not finished." });
    expect(judge([passes[0], passes[1], { ...passes[2], error: "Interrupted by daemon restart" }]).decision).toBe("noDecision");
  });
  test("four of five hides no must-pass failure", () => {
    const run = (policy: GatePolicy) => judge(batch("b", ["p", "p", "p", "p", "f"], 4, { gate: policy }, { 1: { tags: ["safety"] } }));
    expect(run(gate(1)).decision).toBe("passes");
    expect(run(gate(1, "safety"))).toMatchObject({ decision: "blocked", exitCode: 1 });
  });
  test("a must-pass case blocks at any rate, even when the baseline failed it too", () => {
    const options = { 1: { tags: ["safety"] } };
    const run = (policy: GatePolicy) => judge(lettered("next", "fppp", { gate: policy }, options), lettered("base", "fppp", {}, options));
    expect(run(gate(0.5)).decision).toBe("passes");
    expect(run(gate(0.5, "safety"))).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 must-pass case did not pass." });
  });
  test("a must-pass tag that matches no case blocks and names the tag", () => {
    const result = judge(lettered("next", "p", { gate: gate(1, "saftey") }, { 1: { tags: ["safety"] } }), lettered("base", "p"));
    expect(result).toMatchObject({ decision: "blocked", exitCode: 1, summary: 'No case has the must-pass tag "saftey".' });
    expect(result.reasons).toEqual(['No case has the must-pass tag "saftey".']);
    // The only case that could carry the tag never ran, so the page must not call it a typo.
    const unanswered = judge({ ...lettered("next", "p", { gate: gate(1, "safety") }), partial: { missing: [missing("c2", "noRun")] } });
    expect(unanswered.summary).toBe('1 case could not be checked. No case that ran has the must-pass tag "safety".');
  });
  test("a case without a run may be a must-pass case, so nobody is told that all of those passed", () => {
    const partial = (policy: GatePolicy, reason: "noRun" | "notSelected") => judge({ ...lettered("next", "p", { gate: policy }, { 1: { tags: ["safety"] } }), partial: { missing: [missing("c2", reason)] } }).requirements.find(item => item.id === "mustPass");
    expect(partial(gate(1, "safety"), "noRun")).toMatchObject({ state: "unknown", caseIds: ["c2"] });
    expect(partial(gate(1, "safety"), "notSelected")).toMatchObject({ state: "unknown", caseIds: [] });
    expect(partial(gate(1), "noRun")).toBeUndefined();
  });
  test("a lower pass rate hides no regression", () => {
    const candidate = lettered("next", "ppppppppppf", { gate: gate(0.9) });
    expect(judge(candidate)).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 case failed. Without a baseline, every case must pass." });
    expect(judge(candidate, lettered("base", "ppppppppppp"))).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 regression." });
    expect(judge(candidate, lettered("base", "ppppppppppf")).decision).toBe("passes");
  });
  test("a lower rate excuses no unknown case, comparison or new case", () => {
    const loose = gate(0);
    expect(judge(lettered("next", "pi", { gate: loose }), lettered("base", "pf"))).toMatchObject({ decision: "blocked", summary: "1 case could not be checked." });
    expect(judge(lettered("next", "pp", { gate: loose }), lettered("base", "pi"))).toMatchObject({ decision: "blocked", summary: "1 case could not be compared." });
    const baseline = lettered("base", "p", { derivedFrom: { experimentId: "a", mode: "rules", removedCases: [] }, partial: { missing: [missing("c2", "newCase")] } });
    expect(judge(lettered("next", "pf", { gate: loose }), baseline)).toMatchObject({ decision: "blocked", summary: "1 new case failed." });
    expect(judge(lettered("next", "pi", { gate: loose }), baseline)).toMatchObject({ decision: "blocked", summary: "1 case could not be checked." });
  });
  test("editing or deleting a regressed case does not hide it", () => {
    const edited = lettered("base", "pp", { derivedFrom: { experimentId: "a", mode: "rules", removedCases: ["Cancel an order"] } });
    edited.results[1].inputMatch = "mismatch";
    expect(judge(lettered("next", "pf"), edited)).toMatchObject({ decision: "blocked", summary: "1 case could not be compared.", removedCases: ["Cancel an order"] });
    expect(judge(lettered("next", "pp"), lettered("base", "pp", { derivedFrom: { experimentId: "a", mode: "rules", removedCases: ["Cancel an order"] } })))
      .toMatchObject({ decision: "passes", removedCases: ["Cancel an order"] });
    expect(judge(lettered("next", "p", { derivedFrom: { experimentId: "a", mode: "rules", removedCases: ["Cancel an order"] } })).removedCases).toEqual(["Cancel an order"]);
  });
  test("a case only one pass knows was removed is named and leaves no decision, in any order", () => {
    const [first, second] = batch("b", ["p", "p"]).map((pass, index): Experiment => ({ ...pass, derivedFrom: { experimentId: "a", mode: "rules", removedCases: index ? ["Refund"] : [] } }));
    for (const passes of [[first, second], [second, first]]) expect(judge(passes)).toMatchObject({ decision: "noDecision", exitCode: 2, removedCases: ["Refund"] });
  });
  test("a batch whose own rule is damaged still names its removed cases", () => {
    const damaged = batch("b", ["p", "p"], 0, { derivedFrom: { experimentId: "a", mode: "rules", removedCases: ["Refund"] } });
    expect(judge(damaged)).toMatchObject({ decision: "noDecision", exitCode: 2, removedCases: ["Refund"] });
  });
  test("a run compared with itself blocks", () => {
    const same = { 1: { runId: "same" } };
    expect(judge(lettered("next", "p", {}, same), lettered("base", "p", {}, same))).toMatchObject({ decision: "blocked", summary: "1 case could not be compared." });
  });
  test("a prompt run gets no decision, labelled or not", () => {
    expect(judge(lettered("next", "p", { origin: "promptRun" }))).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "A prompt run cannot decide a release, because it never ran your agent." });
    const unlabelled = lettered("next", "p");
    unlabelled.results[0].snapshot.origin = "promptRun";
    expect(judge(unlabelled).decision).toBe("noDecision");
  });
  test("cancelled, running, interrupted and empty experiments get no decision", () => {
    for (const status of ["queued", "running", "cancelled"] as const) expect(judge(lettered("next", "p", { status }))).toMatchObject({ decision: "noDecision", exitCode: 2 });
    expect(judge(lettered("next", "p", { error: "Interrupted by daemon restart" })).decision).toBe("noDecision");
    expect(judge(lettered("next", ""))).toMatchObject({ decision: "noDecision", summary: "There are no cases to judge.",
      reasons: ["Experiment has no evaluated cases.", "Experiment does not have a passing machine verdict."] });
  });
  test("a stored verdict or count that contradicts the evidence gets no decision", () => {
    expect(judge(lettered("next", "p", { verdict: "fail" })).decision).toBe("noDecision");
    const candidate = lettered("next", "pp");
    candidate.summary.total = 3;
    expect(judge(candidate).decision).toBe("noDecision");
    candidate.summary.total = 2;
    expect(judge(candidate).decision).toBe("passes");
    // A partial experiment may count its missing cases in the total or leave them out.
    candidate.partial = { missing: [missing("c3", "noRun")] };
    for (const [total, decision] of [[1, "noDecision"], [2, "blocked"], [3, "blocked"], [4, "noDecision"]] as const) {
      candidate.summary.total = total;
      expect(judge(candidate).decision).toBe(decision);
    }
    expect(gateEvidence(side(candidate), null, measure).cases.map(item => [item.state, item.runs])).toEqual([["ran", [["pass"]]], ["ran", [["pass"]]], ["noRun", []]]);
  });
  test("two sides that cannot be compared give no decision and say why", () => {
    const next = lettered("next", "pp");
    for (const [baseline, summary] of [
      [lettered("base", "p"), "These experiments do not cover the same cases."],
      [lettered("base", "pp", { datasetHash: "x" }), "These experiments used different revisions. Regrade both on one revision to compare."],
      [lettered("base", "pp", {}, { 1: { evaluatorVersion: "code:1" } }), "The baseline used other check versions. Regrade both to compare."],
      [next, "Choose two different experiments."],
    ] as const) expect(judge(next, baseline)).toMatchObject({ decision: "noDecision", exitCode: 2, summary });
    expect(decideGate(gateEvidence({ id: "elsewhere", passes: [next] }, null, measure))).toMatchObject({ decision: "noDecision", summary: "The evidence for this decision is not consistent." });
  });
  test("a baseline is held to the same standard as the candidate", () => {
    const damage: Array<[Partial<Experiment>, string, string]> = [
      [{ error: "Interrupted by daemon restart" }, "The baseline was interrupted before every check finished.", "This experiment was interrupted before every check finished."],
      [{ summary: { total: 3, pass: 3, fail: 0, inconclusive: 0, passRate: 1 } }, "The baseline's stored case count does not match its saved results.", "The stored case count does not match the saved results."],
      [{ summary: { total: 2, pass: 1, fail: 1, inconclusive: 0, passRate: 0.5 } }, "The baseline's stored case count does not match its saved results.", "The stored case count does not match the saved results."],
      [{ summary: { total: 2, pass: 2, fail: 1, inconclusive: 0, passRate: 1 } }, "The baseline's stored case count does not match its saved results.", "The stored case count does not match the saved results."],
      [{ completedAt: null }, "The baseline has not finished.", "This experiment has not finished."],
      [{ status: "cancelled" }, "The baseline has not finished.", "This experiment has not finished."],
      [{ verdict: null }, "The baseline's stored verdict does not match its saved results.", "The stored verdict does not match the saved results."],
      [{ evaluationVersion: 2 as 1 }, "This copy of Run Phantom does not know the version the baseline was saved with.", "This copy of Run Phantom does not know the version this experiment was saved with."],
      [{ gate: gate(2) }, "The gate saved with the baseline is not valid.", "The saved gate is not valid."],
    ];
    for (const [change, baselineText, candidateText] of damage) {
      expect(judge(lettered("next", "pp"), lettered("base", "pp", change))).toMatchObject({ decision: "noDecision", exitCode: 2, summary: baselineText });
      expect(judge(lettered("next", "pp", change), lettered("base", "pp"))).toMatchObject({ decision: "noDecision", exitCode: 2, summary: candidateText });
    }
    // A stored verdict that hides a failure is as wrong as one that hides a pass.
    expect(judge(lettered("next", "pf", { gate: gate(0.5) }), lettered("base", "pf", { verdict: "pass" })).decision).toBe("noDecision");
  });
  test("the policy frozen in the experiment decides, and passes must share it", () => {
    const strict = lettered("next", "pf", { gate: gate(1) }), loose = lettered("next", "pf", { gate: gate(0.5) }), baseline = lettered("base", "pf");
    expect(judge(strict, baseline).decision).toBe("blocked");
    expect(judge(loose, baseline).decision).toBe("passes");
    expect(judge(lettered("next", "pf"), baseline).decision).toBe("blocked");
    const passes = batch("b", ["p", "p"]);
    expect(judge([passes[0], { ...passes[1], gate: gate(0.5) }]).decision).toBe("noDecision");
  });
});

describe("a gate made stricter after the runs were counted", () => {
  const tagged = { 1: { tags: ["safety"] } };
  const late = (passes: Experiment[], baseline: Experiment[], saved: GatePolicy | null, flags: Partial<GatePolicy>) =>
    decideGate({ ...gateEvidence(side(...passes), side(...baseline), measure), policy: tightenGate(saved, flags) });
  test("a run on both sides is not called a regression, whenever the tag was added", () => {
    const baseline = lettered("base", "p", {}, { 1: { runId: "shared", tags: ["safety"] } });
    const run = (extra: Partial<Experiment>) => { const passes = batch("b", ["p", "p", "f", "i"], 3, extra, tagged); passes[0].results[0].runId = "shared"; return passes; };
    const added = late(run({}), [baseline], null, { mustPassTags: ["safety"] });
    expect(added).toMatchObject({ decision: "blocked", summary: "1 case could not be compared. 1 must-pass case did not pass.", counts: { regressions: 0, notCompared: 1 } });
    expect(added).toEqual(judge(run({ gate: gate(1, "safety") }), baseline));
  });
  test("a must-pass tag added by a flag needs every run, as if it had been frozen", () => {
    const letters = ["pp", "pp", "pp", "pp", "fp"], baseline = [lettered("base", "pp")];
    const added = late(batch("b", letters, 4, {}, tagged), baseline, null, { mustPassTags: ["safety"] });
    expect(added).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 regression. 1 must-pass case did not pass." });
    expect(added).toEqual(judge(batch("b", letters, 4, { gate: gate(1, "safety") }, tagged), baseline[0]));
    expect(late(batch("b", letters, 4, {}, tagged), baseline, null, {}).decision).toBe("passes");
    expect(late(batch("b", ["pp", "pp", "pp", "pp", "pp"], 4, {}, tagged), baseline, null, { mustPassTags: ["safety"] }).decision).toBe("passes");
  });
  test("it survives the trip to the command as JSON", () => {
    const passes = batch("b", ["p", "p", "p", "p", "f"], 4, {}, tagged), built = gateEvidence(side(...passes), null, measure);
    const received = JSON.parse(JSON.stringify({ ...built, policy: tightenGate(built.policy, { mustPassTags: ["safety"] }) })) as GateEvidence;
    expect(decideGate(received)).toMatchObject({ decision: "blocked", exitCode: 1 });
  });
  test("a late flag and a frozen gate agree for every outcome of three runs", () => {
    // The order of runs cannot matter, so each mix of outcomes appears once.
    const threes = ["ppp", "ppf", "ppi", "pff", "pfi", "pii", "fff", "ffi", "fii", "iii"];
    const baselines = (minPassing: number) => [...["p", "f", "i"].map(letter => [lettered("base", letter)]), ...threes.map(letters => batch("a", [...letters], minPassing, {}, tagged))];
    let loosePasses = 0;
    for (const minPassing of [1, 2, 3]) for (const letters of threes) for (const baseline of baselines(minPassing)) for (const rate of [0, 1]) {
      const run = (extra: Partial<Experiment>) => batch("b", [...letters], minPassing, extra, tagged);
      const flagged = late(run({ gate: gate(rate) }), baseline, gate(rate), { mustPassTags: ["safety"] });
      const frozen = run({ gate: gate(rate, "safety") });
      expect(flagged).toEqual(decideGate(gateEvidence(side(...frozen), side(...baseline), measure)));
      if (late(run({ gate: gate(rate) }), baseline, gate(rate), {}).decision === "passes" && flagged.decision !== "passes") loosePasses++;
      // The baseline may have had the tag in its own gate already.
      if (baseline.length === 1) continue;
      const strict = baseline.map(pass => ({ ...pass, gate: gate(rate, "safety") }));
      expect(late(run({ gate: gate(rate) }), strict, gate(rate), { mustPassTags: ["safety"] }).decision)
        .toBe(decideGate(gateEvidence(side(...frozen), side(...strict), measure)).decision);
    }
    expect(loosePasses).toBeGreaterThan(20);
  });
});

describe("a check that breaks in a case that already failed", () => {
  const run = (before: string, after: string, rate: number, passes = 1) => {
    const nine = (prefix: string) => Array.from({ length: 9 }, (_, index) => checked(`c${index + 1}`, "pp", `${prefix}-${index}`));
    const candidate = Array.from({ length: passes }, (_, pass) => experiment(`next-${pass}`, [...nine(`n${pass}`), checked("c10", after, `n${pass}-10`)],
      { gate: gate(rate), ...(passes > 1 ? { batch: { id: "n", pass: pass + 1, passes, minPassing: passes } } : {}) }));
    return judge(candidate, experiment("base", [...nine("b"), checked("c10", before, "b-10")]));
  };
  test("blocks at any rate, for one run and for a batch", () => {
    for (const passes of [1, 3]) for (const rate of [0, 0.9]) for (const after of ["pf", "ff"]) {
      expect(run("fp", after, rate, passes)).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 case that already failed now fails something that used to pass.",
        reasons: ["1 case(s) that failed in the baseline also fail something that passed there."], counts: { regressions: 0, newFailures: 1, stillFailing: 0, stillPassing: 9 } });
    }
    expect(run("fp", "pf", 1)).toMatchObject({ decision: "blocked", summary: "1 case that already failed now fails something that used to pass." });
  });
  test("blocks when the other check became unknown, or was unknown before", () => {
    for (const [before, after] of [["fp", "fi"], ["fi", "ff"], ["fi", "pf"]]) expect(run(before, after, 0.9)).toMatchObject({ decision: "blocked", summary: "1 case could not be compared.", counts: { notCompared: 1 } });
  });
  test("a case that could not be compared but broke a passed check is named in the summary and the reasons", () => {
    for (const passes of [1, 3]) expect(run("pi", "fp", 0.9, passes)).toMatchObject({ decision: "blocked", summary: "1 case that could not be compared fails something that passed in the baseline. 1 case could not be compared.",
      reasons: ["1 case(s) that could not be compared fail something that passed in the baseline.", "Baseline comparison contains inconclusive cases."], counts: { regressions: 0, newFailures: 0, notCompared: 1 }, requirements: expect.arrayContaining([expect.objectContaining({ id: "noRegressions", state: "notMet" })]) });
  });
  test("the same failure, or fewer of them, is still allowed", () => {
    for (const [before, after] of [["fp", "fp"], ["ff", "ff"], ["ff", "fp"], ["ff", "pf"], ["fi", "fp"]]) expect(run(before, after, 0.9)).toMatchObject({ decision: "passes", counts: { stillFailing: 1 } });
  });
});

describe("doubtful failures", () => {
  test.each(["base", "next"])("a failure without complete, matching evidence excuses nothing and is not excused: %s", side => {
    const run = (change: (result: Experiment["results"][number]) => void, before = "pf") => {
      const baseline = lettered("base", before), candidate = lettered("next", "pf", { gate: gate(0.5) });
      change((side === "base" ? baseline : candidate).results[1]);
      return judge(candidate, baseline);
    };
    expect(run(() => undefined)).toMatchObject({ decision: "passes", summary: "1 of 2 cases passed and no result got worse. 1 case also failed in the baseline." });
    const doubts: Array<(result: Experiment["results"][number]) => void> = [
      result => { result.inputMatch = "mismatch"; }, result => { result.snapshot.complete = false; }, result => { result.checks[0].status = "pass"; }];
    for (const change of doubts) {
      expect(run(change)).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 case could not be compared." });
      if (side !== "next") continue;
      const regression = run(change, "pp");
      expect(regression).toMatchObject({ decision: "blocked", summary: "1 regression." });
      expect(regression.requirements.find(item => item.id === "noRegressions")).toMatchObject({ state: "notMet", caseIds: ["c2"] });
    }
  });
  test("checks missing on both sides excuse nothing", () => {
    const candidate = lettered("next", "pf", { gate: gate(0.5) }), baseline = lettered("base", "pf");
    candidate.results[1].checks = []; baseline.results[1].checks = [];
    expect(judge(candidate, baseline)).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 case could not be compared." });
  });
  test("a baseline judged by a stricter run rule hides no regression", () => {
    const options = { 1: { tags: ["safety"] } }, letters = ["pp", "pp", "pp", "fp", "fp"];
    const run = (baseline: Experiment[], candidate: Experiment[]) => decideGate(gateEvidence(side(...candidate), side(...baseline), measure));
    const old = (policy: GatePolicy, minPassing = 4) => batch("a", ["pp", "pp", "pp", "pp", "fp"], minPassing, { gate: policy }, options);
    const next = (policy: GatePolicy) => batch("b", letters, 4, { gate: policy }, options);
    expect(run(old(gate(0.5, "safety")), next(gate(0.5)))).toMatchObject({ decision: "blocked", exitCode: 1, summary: "1 regression." });
    expect(run(old(gate(0.5), 5), next(gate(0.5)))).toMatchObject({ decision: "blocked", exitCode: 1 });
    expect(run(old(gate(0.5, "safety")), next(gate(0.5, "safety")))).toMatchObject({ decision: "blocked", summary: "1 must-pass case did not pass." });
    expect(run(old(gate(0.5)), next(gate(0.5)))).toMatchObject({ decision: "blocked", summary: "1 regression." });
  });
});

describe("evidence from another build", () => {
  test("an unknown version gets no decision", () => {
    const candidate = lettered("next", "p"), snapshot = structuredClone(candidate);
    (snapshot.results[0].snapshot as { version: number }).version = 9;
    for (const experiment of [{ ...candidate, evaluationVersion: 2, snapshotVersion: 9 }, { ...candidate, evaluationVersion: 2 }, { ...candidate, snapshotVersion: 9 }, snapshot] as unknown as Experiment[]) {
      expect(judge(experiment)).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "This copy of Run Phantom does not know the version this experiment was saved with." });
    }
    expect(judge(candidate).decision).toBe("passes");
  });
});

describe("increase limits", () => {
  const measured = (value: number | null) => evidence([{ deltas: { totalTokens: value, durationMs: null, costUsd: null } }]);
  test("a limit is inclusive", () => {
    expect(decideGate(measured(99), { totalTokens: 100 }).decision).toBe("passes");
    expect(decideGate(measured(100), { totalTokens: 100 }).decision).toBe("passes");
    expect(decideGate(measured(101), { totalTokens: 100 })).toMatchObject({ decision: "blocked", exitCode: 1, reasons: ["Tokens exceeded the per-case increase limit of 100."], summary: "Tokens rose past the limit of 100 in 1 case." });
    expect(decideGate(measured(-5), { totalTokens: 0 }).decision).toBe("passes");
  });
  test("a missing measurement blocks only when its limit is set", () => {
    expect(decideGate(measured(null)).decision).toBe("passes");
    expect(decideGate(measured(null), { totalTokens: 100 })).toMatchObject({ decision: "blocked", reasons: ["Tokens lacks complete paired measurements."], summary: "Tokens were not measured for 1 case." });
    // JSON has neither number, so the command sees null and must say the same.
    for (const value of [NaN, Infinity, -Infinity]) expect(decideGate(measured(value), { totalTokens: 100 })).toEqual(decideGate(measured(null), { totalTokens: 100 }));
  });
  test("a new case has nothing to be measured against, and all-new cases leave the limit unproven", () => {
    const old = { deltas: { totalTokens: 1, durationMs: 1, costUsd: 0 } };
    expect(decideGate(evidence([old, { against: "newCase" }]), { totalTokens: 1, durationMs: 1, costUsd: 0 }).decision).toBe("passes");
    expect(decideGate(evidence([{ against: "newCase" }]), { totalTokens: 1 })).toMatchObject({ decision: "blocked", summary: "Tokens were not measured for any case." });
  });
  test("a limit without a baseline, with a bad value or with an unknown name gives no decision", () => {
    expect(decideGate(evidence([{}], DEFAULT_GATE, false), { totalTokens: 1 })).toMatchObject({ decision: "noDecision", summary: "Limits need a baseline to compare with." });
    for (const limits of [{ totalTokens: -1 }, { totalTokens: 1.5 }, { durationMs: NaN }, { costUsd: Infinity }, { tokens: 5 } as GateLimits]) {
      expect(decideGate(measured(1), limits)).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "A limit is not valid." });
    }
    expect(decideGate(measured(1), { totalTokens: undefined }).decision).toBe("passes");
    expect(decideGate(evidence([{ deltas: { totalTokens: 0, durationMs: 0.5, costUsd: 0.001 } }]), { durationMs: 0.5, costUsd: 0.001 }).decision).toBe("passes");
  });
});

describe("policy", () => {
  test("the pass rate counts every case and is compared exactly", () => {
    const run = (passed: number, total: number, rate: number) => decideGate(evidence(Array.from({ length: total }, (_, index) => index < passed ? {} : { status: "fail" as const, against: "fail" as const }), gate(rate))).decision;
    expect([run(8, 10, 0.9), run(9, 10, 0.9), run(10, 10, 0.9)]).toEqual(["blocked", "passes", "passes"]);
    expect([run(6, 50, 0.14), run(7, 50, 0.14), run(8, 50, 0.14)]).toEqual(["blocked", "passes", "passes"]);
    expect([run(29, 50, 0.58), run(28, 50, 0.58)]).toEqual(["passes", "blocked"]);
    // Every rate a person can type for up to 50 cases.
    for (let total = 1; total <= 50; total++) for (let passed = 0; passed <= total; passed++) {
      if (passed * 1000 % total) continue;
      expect(run(passed, total, Number((passed / total).toFixed(3)))).toBe("passes");
      if (passed) expect(run(passed - 1, total, Number((passed / total).toFixed(3)))).toBe("blocked");
    }
  });
  test("a rate below its requirement says both numbers", () => {
    expect(judge(lettered("next", "ppff", { gate: gate(0.905) }), lettered("base", "ppff"))).toMatchObject({ summary: "2 cases still fail. 2 of 4 cases passed, below the required 90.5%." });
  });
  test("policies outside their bounds are refused and never decide", () => {
    expect(MAX_MUST_PASS_TAGS).toBe(20);
    for (const ok of [gate(0), gate(0.5), gate(1), gate(1, "a".repeat(64)), gate(1, ...Array.from({ length: MAX_MUST_PASS_TAGS }, (_, index) => `t${index}`))]) expect(gatePolicyProblem(ok)).toBeNull();
    const bad = [gate(-0.01), gate(1.01), gate(NaN), gate(Infinity), gate(1, ""), gate(1, "  "), gate(1, "a".repeat(65)), gate(1, "a", "a"), gate(1, "a", " a"),
      gate(1, ...Array.from({ length: MAX_MUST_PASS_TAGS + 1 }, (_, index) => `t${index}`))];
    for (const policy of bad) {
      expect(gatePolicyProblem(policy)).toBeString();
      expect(decideGate(evidence([{}], policy))).toMatchObject({ decision: "noDecision", summary: "The saved gate is not valid." });
    }
  });
  test("a pass rate that is not a finite number is refused, not read as zero", () => {
    for (const minPassRate of [null, "", false, [], "0.0", true, "1", undefined, {}, NaN, Infinity]) {
      const policy = { minPassRate, mustPassTags: [] } as unknown as GatePolicy;
      expect({ minPassRate, problem: gatePolicyProblem(policy) }).toEqual({ minPassRate, problem: "The pass rate must be between 0 and 1." });
      const evidenceOf = gateEvidence(side(lettered("next", "ff", { gate: policy })), null, measure);
      expect(decideGate(evidenceOf)).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "The saved gate is not valid." });
      // NaN becomes null in JSON, and the command must give the same answer as the app.
      const built = { ...gateEvidence(side(lettered("next", "pf")), side(lettered("base", "pf")), measure), policy };
      const [inApp, inCommand] = [built, JSON.parse(JSON.stringify(built)) as GateEvidence].map(item => decideGate(item));
      expect(inApp).toMatchObject({ decision: "noDecision", exitCode: 2 });
      expect(inCommand).toEqual(inApp);
    }
  });
  test("must-pass tags that are not a list of texts, or a requirement nobody knows, are refused", () => {
    const wrong: unknown[] = [null, undefined, 5, "safety", [], { minPassRate: 1 }, { mustPassTags: [] }, ...[null, "safety", { 0: "a", length: 1 }, ["a", 1], [null], 5].map(mustPassTags => ({ minPassRate: 1, mustPassTags })),
      { minPassRate: 0.5, mustPassTags: [], musPassTags: ["safety"] }];
    for (const policy of wrong) {
      expect({ policy, problem: typeof gatePolicyProblem(policy) }).toEqual({ policy, problem: "string" });
      expect(decideGate({ ...evidence([{}]), policy: policy as GatePolicy })).toMatchObject({ decision: "noDecision", summary: "The saved gate is not valid." });
    }
  });
  test("two must-pass tags that look the same count as one tag twice", () => {
    expect(gatePolicyProblem(gate(1, "must pass", "must\u00a0pass"))).toBe("Each must-pass tag may appear once.");
    expect(gatePolicyProblem(gate(1, "\u200b"))).toBeString();
    const run = (tag: string) => judge(lettered("next", "pf", { gate: gate(0.5, "must pass") }, { 1: { tags: ["must pass"] }, 2: { tags: [tag] } }), lettered("base", "pf"));
    for (const tag of ["must  pass", "must\u00a0pass", "must\u200b pass", "mu\u00adst pass"]) expect(run(tag)).toMatchObject({ decision: "blocked", summary: "1 must-pass case did not pass." });
    expect(run("other").decision).toBe("passes");
  });
  test("a gate or a flag that cannot be read is refused, never skipped", () => {
    const unreadable = (value: unknown) => value as GatePolicy;
    expect(() => tightenGate(unreadable({ minPassRate: null, mustPassTags: [] }), { minPassRate: 0.2 })).toThrow("pass rate");
    expect(() => tightenGate(unreadable({ minPassRate: 1, mustPassTags: null }), {})).toThrow(EvaluationError);
    for (const flags of [{ minPassRate: null }, { minPassRate: "0.5" }, { mustPassTags: "safety" }, { mustPassTags: null }, { mustPassTags: [1] }, { mustPassTags: [""] }, { minPassRte: 1 }, null, "x"]) {
      expect(() => tightenGate(gate(0.1, "safety"), unreadable(flags))).toThrow(EvaluationError);
      expect(() => tightenGate(null, unreadable(flags))).toThrow(EvaluationError);
    }
    expect(tightenGate(gate(0.9, "must pass"), { minPassRate: undefined, mustPassTags: ["must\u00a0pass", "refund", "refund"] })).toEqual(gate(0.9, "must pass", "refund"));
  });
  test("flags may only make a saved gate stricter", () => {
    const saved = gate(0.9, "safety");
    expect(tightenGate(saved, {})).toEqual(saved);
    expect(tightenGate(saved, { minPassRate: 0.9 })).toEqual(saved);
    expect(tightenGate(saved, { minPassRate: 0.95, mustPassTags: ["refund", "safety"] })).toEqual(gate(0.95, "safety", "refund"));
    expect(() => tightenGate(saved, { minPassRate: 0.89 })).toThrow("looser");
    expect(() => tightenGate(saved, { minPassRate: NaN })).toThrow();
    expect(() => tightenGate(saved, { minPassRate: 1.1 })).toThrow();
    expect(tightenGate(null, {})).toEqual(DEFAULT_GATE);
    expect(tightenGate(null, { minPassRate: 0.5 })).toEqual(gate(0.5));
    expect(saved).toEqual(gate(0.9, "safety"));
  });
});

describe("evidence that crossed a boundary", () => {
  test("malformed or oversized evidence gives no decision", () => {
    const many = (total: number) => evidence(Array.from({ length: total }, (_, index) => ({ caseId: `x${index}` })));
    expect([49, 50, 51].map(total => decideGate(many(total)).decision)).toEqual(["passes", "passes", "noDecision"]);
    const wrong: GateEvidence[] = [
      evidence([{ caseId: "a" }, { caseId: "a" }]), evidence([{ state: "ok" as GateCase["state"] }]), evidence([{ baseline: "ok" as "newCase" }]),
      evidence([{ baseline: null }]), evidence([{ baseline: [["pass"]] }], DEFAULT_GATE, false), evidence([{ baseline: null }, {}]), evidence([{ baseline: [] }]),
      // More runs than the rule knows, no run for a case that ran, runs for one that did not, a run without checks, and checks that cannot be matched by position.
      evidence([{ runs: [["pass"], ["pass"]] }]), evidence([{ runs: [] }]), evidence([{ state: "noRun" }]), evidence([{ state: "notSelected" }]), evidence([{ runs: [[]] }]), evidence([{ runs: ["pass" as "fail"] }]),
      evidence([{ runs: [["pass", "pass"]] }]), evidence([{ runs: [Array<Status>(9).fill("pass")], baseline: [Array<Status>(9).fill("pass")] }]), evidence([{ status: "noRun", sameRun: true, baseline: "newCase" }]),
      { ...evidence([{}]), passes: 0 }, { ...evidence([{}]), minPassing: 0 }, { ...evidence([{}]), minPassing: 2 }, { ...evidence([{}]), passes: 11 }, { ...evidence([{}]), baselineId: "" },
      { ...evidence([{}]), baselinePasses: null }, { ...evidence([{}]), baselinePasses: 0 }, { ...evidence([{}], DEFAULT_GATE, false), baselinePasses: 1 },
    ];
    expect(decideGate({ ...evidence([{ runs: Array.from({ length: 10 }, (): Status[] => ["pass"]) }]), passes: 10 }).decision).toBe("passes");
    for (const item of wrong) expect(decideGate(item)).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "The evidence for this decision is not consistent." });
    expect(decideGate({ ...evidence([{}]), problems: ["somethingNew" as GateEvidence["problems"][number]] }).decision).toBe("noDecision");
    expect(decideGate({ ...evidence([{}]), baselineProblems: ["interrupted"] })).toMatchObject({ decision: "noDecision", summary: "The baseline was interrupted before every check finished." });
  });
  test("a case that ran must say which tags it has", () => {
    const passes = lettered("next", "pf", { gate: gate(0.5, "safety") }, { 1: { tags: ["safety"] }, 2: { tags: ["safety"] } });
    const built = gateEvidence(side(passes), side(lettered("base", "pf")), measure);
    expect(decideGate(built)).toMatchObject({ decision: "blocked", summary: "1 must-pass case did not pass." });
    built.cases[1].tags = null;
    expect(decideGate(built)).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "The evidence for this decision is not consistent." });
  });
  test("eight tags are read and a ninth gives no decision", () => {
    const run = (total: number) => {
      const built = gateEvidence(side(lettered("next", "p", { gate: gate(1, "t0") }, { 1: { tags: ["t0"] } })), null, measure);
      built.cases[0].tags = Array.from({ length: total }, (_, index) => `t${index}`);
      return decideGate(built).decision;
    };
    expect([run(7), run(8), run(9)]).toEqual(["passes", "passes", "noDecision"]);
  });
  test("no single damaged field crashes the gate or turns a blocked release into a pass", () => {
    const candidate = lettered("next", "pf", { gate: gate(0.5, "safety"), derivedFrom: { experimentId: "a", mode: "rules", removedCases: ["Old"] } }, { 1: { tags: ["safety"] }, 2: { tags: ["safety"] } });
    const good = gateEvidence(side(candidate), side(lettered("base", "pf")), measure);
    expect(decideGate(good)).toMatchObject({ decision: "blocked", exitCode: 1 });
    const paths = (value: unknown, path: Array<string | number> = []): Array<Array<string | number>> => [...(path.length ? [path] : []),
      ...(typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, item]) => paths(item, [...path, Array.isArray(value) ? Number(key) : key])) : [])];
    // Without its tag, with another tag, without the rule about it, or once its only check passed, the case really is allowed.
    const legitimate = (name: string) => ["policy.mustPassTags=[]", "cases.1.tags=[]", 'cases.1.runs.0.0="pass"'].includes(name) || name.startsWith('cases.1.tags.0="');
    const junk: unknown[] = [undefined, null, 0, 1, -1, 1.5, "", "x", true, false, [], {}, [null], [[]], "pass", "fail", "ran"];
    let damaged = 0;
    for (const path of paths(good)) for (const value of junk) {
      const copy = structuredClone(good);
      let holder = copy as unknown as Record<string | number, unknown>;
      for (const step of path.slice(0, -1)) holder = holder[step] as Record<string | number, unknown>;
      const last = path[path.length - 1];
      if (value === undefined) Reflect.deleteProperty(holder, last); else holder[last] = value;
      const name = `${path.join(".")}=${JSON.stringify(value)}`, { decision, exitCode } = decideGate(copy);
      if (decision === "passes" && !legitimate(name)) throw new Error(`${name} passed`);
      expect({ name, exitCode }).toEqual({ name, exitCode: decision === "passes" ? 0 : decision === "blocked" ? 1 : 2 });
      expect(decideGate(JSON.parse(JSON.stringify(copy)) as GateEvidence).decision).toBe(decision);
      damaged++;
    }
    expect(damaged).toBeGreaterThan(500);
    for (const value of [undefined, null, 5, "x", [], {}]) expect(decideGate(value as GateEvidence)).toMatchObject({ decision: "noDecision", exitCode: 2 });
    for (const limits of [null, 5, "x"]) expect(decideGate(good, limits as unknown as GateLimits)).toMatchObject({ decision: "noDecision", summary: "A limit is not valid." });
  });
  test("a release that would pass gets no decision once any fact in it is unreadable", () => {
    const good = evidence([{ against: "fail" }, { against: "newCase" }]), junk = [undefined, null, 5, "", "x", true, {}, [], [5]];
    expect(decideGate(good).decision).toBe("passes");
    const allowed: Record<string, unknown[]> = { caseId: ["x"], caseName: ["", "x"], tags: [[]], sameRun: [true], deltas: [null] };
    for (const key of ["caseId", "caseName", "tags", "state", "runs", "baseline", "sameRun", "deltas"]) for (const value of junk) {
      if (allowed[key]?.some(item => JSON.stringify(item) === JSON.stringify(value))) continue;
      expect({ key, value, decision: decideGate({ ...good, cases: [{ ...good.cases[0], [key]: value }, good.cases[1]] }).decision }).toEqual({ key, value, decision: "noDecision" });
    }
    const allowedTop: Record<string, unknown[]> = { baselineId: ["x"], passes: [5], baselinePasses: [5], comparisonProblem: [null], problems: [[]], baselineProblems: [[]], removedCases: [[]] };
    for (const key of ["baselineId", "policy", "passes", "minPassing", "baselinePasses", "problems", "baselineProblems", "comparisonProblem", "removedCases"]) for (const value of junk) {
      if (allowedTop[key]?.some(item => JSON.stringify(item) === JSON.stringify(value))) continue;
      expect({ key, value, decision: decideGate({ ...good, [key]: value }).decision }).toEqual({ key, value, decision: "noDecision" });
    }
    expect(decideGate(evidence([{ deltas: { totalTokens: 1, durationMs: null, costUsd: "1" as unknown as number } }])).decision).toBe("noDecision");
    // Facts about a baseline that is not named.
    const alone = evidence([{}], DEFAULT_GATE, false);
    expect(decideGate(alone).decision).toBe("passes");
    for (const stray of [{ baselinePasses: 1 }, { baselineProblems: ["interrupted" as const] }, { comparisonProblem: "caseList" as const }]) expect(decideGate({ ...alone, ...stray })).toMatchObject({ decision: "noDecision", summary: "The evidence for this decision is not consistent." });
    for (const [checks, decision] of [[8, "passes"], [9, "noDecision"]] as const) expect(decideGate(evidence([{ runs: [Array<Status>(checks).fill("pass")], baseline: [Array<Status>(checks).fill("pass")] }])).decision).toBe(decision);
  });
  test("a decision that could not be started keeps the reason it was given", () => {
    expect(noDecision("No baseline is approved.")).toMatchObject({ decision: "noDecision", exitCode: 2, summary: "No baseline is approved.", reasons: ["No baseline is approved."] });
  });
});

describe("reports", () => {
  test("the reasons of existing experiments keep their words and order", () => {
    expect(judge(lettered("next", "fip"), lettered("base", "ppp")).reasons).toEqual([
      "1 case(s) failed.", "1 case(s) have inconclusive evidence.", "1 regression(s) against the baseline.", "Baseline comparison contains inconclusive cases."]);
    expect(judge(lettered("next", "i", { status: "cancelled", error: "Cancelled before all checks completed" })).reasons).toEqual([
      "Experiment has not completed.", "1 case(s) have inconclusive evidence.", "Experiment records an execution error; inspect it in the local workspace."]);
    const { problems, ...rest } = gateEvidence(side(lettered("next", "p", { status: "cancelled", error: "x", verdict: "inconclusive" })), null, measure);
    const ordered = ["Experiment has not completed.", "Experiment records an execution error; inspect it in the local workspace.", "Experiment does not have a passing machine verdict."];
    expect(decideGate({ ...rest, problems }).reasons).toEqual(ordered);
    expect(decideGate({ ...rest, problems: [...problems].reverse() }).reasons).toEqual(ordered);
    expect(judge(lettered("next", "p", { verdict: "inconclusive" })).reasons).toEqual(["Experiment does not have a passing machine verdict."]);
  });
  test("no case name or run ID reaches a reason or the summary", () => {
    const marker = "MARKER-7f3a", names = { 1: { name: marker, runId: marker, tags: [marker] }, 2: { name: marker, runId: marker, tags: [marker] } };
    for (const letters of ["ff", "ii", "pf", "pp"]) for (const against of ["pp", "ii", "ff"]) {
      const { reasons, summary, requirements } = judge(lettered("next", letters, {}, names), lettered("base", against, { derivedFrom: { experimentId: marker, mode: "rules", removedCases: [marker] } }), { totalTokens: 0 });
      expect(JSON.stringify([reasons, summary, requirements])).not.toContain(marker);
    }
  });
  test("reasons stay inside the report's limits of 16 lines and 512 characters", () => {
    const policy = gate(0.9, ...Array.from({ length: MAX_MUST_PASS_TAGS }, (_, index) => `${"\u0001".repeat(60)}\n${index}`));
    const worst = evidence([{ status: "fail" }, { status: "noRun", against: "newCase" }, { status: "notSelected" }, { against: "notComparable" }, { status: "fail", against: "newCase" }], policy);
    const result = decideGate({ ...worst, problems: ["unfinished", "interrupted", "promptRun", "passMissing", "inconsistent", "countMismatch", "verdictMismatch"] }, { totalTokens: 0, durationMs: 0, costUsd: 0 });
    expect(result.decision).toBe("noDecision");
    expect(result.reasons.length).toBeLessThanOrEqual(16);
    for (const reason of result.reasons) { expect(reason.length).toBeLessThanOrEqual(512); expect(reason).not.toContain("\n"); }
  });
  test("each requirement names its cases and is met, not met or unknown", () => {
    const result = judge(lettered("next", "fip", {}, { 3: { tags: ["safety"] } }), lettered("base", "ppi"), { totalTokens: 0 });
    expect(result.requirements).toEqual([
      { id: "casesPass", label: "Every case passes", state: "notMet", caseIds: ["c1"] },
      { id: "casesChecked", label: "Every case could be checked", state: "unknown", caseIds: ["c2"] },
      { id: "noRegressions", label: "No regressions", state: "notMet", caseIds: ["c1"] },
      { id: "casesCompared", label: "Every case could be compared", state: "unknown", caseIds: ["c2", "c3"] },
      { id: "totalTokens", label: "Tokens rise by at most 0 per case", state: "met", caseIds: [] },
    ]);
    expect(judge(lettered("next", "p", { gate: gate(0.5, "safety") }, { 1: { tags: ["safety"] } })).requirements.map(({ id, label, state }) => [id, label, state])).toEqual([
      ["casesPass", "Every case passes", "met"], ["casesChecked", "Every case could be checked", "met"], ["mustPass", "Must-pass cases pass", "met"]]);
    expect(judge(lettered("next", "p", { gate: gate(0.5) }), lettered("base", "p")).requirements[0].label).toBe("At least 50% of cases pass");
  });
});

describe("the app, the report and the command agree", () => {
  const tagged = { 1: { tags: ["safety"] } };
  const fromApproved = (letters: string, newCases: string[] = [], removedCases: string[] = []) => lettered("base", letters, {
    derivedFrom: { experimentId: "approved", mode: "rules", removedCases }, ...(newCases.length ? { partial: { missing: newCases.map(id => missing(id, "newCase")) } } : {}) });
  const table: Array<[string, Experiment[], Experiment | undefined, GateLimits, 0 | 1 | 2]> = [
    ["all pass", [lettered("n", "ppp")], undefined, {}, 0],
    ["one fails", [lettered("n", "ppf")], undefined, {}, 1],
    ["one unknown", [lettered("n", "ppi")], undefined, {}, 1],
    ["empty", [lettered("n", "")], undefined, {}, 2],
    ["cancelled", [lettered("n", "ppp", { status: "cancelled" })], undefined, {}, 2],
    ["prompt run", [lettered("n", "ppp", { origin: "promptRun" })], undefined, {}, 2],
    ["some cases run", [{ ...lettered("n", "pp"), partial: { missing: [missing("c3", "notSelected")] } }], undefined, {}, 2],
    ["a case without a run", [{ ...lettered("n", "pp"), partial: { missing: [missing("c3", "noRun")] } }], undefined, {}, 1],
    ["fixed", [lettered("n", "ppp")], lettered("base", "pfp"), {}, 0],
    ["regressed", [lettered("n", "pfp")], lettered("base", "ppp"), {}, 1],
    ["known failure at rate 1", [lettered("n", "ppf")], lettered("base", "ppf"), {}, 1],
    ["known failure at rate 0.6", [lettered("n", "ppf", { gate: gate(0.6) })], lettered("base", "ppf"), {}, 0],
    ["baseline unknown", [lettered("n", "ppp")], lettered("base", "ppi"), {}, 1],
    ["new case passes", [lettered("n", "ppp")], fromApproved("pp", ["c3"], ["Gone"]), {}, 0],
    ["new case fails", [lettered("n", "ppf", { gate: gate(0.5) })], fromApproved("pp", ["c3"]), {}, 1],
    ["must-pass typo", [lettered("n", "ppp", { gate: gate(1, "saftey") }, tagged)], lettered("base", "ppp"), {}, 1],
    ["four of five", batch("n", ["ppp", "ppp", "ppp", "ppp", "fpp"], 4), lettered("base", "ppp"), {}, 0],
    ["four of five, must pass", batch("n", ["ppp", "ppp", "ppp", "ppp", "fpp"], 4, { gate: gate(1, "safety") }, tagged), lettered("base", "ppp"), {}, 1],
    ["a pass is missing", batch("n", ["ppp", "ppp"]).slice(0, 1), undefined, {}, 2],
    ["too many tokens", [lettered("n", "ppp", {}, { 2: { tokens: 111 } })], lettered("base", "ppp"), { totalTokens: 10 }, 1],
  ];
  test.each(table)("%s", (_name, passes, baseline, limits, exitCode) => {
    const built = gateEvidence(side(...passes), baseline ? side(baseline) : null, measure);
    const inApp = decideGate(built, limits);
    // The command receives the same evidence as JSON text.
    const inCommand = decideGate(JSON.parse(JSON.stringify(built)) as GateEvidence, limits);
    expect(inCommand).toEqual(inApp);
    expect(inApp.exitCode).toBe(exitCode);
  });
  test("the table has 20 rows", () => { expect(table).toHaveLength(20); });
});

test("every small combination passes only when nothing is wrong", () => {
  const statuses = ["pass", "fail", "inconclusive", "noRun", "notSelected"] as const, againsts = ["pass", "fail", "inconclusive", "newCase", "notComparable"] as const;
  const options = statuses.flatMap(status => againsts.flatMap(against => [[], ["must"]].map(tags => ({ status, against, tags }))));
  let checked = 0, passed = 0;
  for (const rate of [0, 0.5, 1]) for (const mustPassTags of [[], ["must"]]) for (const compared of [true, false]) for (const a of options) for (const b of options) {
    if (!compared && (a.against !== "pass" || b.against !== "pass")) continue;
    const cases = [a, b];
    const { decision, exitCode, reasons, summary, counts } = decideGate(evidence(cases, { minPassRate: rate, mustPassTags }, compared));
    const failing = cases.filter(item => item.status === "fail");
    const clean = cases.every(item => item.status === "pass" || item.status === "fail") &&
      (2 - failing.length) / 2 >= rate &&
      failing.every(item => compared && item.against === "fail" && !(mustPassTags.length && item.tags.length)) &&
      (!compared || cases.every(item => item.against === "pass" || item.against === "fail" || item.against === "newCase")) &&
      (!mustPassTags.length || cases.some(item => item.tags.length));
    const expected = cases.some(item => item.status === "notSelected") ? "noDecision" : clean ? "passes" : "blocked";
    if (decision !== expected) throw new Error(JSON.stringify({ cases, rate, mustPassTags, compared, decision, expected }));
    expect(exitCode).toBe(({ passes: 0, blocked: 1, noDecision: 2 } as const)[decision]);
    expect(reasons.length === 0).toBe(decision === "passes");
    expect(summary.length).toBeGreaterThan(0);
    const { notChecked, ...groups } = counts;
    if (compared) expect(Object.values(groups).reduce((sum, value) => sum + value)).toBe(2);
    expect(notChecked).toBe(cases.filter(item => item.status === "inconclusive" || item.status === "noRun").length);
    checked++;
    if (decision === "passes") passed++;
  }
  expect(checked).toBe(15_600);
  expect(passed).toBeGreaterThan(0);
});
