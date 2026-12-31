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
export interface ReviewCheck {
  rules: Rule[]; sentence: string; usesJudge: boolean;
  /** What the check does not cover or also refuses, or null when it says exactly what the finding says. */
  limit: string | null;
}

export interface ReviewedArea {
  area: ReviewArea;
  /** `noted`: nothing that is a fault, and something happened that the notes tell. */
  state: "problem" | "noted" | "clear" | "notChecked";
  /** What was looked at, or what is missing. */
  text: string;
  /** The question to a model whose "yes" closes this gap. */
  closedBy?: string;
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
  runUpdatedAt: number;
  /** Stands for everything that was sent. Another value now means that the run changed afterwards. */
  fingerprint: string;
  reviewedAt: number;
  model: string;
  sawInstructions: boolean;
  sawTools: "results" | "path" | "none";
  findings: ReviewFinding[];
  met: string[];
  unknown: Array<{ question: string; note: string | null }>;
  /** The model is asked again when it reports a problem. Set when that second answer never came, so the findings rest on one. */
  unconfirmed?: true;
  usage: JudgeUsage | null;
}
export interface RunReview extends FactReview {
  ai: AiReview | null;
  /** The run is no longer the one that the model read. */
  aiStale: boolean;
  aiAvailable: boolean;
  /** What is missing before a model can be asked, such as a key. */
  aiBlocked: string | null;
  /** The review that is reading this run now. */
  aiJob: string | null;
}

export interface AiReviewPlan {
  /** Why no review can start at the moment, such as a missing key. */
  unavailable: string | null;
  model: string;
  /** The text that would be sent, word for word. Given when one run is planned. */
  preview: string | null;
  runs: Array<{
    runId: string; runName: string;
    /** Why this run cannot be sent, or null. */
    reason: string | null;
    seesInstructions: boolean;
    /** `path` means that the calls are sent without their results, because some results cannot be read in full. */
    seesTools: "results" | "path" | "none";
    /** An answer exists and the run has not changed since. */
    reviewed: boolean;
    /** The most this run can cost. Null when the model has no known price or the run cannot be sent. */
    ceilingUsd: number | null;
    /** Goes back with the request, so that nothing is sent that was not planned. */
    fingerprint: string | null;
  }>;
}
export interface AiReviewRequest {
  /** `again`: the person knows that a current answer exists and wants another one. */
  runs: Array<{ runId: string; fingerprint: string; again: boolean }>; operationKey: string;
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
