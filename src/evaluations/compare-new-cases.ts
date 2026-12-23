import type { CaseResult, Comparison, Experiment, Status } from "./protocol";
import { EvaluationError } from "./validation-primitives";
import { countRuns, foldPasses, provenCheck, provenVerdict, provenWithout, runsVerdict, type FoldedCase, type FoldedPasses, type PassProblem, type ReadRun, type RunRecord } from "./batch-fold";

/** The experiment that was asked about, and every pass of its batch. An ordinary experiment is its own only pass. */
export interface ComparisonSide { id: string; passes: readonly Experiment[];
  /** The dataset asks for something else now. Set for the candidate only, because the baseline must match the candidate anyway. */
  outdated?: boolean }
type Row = Comparison["cases"][number];
export type MeasureCase = (baseline: CaseResult, candidate: CaseResult) => Row["deltas"];
export type ComparisonProblem = PassProblem | "sameExperiment" | "promptAgainstAgent" | "differentRevision" | "differentCheckVersions" | "partialBaseline" | "caseList";

/** One sentence for the page and the gate. */
export const COMPARISON_PROBLEMS: Readonly<Record<ComparisonProblem, string>> = {
  sameExperiment: "Choose two different experiments.",
  unknownVersion: "This copy of Run Phantom does not know the version one of these experiments was saved with.",
  invalidGate: "The gate saved with one of these experiments is not valid.",
  inconsistent: "The saved passes of this batch do not belong together.",
  passMissing: "Some passes of this batch are missing.",
  unfinished: "Both experiments must finish before they can be compared.",
  promptAgainstAgent: "A prompt run cannot be compared with an agent run.",
  differentRevision: "These experiments used different revisions. Regrade both on one revision to compare.",
  differentCheckVersions: "The baseline used other check versions. Regrade both to compare.",
  partialBaseline: "This baseline has cases without a result. Only cases added after it may be missing.",
  caseList: "These experiments do not cover the same cases.",
};
/** Added to the public message, so that a changed check does not read as a changed agent. */
export const CHECKS_CHANGED = "Comparison requires completed experiments with identical dataset revisions and evaluator versions. Run Phantom has changed how it grades a check since one of them ran, so a different result may not come from your agent. Evaluate both sets of runs again to compare them";
/** Refusals that existed before batches and new cases. Their message is part of the public API. */
const EARLIER = new Set<ComparisonProblem>(["unfinished", "differentRevision", "caseList"]);

/** A left-out case still belongs in the comparison, as unknown, so that it cannot disappear from it. */
function allCases({ cases, omitted, passes }: FoldedPasses): FoldedCase[] {
  return [...cases, ...omitted.map(item => ({ ...item, pass: 0, fail: 0, inconclusive: passes, needed: passes, status: "inconclusive" as const,
    mustPass: false, tags: null, noRun: true, runs: [], runIds: [] }))];
}
const checkVersions = (experiments: readonly Experiment[]) => new Map(experiments.flatMap(experiment =>
  experiment.results.map(result => [result.caseId, JSON.stringify(result.checks.map(check => check.evaluatorVersion))] as const)));

function problemBetween(baseline: ComparisonSide, candidate: ComparisonSide, left: FoldedPasses, right: FoldedPasses): ComparisonProblem | null {
  const a = baseline.passes[0], b = candidate.passes[0];
  if (baseline.id === candidate.id || a.batch && a.batch.id === b.batch?.id) return "sameExperiment";
  if ([baseline, candidate].some(({ id, passes }) => !passes.some(experiment => experiment.id === id))) return "inconsistent";
  const problem = left.problem ?? right.problem;
  if (problem) return problem;
  if (left.promptRun !== right.promptRun) return "promptAgainstAgent";
  if (a.datasetId !== b.datasetId || a.datasetVersion !== b.datasetVersion || a.datasetHash !== b.datasetHash) return "differentRevision";
  // Only a regrade compares two revisions, so only a regrade can tell a new case from one that never ran.
  // Prompt runs never decide a release, so one failed call only leaves its own case unknown.
  if (!left.promptRun && baseline.passes.some(({ derivedFrom, partial }) => partial?.missing.some(item => item.reason !== "newCase" || !derivedFrom))) return "partialBaseline";
  const known = new Set(allCases(left).map(item => item.caseId)), asked = allCases(right);
  if (known.size !== asked.length || !asked.every(item => known.has(item.caseId))) return "caseList";
  const before = checkVersions(baseline.passes);
  for (const [caseId, versions] of checkVersions(candidate.passes)) if ((before.get(caseId) ?? versions) !== versions) return "differentCheckVersions";
  return null;
}

