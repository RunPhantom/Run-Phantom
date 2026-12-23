import { directionStrength } from "./change-strength";
import type { ComparisonSide } from "./compare-new-cases";
import { decimalSum } from "./decimal";
import type { CaseResult } from "./protocol";

export const MEASURED_METRICS = ["durationMs", "totalTokens", "costUsd"] as const;
export type MeasuredMetric = typeof MEASURED_METRICS[number];
export interface MeasuredChange {
  metric: MeasuredMetric;
  /** Cases that both sides ran, and how many of those have a number for every run on both sides. The rest counts only the latter. */
  cases: number; measured: number;
  /** The average of the measured cases. Each case counts once, however often it ran. */
  before: number | null; after: number | null;
  higher: number; lower: number; same: number;
  /** Exact two-sided sign test on the direction of each case. */
  verdict: "notMeasured" | "noChange" | "tooFew" | "couldBeChance" | "unlikelyChance"; probability: number | null;
  /** Measured cases with a run that did not pass. Such a run may have stopped early. */
  notPassed: number;
  largest: { caseId: string; caseName: string; increase: number } | null;
}

const average = (values: readonly number[]) => decimalSum(values) / values.length;
/** The runs of each case. A case that a pass did not run is left out, because the remaining runs are not the whole story. */
function runsByCase({ passes }: ComparisonSide): Map<string, CaseResult[]> {
  const runs = new Map<string, CaseResult[]>();
  for (const pass of passes) for (const result of pass.results) runs.set(result.caseId, [...runs.get(result.caseId) ?? [], result]);
  return runs;
}
/** Null unless every run has a number. An average of the runs that happened to report one would favour that side. */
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

/** What a comparison of verdicts cannot show: whether the candidate became slower, longer or more expensive. Never changes the gate. */
export function measuredChanges(baseline: ComparisonSide, candidate: ComparisonSide): MeasuredChange[] {
  const left = runsByCase(baseline), right = runsByCase(candidate), shared = [...left.keys()].filter(caseId => right.has(caseId));
  return MEASURED_METRICS.map(metric => {
    const before: number[] = [], after: number[] = [];
    let higher = 0, lower = 0, notPassed = 0, largest: MeasuredChange["largest"] = null;
    for (const caseId of shared) {
      const old = left.get(caseId)!, next = right.get(caseId)!;
      if (old.some(item => next.some(other => other.runId === item.runId))) continue;
      const a = valueOf(old, baseline.passes.length, metric), b = valueOf(next, candidate.passes.length, metric);
      if (a === null || b === null) continue;
      before.push(a); after.push(b);
      if ([...old, ...next].some(item => item.status !== "pass")) notPassed++;
      // Averages of the same decimals can differ in their last digit.
      if (Math.abs(b - a) <= 1e-9 * Math.max(a, b)) continue;
      if (b < a) { lower++; continue; }
      higher++;
      if (!largest || b - a > largest.increase) largest = { caseId, caseName: next[0].caseName, increase: b - a };
    }
    const measured = before.length, changed = higher + lower;
    return { metric, cases: shared.length, measured, before: measured ? average(before) : null, after: measured ? average(after) : null, higher, lower, same: measured - changed,
      ...(!measured ? { verdict: "notMeasured" as const, probability: null } : !changed ? { verdict: "noChange" as const, probability: null } : directionStrength(higher, lower)), notPassed, largest };
  });
}
