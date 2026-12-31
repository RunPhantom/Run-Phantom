import type { Rule, Status } from "./protocol";

export const TRIAL_ANALYSIS_FORMAT = "runphantom-repeated-trial-analysis/v1" as const;
export const MAX_TRIALS = 20;
/** Room for 20 experiments at their own limit of 3 MB. They are read one after the other. */
export const MAX_TRIAL_ACQUISITION_BYTES = 64 * 1024 * 1024;
export interface TrialCounts {
  total: number; pass: number; fail: number; inconclusive: number; passRate: number; resolvedCoverage: number;
  unresolvedBounds: { lower: number; upper: number };
}
export type TrialPattern = "alwaysPassed" | "sometimesPassed" | "neverPassed" | "unresolved";
export type TrialReview = "agree" | "falsePass" | "falseFail" | "excluded";
export interface TrialCase {
  caseId: string; name: string; evaluatorVersions: string[]; counts: TrialCounts; pattern: TrialPattern;
  /** Position is the frozen rule index. Failed trials are zero-based indices into the ordered manifest. */
  checks: Array<{ kind: Rule["kind"] | "other"; failedTrials: number[] }>;
  outcomes: Array<{ experimentId: string; runId: string; status: Status; review: TrialReview | null }>;
}
export interface TrialAnalysis {
  format: typeof TRIAL_ANALYSIS_FORMAT;
  dataset: { id: string; name: string; version: number; hash: string };
  evaluationVersion: number; snapshotVersion: number;
  trials: Array<{ experimentId: string; name: string; status: "completed" | "cancelled"; createdAt: number; completedAt: number | null; gatePass: boolean; executionError: boolean }>;
  cases: TrialCase[];
  patterns: Record<TrialPattern, number>;
  reviews: Record<TrialReview, number>;
  summary: TrialCounts;
  gate: { pass: boolean; reasons: string[] };
  limitations: string[];
}