/** For the page. The gate also refuses a side that is damaged in ways that can still be shown. */
export function comparisonProblem(baseline: ComparisonSide, candidate: ComparisonSide): ComparisonProblem | null {
  return problemBetween(baseline, candidate, foldPasses(baseline.passes), foldPasses(candidate.passes));
}

/** `needed` is the candidate's rule. Both sides are judged by it, whatever the baseline's own batch or gate asked for. */
export interface PairRule { passes: number; needed: number; baselinePasses: number }
export interface PairedRuns { runs: readonly RunRecord[]; baseline: readonly RunRecord[]; sameRun: boolean }
export interface PairVerdict {
  baseline: Status; candidate: Status; change: Row["change"];
  /**
   * Set for every candidate failure. `known`: the baseline provably failed the same checks and everything else still
   * passes. Only this may be allowed by a lower pass rate. `new`: something that passed before fails now.
   */
  failure: "known" | "new" | "unclear" | null;
  /** Positions of the checks behind a `new` or `unclear` failure. Empty when no single check explains it. */
  checks: number[];
}

/** The only place that compares two sides. */
export function judgePair({ runs, baseline, sameRun }: PairedRuns, { passes, needed, baselinePasses }: PairRule): PairVerdict {
  const now = (read?: ReadRun) => runsVerdict({ ...countRuns(runs, passes, read), needed });
  // "Four of five" says nothing about another number of runs. Then only runs that all agree count as a verdict.
  const then = (read: ReadRun): Status => {
    const counts = countRuns(baseline, baselinePasses, read);
    const verdict = baselinePasses === passes ? runsVerdict({ ...counts, needed }) : counts.pass === baselinePasses ? "pass" : counts.fail === baselinePasses ? "fail" : "inconclusive";
    // An old failure can excuse a new one, so it needs every run. Otherwise asking for more runs could turn doubt into proof.
    return verdict === "fail" && counts.inconclusive ? "inconclusive" : verdict;
  };
  const before = then(provenVerdict), next = now();
  const comparable = !sameRun && before !== "inconclusive" && next !== "inconclusive";
  const change = !comparable ? "inconclusive" : before === next ? "unchanged" : before === "pass" ? "regression" : "improvement";
  if (next !== "fail") return { baseline: before, candidate: next, change, failure: null, checks: [] };

  const lists = [...runs, ...baseline].filter(run => typeof run !== "string"), checks = Array.from({ length: Math.max(0, ...lists.map(run => run.length)) }, (_, index) => index);
  const failedBefore = checks.filter(index => then(provenCheck(index)) === "fail");
  const broken = checks.filter(index => then(provenCheck(index)) === "pass" && now(provenCheck(index)) === "fail");
  const others = provenWithout(failedBefore);
  // Any unknown keeps the failure out of `known`. Otherwise one more failing run could settle the doubt and unblock a release.
  const settled = runs.length === passes && runs.every(run => typeof run !== "string" && !run.includes("inconclusive"));
  if (comparable && before === "fail" && settled && now(others) === "pass") return { baseline: before, candidate: next, change, failure: "known", checks: [] };
  if (!sameRun && (before === "pass" || broken.length || then(others) === "pass" && now(others) === "fail")) {
    return { baseline: before, candidate: next, change, failure: "new", checks: broken };
  }
  const doubtful = checks.filter(index => !failedBefore.includes(index) && now(provenCheck(index)) !== "pass" || runs.some(run => typeof run !== "string" && run[index] === "inconclusive"));
  // A run without proof makes the whole case unknown. An unknown check inside a proven run is reported beside the change.
  return { baseline: before, candidate: next, change: change === "unchanged" && runs.some(run => typeof run === "string") ? "inconclusive" : change, failure: "unclear", checks: doubtful };
}

