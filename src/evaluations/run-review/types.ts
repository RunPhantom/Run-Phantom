import type { JudgeUsage, Rule } from "../protocol";

export const RUN_REVIEW_LIMITS = { runs: 50, findings: 30, steps: 5, text: 280, concurrency: 4, jobs: 2, keptJobs: 50, recordBytes: 64 * 1024 } as const;

export type ReviewArea = "ending" | "tools" | "repeats" | "reply" | "claims" | "instructions";
/** A problem is something a person should look at. A note is a fact that a good run can also have. */
export type FindingLevel = "problem" | "note";

export interface ReviewFinding {
  /** Stays the same while the evidence does, so a screen can keep its place. */
  id: string;
  area: ReviewArea;
  level: FindingLevel;
  title: string;
  detail: string;
  /** What the agent said, and what the run recorded. */
  said: string | null;
  found: string | null;
  /** The steps that prove it, the deciding one first. */
  steps: Array<{ spanId: string; name: string }>;
  /** A check that does not pass on this run, so it guards against the same fault. */
  check: ReviewCheck | null;
  /** Why there is no check. Set when `check` is null. */
  noCheck: string | null;
}
export interface ReviewCheck { rules: Rule[]; sentence: string; usesJudge: boolean }

export interface ReviewedArea {
  area: ReviewArea;
  state: "problem" | "clear" | "notChecked";
  /** What was looked at, or what is missing. */
  text: string;
}

export interface FactReview {
  runId: string; runName: string; updatedAt: number;
  /** What the user asked, shortened. Runs of one agent share a name, so this tells them apart. */
  request: string | null;
  /** A run that is still working cannot be reviewed yet. */
  finished: boolean;
  findings: ReviewFinding[];
  areas: ReviewedArea[];
}

export interface AiReview {
  runId: string;
  /** `last_updated_at` of the run when it was judged. A later value means that steps arrived afterwards. */
  runUpdatedAt: number;
  reviewedAt: number;
  model: string;
  sawInstructions: boolean;
  sawTools: "results" | "path" | "none";
  findings: ReviewFinding[];
  met: string[];
  unknown: Array<{ question: string; note: string | null }>;
  usage: JudgeUsage | null;
}
export interface RunReview extends FactReview {
  ai: AiReview | null;
  aiAvailable: boolean;
}

export interface AiReviewPlan {
  /** Why no review can start at the moment, such as a missing key. */
  unavailable: string | null;
  model: string;
  calls: number;
  /** The most the calls can cost. Null when the model has no known price. */
  maximumCostUsd: number | null;
  runs: Array<{
    runId: string; runName: string;
    /** Why this run cannot be sent, or null. */
    reason: string | null;
    seesInstructions: boolean;
    /** `path` means that the calls are sent without their results, because some results cannot be read in full. */
    seesTools: "results" | "path" | "none";
    /** An answer exists and the run has not changed since. */
    reviewed: boolean;
  }>;
}
export interface AiReviewRequest {
  runIds: string[]; operationKey: string;
  consent: { maxCalls: number; maxCostUsd: number };
}
export interface AiReviewJob {
  id: string;
  status: "running" | "completed" | "cancelled";
  createdAt: number;
  runs: Array<{ runId: string; status: "waiting" | "running" | "done" | "notReviewed"; reason: string | null }>;
  costUsd: number;
  unknownCostCalls: number;
}
