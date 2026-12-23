/** What the daemon, the page and the command exchange about fixing one failed run. The browser loads this file. */
import type { ChangedFile, CodeChange } from "./code-change";
import type { JudgeConsent, JudgeInput, RubricRule, Rule, RuleResult, Status } from "./protocol";

export const FIX_CHECK_LIMITS = { DEFAULT_RUNS: 5, MAX_RUNS: 10, BODY_BYTES: 64 * 1024, CALL_MS: 10 * 60_000, RECORDS: 100 } as const;

export type SameFailure = "same" | "different" | "unclear";
export interface FixCheck {
  verdict: "fixed" | "stillFailing" | "failsDifferently" | "couldNotCheck";
  headline: string;
  counts: { planned: number; pass: number; fail: number; unknown: number; sameFailure: number; differentFailure: number; unclearFailure: number };
  /** Null when the earlier failure rate is unknown. */
  before: { runs: number; failed: number } | null;
  /** One entry per repeat given, in order. */
  repeats: Array<{ runId: string | null; status: Status; failure: SameFailure | null; problem: string | null }>;
  notes: string[];
}

/** Which checks decide. `rules` are written for this run and saved nowhere else. */
export type FixCheckSource =
  | { kind: "experiment"; experimentId: string; caseId: string }
  | { kind: "case"; runId: string; datasetId: string; caseId: string }
  | { kind: "rules"; runId: string; rules: Rule[] };
export interface FixCheckRequest {
  source: FixCheckSource; runs: number; operationKey: string; allowSideEffects: true;
  /** One of these when a check uses a model judge. */
  allowModelJudges?: true; judgeConsent?: JudgeConsent;
}
export interface CodeChangeView {
  /** `mixed`: the runs of one side used different code. */
  status: CodeChange["status"] | "mixed";
  /** At most 200. `count` is the whole number. */
  files: ChangedFile[]; count: number; unclear: number; complete: boolean;
  before: { commit: string; dirty: boolean } | null; after: { commit: string; dirty: boolean } | null;
}
export interface GradedCheck extends Pick<RuleResult, "status" | "reason" | "actual" | "expected" | "spanIds" | "requirements"> { rule: Rule; judge: boolean }
/** Where checks for a run already exist. */
export type CheckSource =
  | { kind: "experiment"; experimentId: string; experimentName: string; caseId: string; caseName: string; datasetName: string; createdAt: number }
  | { kind: "case"; datasetId: string; datasetName: string; caseId: string; caseName: string };
/** Set when a judge reads more than the answer, because such a check runs only inside a call and a cost limit. */
export interface JudgeLimit {
  /** The most that grading one run can cost, with room for longer answers than the original one. Null when no price is known. */
  perRunUsd: number | null;
  /** A lower limit could not pay for grading the first new run, so it is refused. */
  minimumUsd?: number;
  targets: Array<{ provider: RubricRule["provider"]; model: string; sends: JudgeInput[] }>;
  /** True when a judge would not see the agent's own instructions. */
  withoutSystemPrompt?: true;
}
export interface FixCheckPlan {
  runId: string; runName: string; agent: string; agentReady: boolean;
  /** The checks as they read on the original run. A judge check that has no answer yet is inconclusive. */
  checks: GradedCheck[];
  /** Model calls for one repeat, and for grading the original run first when it has no answer. */
  judge: { perRun: number; original: number; limit?: JudgeLimit };
  /** Why the check cannot start, or null. */
  problem: string | null;
  /** The one check that is running now, on this run or on another. */
  busy: { id: string; runId: string; runName: string } | null;
}
export interface FixCheckRepeat {
  runId: string | null; status: Status; failure: FixCheck["repeats"][number]["failure"]; problem: string | null;
  checks: Array<Pick<RuleResult, "status" | "reason" | "actual" | "expected" | "requirements">>;
  durationMs: number | null; totalTokens: number | null; costUsd: number | null;
}
export interface FixCheckView {
  id: string; status: "running" | "completed" | "cancelled" | "interrupted"; createdAt: number; completedAt: number | null;
  runId: string; runName: string; agent: string; source: FixCheckSource; planned: number;
  /** The case that this check answers. Null for checks that were written for it. */
  caseName: string | null;
  checks: GradedCheck[];
  /** What is happening now, and for how long. The clock of the page may differ from the clock here. */
  progress: { step: "original" | "agent" | "repeat" | "late"; repeat: number; elapsedMs: number } | null;
  repeats: FixCheckRepeat[];
  result: Pick<FixCheck, "verdict" | "headline" | "counts" | "before" | "notes">;
  /** Since the original run. Null until the first repeat has started. */
  code: CodeChangeView | null;
  codeProblem: string | null;
  /** Files that changed while the repeats ran. */
  changedDuring: string[];
  /** What the model judge used. Null when none was asked, and the cost is null unless every answer had a known one. */
  judgeSpend: { calls: number; costUsd: number | null } | null;
  /** Why it ended before its last repeat, or null. */
  problem: string | null;
  savedCase: { datasetId: string; datasetName: string; caseId: string; caseName: string } | null;
}
export interface FixLoopOverview {
  runId: string; sources: CheckSource[];
  /** Newest first. */
  checks: Array<Pick<FixCheckView, "id" | "status" | "createdAt" | "result" | "planned" | "source" | "caseName">>;
  /** Set when this run is itself a repeat. */
  repeatOf: { id: string; runId: string } | null;
}
export interface SaveCaseRequest { name: string; datasetId?: string; newDataset?: string }
export interface FixBriefView { text: string }