/** Case names are not unique, so a name is listed as often as the list that has it most. */
export function removedNames(experiments: readonly Experiment[]): string[] {
  const names: string[] = [], most = new Map<string, number>();
  for (const { derivedFrom } of experiments) {
    const own = new Map<string, number>();
    for (const name of derivedFrom?.removedCases ?? []) {
      const count = (own.get(name) ?? 0) + 1;
      own.set(name, count);
      if (count > (most.get(name) ?? 0)) { names.push(name); most.set(name, count); }
    }
  }
  return names;
}

export interface CasePair { next: FoldedCase; baseline: RunRecord[] | "newCase"; sameRun: boolean; deltas: Row["deltas"] }
export type Pairing = { problem: ComparisonProblem } | { problem: null; pairs: CasePair[] };
/** Case by case facts without a verdict, so that a policy that is made stricter later still judges both sides. */
export function pairCases(baseline: ComparisonSide, candidate: ComparisonSide, left: FoldedPasses, right: FoldedPasses, measure: MeasureCase): Pairing {
  const problem = problemBetween(baseline, candidate, left, right);
  if (problem) return { problem };
  // Only a prompt run may lack a case that is not new, because its call failed.
  const unanswered = new Set(baseline.passes.flatMap(pass => pass.partial?.missing ?? []).filter(item => item.reason !== "newCase").map(item => item.caseId));
  const before = new Map(left.cases.filter(item => !item.noRun).map(item => [item.caseId, item])), single = left.passes === 1 && right.passes === 1;
  const resultOf = ({ passes }: ComparisonSide, caseId: string) => passes[0].results.find(item => item.caseId === caseId);
  return { problem: null, pairs: allCases(right).map((next): CasePair => {
    const old = before.get(next.caseId), sameRun = !!old && old.runIds.some(id => next.runIds.includes(id));
    const a = resultOf(baseline, next.caseId), b = resultOf(candidate, next.caseId);
    return { next, baseline: old ? old.runs : unanswered.has(next.caseId) ? ["inconclusive"] : "newCase", sameRun,
      deltas: single && !sameRun && a && b ? measure(a, b) : { totalTokens: null, durationMs: null, costUsd: null } };
  }) };
}

/** `measure` runs only when each side has one run of the case, because several runs have no single pair to subtract. */
export function comparePasses(baseline: ComparisonSide, candidate: ComparisonSide, measure: MeasureCase): Comparison {
  const left = foldPasses(baseline.passes), right = foldPasses(candidate.passes), paired = pairCases(baseline, candidate, left, right, measure);
  if (paired.problem !== null) {
    const { problem } = paired;
    throw new EvaluationError(problem === "sameExperiment" ? "Choose two different experiments to compare"
      : problem === "differentCheckVersions" ? CHECKS_CHANGED : EARLIER.has(problem) ? "Comparison requires completed experiments with identical dataset revisions and evaluator versions" : COMPARISON_PROBLEMS[problem], 409);
  }
  const { pairs } = paired, order = new Map(left.cases.map((item, index) => [item.caseId, index]));
  const summary = { regressions: 0, improvements: 0, unchanged: 0, inconclusive: 0 };
  const cases: Row[] = [], newCases: NonNullable<Comparison["newCases"]> = [];
  for (const { next, baseline: old, sameRun, deltas } of pairs) {
    const { caseId, caseName, status, runs, needed } = next;
    if (old === "newCase") { newCases.push({ caseId, caseName, candidate: status }); continue; }
    const { baseline: before, change, failure, checks } = judgePair({ runs, baseline: old, sameRun }, { passes: right.passes, needed, baselinePasses: left.passes });
    summary[change === "regression" ? "regressions" : change === "improvement" ? "improvements" : change]++;
    cases.push({ caseId, caseName, baseline: before, candidate: status, change, deltas, ...(change !== "regression" && (failure === "new" || failure === "unclear") ? { notExcused: { failure, checks } } : {}) });
  }
  cases.sort((a, b) => order.get(a.caseId)! - order.get(b.caseId)!);
  const removedCases = removedNames([...baseline.passes, ...candidate.passes]);
  return { baselineId: baseline.id, candidateId: candidate.id, datasetHash: baseline.passes[0].datasetHash, summary, cases,
    ...(newCases.length ? { newCases } : {}), ...(removedCases.length ? { removedCases } : {}),
    ...(right.passes > 1 ? { runs: pairs.map(({ next: { caseId, pass, fail, inconclusive, needed } }) => ({ caseId, pass, fail, inconclusive, needed })) } : {}) };
}
