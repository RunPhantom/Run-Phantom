import { directionStrength } from "./change-strength";
import type { ComparisonSide } from "./compare-new-cases";
import { decimalSum } from "./decimal";
import type { CaseResult } from "./protocol";

export const MEASURED_METRICS = ["durationMs", "totalTokens", "costUsd"] as const;
export type MeasuredMetric = typeof MEASURED_METRICS[number];
export interface MeasuredChange {
  metric: MeasuredMetric;
  /** Cases with a number for every run on both sides. Everything below is about these. */
  measured: number;
  /** Compared cases that one side did not run or did not report this number for. */
  unmeasured: number;
  /** The average of the measured cases. Each case counts once, however often it ran. */
  before: number | null; after: number | null;
  higher: number; lower: number; same: number;
  /** Exact two-sided sign test on the direction of each case. */
  verdict: "notMeasured" | "noChange" | "tooFew" | "couldBeChance" | "unlikelyChance"; probability: number | null;
  largest: { caseId: string; caseName: string; increase: number } | null;
  /** Measured cases whose cost was reported on one side and needed list prices on the other. Absent when there are none, and for single runs, where the gate line says it. */
  twoWays?: number;
}
export interface MeasuredChanges {
  metrics: MeasuredChange[];
  /** Cases left out of every number: the same captured run stands on both sides, or the baseline never had the case. */
  sameRun: number; newCases: number;
  /** Cases that count in at least one number and have a run that did not pass. Such a run may have stopped early. */
  notPassed: number;
  /** The most runs of a case on either side. */
  runs: number;
}

const atListPrices = (runs: readonly CaseResult[]) => runs.some(({ snapshot }) => snapshot.metrics.costEstimated);
const average = (values: readonly number[]) => decimalSum(values) / values.length;
/** Averages of the same decimals can differ in their last digit. */
export const sameNumber = (a: number, b: number) => Math.abs(b - a) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
function runsByCase({ passes }: ComparisonSide): Map<string, CaseResult[]> {
  const runs = new Map<string, CaseResult[]>();
  for (const pass of passes) for (const result of pass.results) runs.set(result.caseId, [...runs.get(result.caseId) ?? [], result]);
  return runs;
}
/** Null unless every pass has a number. An average of the runs that happened to report one would favour that side. */
function valueOf(runs: readonly CaseResult[], passes: number, metric: MeasuredMetric): number | null {
  if (runs.length !== passes) return null;
  const values = new Map<string, number>();
  for (const { runId, inputMatch, snapshot } of runs) {
    const value = snapshot.metrics[metric];
    if (inputMatch !== "match" || !snapshot.complete || value === null || !Number.isFinite(value) || value < 0) return null;
    values.set(runId, value);
  }
  return average([...values.values()]);
}

/** `caseIds` are the compared cases, so one that a side never ran is counted and not forgotten. */
export function measuredChanges(baseline: ComparisonSide, candidate: ComparisonSide, caseIds: readonly string[], newCases: number): MeasuredChanges {
  const left = runsByCase(baseline), right = runsByCase(candidate), counted = new Set<string>();
  const cases = caseIds.map(caseId => ({ caseId, old: left.get(caseId) ?? [], next: right.get(caseId) ?? [] }));
  const pairs = cases.filter(({ old, next }) => !old.some(item => next.some(other => other.runId === item.runId)));
  const runs = Math.max(baseline.passes.length, candidate.passes.length);
  const metrics = MEASURED_METRICS.map((metric): MeasuredChange => {
    const before: number[] = [], after: number[] = [];
    let higher = 0, lower = 0, twoWays = 0, largest: MeasuredChange["largest"] = null;
    for (const { caseId, old, next } of pairs) {
      const a = valueOf(old, baseline.passes.length, metric), b = valueOf(next, candidate.passes.length, metric);
      if (a === null || b === null) continue;
      before.push(a); after.push(b);
      if (metric === "costUsd" && runs > 1 && atListPrices(old) !== atListPrices(next)) twoWays++;
      if ([...old, ...next].some(item => item.status !== "pass")) counted.add(caseId);
      if (sameNumber(a, b)) continue;
      if (b < a) { lower++; continue; }
      higher++;
      if (!largest || b - a > largest.increase) largest = { caseId, caseName: next[0].caseName, increase: b - a };
    }
    const measured = before.length, changed = higher + lower;
    return { metric, measured, unmeasured: pairs.length - measured, before: measured ? average(before) : null, after: measured ? average(after) : null, higher, lower, same: measured - changed,
      ...(!measured ? { verdict: "notMeasured" as const, probability: null } : !changed ? { verdict: "noChange" as const, probability: null } : directionStrength(higher, lower)), largest, ...(twoWays ? { twoWays } : {}) };
  });
  return { metrics, sameRun: cases.length - pairs.length, newCases, notPassed: counted.size, runs };
}
