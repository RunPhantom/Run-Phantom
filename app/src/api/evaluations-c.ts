import { apiJson, jsonInit } from "./request";
import type { DatasetOverview, MarkedCaseHistory, RefusalCode, ReleaseView, SavedBaselineFile } from "../../../src/evaluations/experiments-protocol";
import type { ApproveBaselineRequest, Baseline, DatasetHistory, Experiment, GatePolicy, RegradePlan, RegradeRequest } from "../../../src/evaluations/protocol";

export type { DatasetOverview, MarkedCaseHistory, MarkedHistoryEntry, ReleaseView } from "../../../src/evaluations/experiments-protocol";
export type { Baseline, CaseResult, DatasetHistory, GatePolicy, RegradeRequest } from "../../../src/evaluations/protocol";

const root = "/api/evaluations";
const dataset = (id: string) => `${root}/datasets/${encodeURIComponent(id)}`, experiment = (id: string) => `${root}/experiments/${encodeURIComponent(id)}`;
const fresh = (signal?: AbortSignal): RequestInit => ({ signal, cache: "no-store" });
async function done(path: string): Promise<void> {
  const response = await fetch(path, { method: "DELETE" });
  if (!response.ok) { const body = await response.json().catch(() => null); throw new Error(typeof body?.error === "string" ? body.error : "That did not work. Try again."); }
}

/** A refusal that a page can answer, such as a missing yes for a failing run. */
export class RefusedError extends Error { constructor(message: string, readonly code: RefusalCode, readonly cases: string[], readonly calls: number) { super(message); } }
async function regrade(id: string, request: RegradeRequest): Promise<Experiment> {
  const response = await fetch(`${experiment(id)}/regrade`, jsonInit("POST", request)), body = await response.json().catch(() => null) as { error?: unknown; code?: RefusalCode; cases?: string[]; calls?: number } | null;
  if (response.ok && body) return body as unknown as Experiment;
  const message = typeof body?.error === "string" ? body.error : "That did not work. Try again.";
  throw body?.code ? new RefusedError(message, body.code, body.cases ?? [], body.calls ?? 0) : new Error(message);
}

export const experimentsApi = {
  overview: (signal?: AbortSignal) => apiJson<DatasetOverview[]>(`${root}/overview`, fresh(signal)),
  release: (id: string, baseline?: string, signal?: AbortSignal) => apiJson<ReleaseView>(`${experiment(id)}/release${baseline ? `?${new URLSearchParams({ baseline })}` : ""}`, fresh(signal)),
  regradePlan: (id: string, options: { version?: number; mode?: RegradeRequest["mode"] } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined).map(([name, value]) => [name, String(value)]));
    return apiJson<RegradePlan>(`${experiment(id)}/regrade-plan?${query}`, fresh(signal));
  },
  regrade,
  baselines: (datasetId: string, signal?: AbortSignal) => apiJson<Baseline[]>(`${dataset(datasetId)}/baselines`, fresh(signal)),
  approve: (datasetId: string, request: ApproveBaselineRequest) => apiJson<Baseline>(`${dataset(datasetId)}/baselines`, jsonInit("POST", request)),
  baselineFile: (datasetId: string, approvedBy = "") => apiJson<SavedBaselineFile>(`${dataset(datasetId)}/baselines/current/file${approvedBy.trim() ? `?${new URLSearchParams({ approvedBy })}` : ""}`, fresh()),
  endBaseline: (datasetId: string) => done(`${dataset(datasetId)}/baselines/current`),
  gate: (datasetId: string, signal?: AbortSignal) => apiJson<{ gate: GatePolicy | null }>(`${dataset(datasetId)}/gate`, fresh(signal)),
  saveGate: (datasetId: string, gate: GatePolicy) => apiJson<GatePolicy>(`${dataset(datasetId)}/gate`, jsonInit("PUT", gate)),
  removeGate: (datasetId: string) => done(`${dataset(datasetId)}/gate`),
  caseHistory: (datasetId: string, caseId: string, signal?: AbortSignal) => apiJson<MarkedCaseHistory>(`${dataset(datasetId)}/cases/${encodeURIComponent(caseId)}/history`, fresh(signal)),
  datasetHistory: (datasetId: string, limit: number, signal?: AbortSignal) => apiJson<DatasetHistory>(`${dataset(datasetId)}/history?limit=${limit}`, fresh(signal)),
};
