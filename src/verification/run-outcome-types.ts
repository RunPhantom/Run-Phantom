import type { BusinessPredicate, VerificationStatus } from "./protocol";

export interface RunOutcomeCheck {
  reportId: string;
  createdAt: number;
  origin: string;
  operationId: string;
  path: string;
  phase: BusinessPredicate["phase"];
  status: VerificationStatus;
  expected: string | null;
  observed: string | null;
  httpStatus?: number;
  reason: string;
  conflicting: boolean;
}

export interface RunOutcomes {
  runId: string;
  reportsInspected: number;
  hasOlderReports: boolean;
  unavailable: number;
  checks: RunOutcomeCheck[];
}
