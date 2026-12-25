import type { GateEvidence } from "./gate";
import type { MeasuredChanges } from "./measured-change";
import type { CaseHistory, CaseHistoryEntry, Comparison, DatasetHistory, OverviewRow, Status } from "./protocol";

export type RefusalCode = "noBaseline" | "needsRegrade" | "regrading" | "needsConsent" | "candidateOutdated" | "missingRuns" | "knownFailures";

/** What differs from the next older entry. A pass rate must not be shown across one of these. */
export type HistoryChange = "input" | "checks" | "versions";
export interface MarkedHistoryEntry extends CaseHistoryEntry { changes: HistoryChange[]; batch?: { pass: number; passes: number } }
export interface MarkedCaseHistory extends CaseHistory { entries: MarkedHistoryEntry[] }

/** Everything the page needs to show one decision. The page calls `decideGate` with the same evidence as the report and the command. */
export interface ReleaseView {
  candidateId: string;
  /** The experiment that was compared: the approved one or its regrade. Null without a baseline. */
  baselineId: string | null;
  /** Why the approved baseline cannot be used yet. */
  waiting: { code: RefusalCode | null; message: string } | null;
  comparison: Comparison | null; evidence: GateEvidence;
  /** Time, tokens and cost of the compared cases. Null when there is no comparison. */
  measured: MeasuredChanges | null;
  /** The dataset asks for something else now than when this experiment was graded. */
  outdated: boolean;
  /** Why this experiment cannot be approved, or null. */
  approval: string | null;
  /** Some judge checks never got an answer and can be asked again. */
  unfinished: boolean;
}

/** `baselineId` names the approval that the text was made from. */
export interface SavedBaselineFile { baselineId: string; fileName: string; text: string }

export interface DatasetOverview extends OverviewRow {
  /** The sentence of the gate, or why there is no decision. */
  summary: string | null;
  baselineName: string | null; baselineApprovedAt: number | null;
  /** Set when the baseline has to be prepared before anything can be compared with it. */
  waitingFor: RefusalCode | null;
  /** The dataset has changed since the latest result, so that result says nothing about the current checks. */
  outdated: boolean;
  /** The verdicts of the latest result. A batch counts each case once. */
  latest: Record<Status, number> & { total: number } | null;
  /** Newest first. */
  trend: DatasetHistory["experiments"];
}
