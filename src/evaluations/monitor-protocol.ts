import type { Status } from "./protocol";

export interface MonitorRequest {
  datasetId: string;
  version: number;
  runIds: string[];
  samplePercent: 10 | 25 | 50 | 100;
}
export interface MonitorRow {
  runId: string;
  caseId: string | null;
  status: Status | "unmatched" | "sampled_out";
  reason: string;
  sourceSpanId: string | null;
  checked: number;
  total: number;
}
export interface MonitorPreview extends Omit<MonitorRequest, "runIds"> { rows: MonitorRow[] }
