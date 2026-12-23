import type { FailureGroup, FailureReport, Rule, StandingCheck, StandingCheckDraft, StandingPreview, StandingTrend } from "./protocol";

export type { FailureGroup, FailureReport, StandingCheck, StandingCheckDraft, StandingPreview, StandingTrend };
export const STANDING_LIMITS = {
  MAX_CHECKS: 10, MAX_RESULTS: 5000, MAX_QUEUE: 1000, MAX_RECOVERED: 100, MAX_PREVIEW: 100, MAX_DAYS: 30, MAX_AGENT: 256,
  /** After its last step arrives, a run gets this long before it is checked. */
  QUIET_MS: 2_000,
  /** A run with no end is then "not finished". */
  UNFINISHED_AFTER_MS: 5 * 60_000,
} as const;
export const FAILURE_LIMITS = { MAX_RUNS: 2000, MAX_GROUPS: 100, MAX_EXAMPLES: 10, MAX_MARKS: 2000 } as const;
export const FAILURE_DAYS = [1, 7, 30] as const;

/** `missed` runs ended while the check was on and have no result. They are in no other count. */
export interface StandingDay { day: string; start: number; pass: number; fail: number; inconclusive: number; missed: number }
export type StandingRun = StandingTrend["recent"][number] & { startedAt: number; notFinished: boolean };
export interface StandingTrendDetail extends StandingTrend {
  days: StandingDay[];
  recent: StandingRun[];
  /** The newest runs that failed, which `recent` can be too short to reach. */
  recentFailures: StandingRun[];
  /** The part of the inconclusive results whose run never recorded its end. */
  notFinished: number;
  /** Runs that never ended and never said which agent they belong to, so a check on one agent cannot claim them. */
  unknownAgent: number;
  /** When the current rules started, or null when they never changed. `earlier` counts results of older rules in this period. */
  changedAt: number | null;
  earlier: number;
}
export type UngroupedRun = { runId: string; reason: string };
export interface FailurePattern extends FailureGroup {
  /** Set when the source is a live check. `step` is then its name, and the page writes the rule as a sentence. */
  check?: { id: string; rule: Rule };
}
export interface FailurePatterns extends FailureReport {
  groups: FailurePattern[];
  ungroupedExamples: UngroupedRun[];
}
