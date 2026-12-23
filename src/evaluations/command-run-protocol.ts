import type { CodeVersion } from "./code-change";
import type { JudgeConsent } from "./protocol";

export const RESOURCE_RUN_ID = "runphantom.event.id";
export const COMMAND_LIMITS = { MAX_SESSIONS: 4, MAX_LABEL: 100, MIN_RUN_SECONDS: 1, MAX_RUN_SECONDS: 3600, DEFAULT_RUN_SECONDS: 300, MAX_STOP_USD: 1000,
  /** The command reports at least every few seconds. A session nobody has asked about for this long was abandoned, or its result was read. */
  ABANDONED_MS: 120_000, KEEP_ALIVE_MS: 5_000 } as const;

export interface CommandSessionRequest {
  datasetId: string; version: number; datasetHash: string;
  /** For the names of the saved experiments. Only the program and its script, because other arguments can hold secrets. */
  label: string;
  runsPerCase: number; minPassing: number; traceWaitMs: number;
  /** Use the whole wait before each pass is graded, also when every trace already looks finished. */
  traceWaitFull?: true;
  /** Cases the person chose. Without it every case runs. */
  caseIds?: string[];
  judgeConsent?: JudgeConsent;
  /** The failed result that these runs are to prove a fix of. Runs from before that failure, or for another purpose, prove nothing. */
  proves?: { experimentId: string; caseId: string };
  /** The code before the first run. Left out when it could not be recorded. */
  codeVersion?: CodeVersion;
}
/** How one start of the command ended. */
export interface CommandEnd { outcome: "exited" | "timedOut"; exitCode: number | null; signal: string | null;
  /** True when the code was still that of the session after this run. A session with a code version accepts no other run. */
  sameCode?: true }
export interface CommandTrace {
  /** False when the trace cannot be graded. `reason` then says why in words for a person. */
  usable: boolean; reason: string | null;
  runId: string | null;
  /** False when the trace is about another input, or records none. Its checks can then prove nothing. */
  inputMatches: boolean;
  /** Null when the trace does not show what its model calls cost. */
  costUsd: number | null;
}
export interface CommandRun { id: string; caseId: string; pass: number; ended: boolean; trace: CommandTrace | null }
export interface CommandSession {
  id: string; status: "running" | "completed" | "cancelled"; problem: string | null;
  runs: CommandRun[]; experimentIds: string[];
  /** Names of cases whose trace changed after it was graded. */
  lateCases: string[];
}
