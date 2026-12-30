import type { FailureGroup, FailureReport, StandingCheck, StandingCheckDraft, StandingPreview, StandingRule, StandingTrend } from "./protocol";

export type { FailureGroup, FailureReport, StandingCheck, StandingCheckDraft, StandingPreview, StandingRule, StandingTrend };
export const STANDING_LIMITS = {
  MAX_CHECKS: 10, MAX_RESULTS: 5000, MAX_QUEUE: 1000, MAX_RECOVERED: 100, MAX_PREVIEW: 100, MAX_DAYS: 30, MAX_AGENT: 256,
  /** After its last step arrives, a run gets this long before it is checked. */
  QUIET_MS: 2_000,
  /** A run with no end is then "not finished". */
  UNFINISHED_AFTER_MS: 5 * 60_000,
} as const;
export const FAILURE_LIMITS = { MAX_RUNS: 2000, MAX_GROUPS: 100, MAX_EXAMPLES: 10, MAX_MARKS: 2000 } as const;
export const FAILURE_DAYS = [1, 7, 30] as const;

/** What the judges of a check used today. `costUsd` holds the most that calls without a known cost can have cost. */
export interface StandingJudging { calls: number; costUsd: number; unknownCostCalls: number; /** The limit that stopped a run today. */ reached?: "calls" | "cost" }
/** `tag` changes with every edit. Sending it back refuses a save that would undo what someone else just did. */
export interface StandingCheckView extends StandingCheck { tag: string }
/** `missed` runs arrived while the check was on and were never checked. They are in no other count. */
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
  /** Results of a check that is off, whose runs got more steps since. They are not counted, because nothing checked those steps. */
  outdated: number;
  /** Runs that arrived in this period but say that they started before it. No day can show them. */
  datedEarlier: number;
  /** When the current rules started, or null when they never changed. `earlier` counts results of older rules in this period. */
  changedAt: number | null;
  judging?: StandingJudging;
  earlier: number;
}
export type UngroupedRun = { runId: string; reason: string };
export interface FailurePattern extends FailureGroup {
  /** Set when the source is a live check. `step` is then its name, and the page writes the rule as a sentence. */
  check?: { id: string; rule: StandingRule; /** What a review found, in words. Each problem is a pattern of its own. */ problem?: string };
}
export interface FailurePatterns extends FailureReport {
  groups: FailurePattern[];
  ungroupedExamples: UngroupedRun[];
  /** Failed runs that arrived in this period but say that they started before it. They are in no other count. */
  datedEarlier: number;
}
