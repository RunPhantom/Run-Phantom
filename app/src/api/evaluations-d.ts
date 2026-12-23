import { apiJson, apiJsonOrNull, jsonInit } from "./request";
import type { AdoptKeysRequest, Baseline, BatchRequest, CandidatePreview, DatasetFileV2, DatasetRevision, ExecutionBatch, SyncRequest, SyncResult } from "../../../src/evaluations/protocol";
import type { ExecutionCapabilities } from "../../../src/evaluations/execution-protocol";

const root = "/api/evaluations", batches = `${root}/executions/batches`;
const dataset = (id: string) => `${root}/datasets/${encodeURIComponent(id)}`;

export const executionApi = {
  capabilities: (signal?: AbortSignal) => apiJson<ExecutionCapabilities>(`${root}/executions/capabilities`, { signal, cache: "no-store" }),
  startBatch: (request: BatchRequest) => apiJson<ExecutionBatch>(batches, jsonInit("POST", request)),
  batch: (id: string, signal?: AbortSignal) => apiJson<ExecutionBatch>(`${batches}/${encodeURIComponent(id)}`, { signal, cache: "no-store" }),
  batches: (datasetId: string, signal?: AbortSignal) => apiJson<{ items: ExecutionBatch[] }>(`${batches}?${new URLSearchParams({ datasetId })}`, { signal, cache: "no-store" }),
  stopBatch: (id: string) => apiJson<ExecutionBatch>(`${batches}/${encodeURIComponent(id)}/cancel`, jsonInit("POST", {})),
  /** With a baseline, only runs that are newer than its own can be offered. */
  candidates: (id: string, version: number, baseline: string | undefined, signal?: AbortSignal) =>
    apiJson<CandidatePreview>(`${dataset(id)}/candidates?${new URLSearchParams({ version: String(version), ...(baseline ? { baseline } : {}) })}`, { signal, cache: "no-store" }),
  /** Null when this daemon does not keep approved baselines. */
  baselines: (id: string, signal?: AbortSignal) => apiJsonOrNull<Baseline[]>(`${dataset(id)}/baselines`, { signal, cache: "no-store" }),
  /** Null until the dataset was prepared for a file. */
  exportFileIfPrepared: (id: string, signal?: AbortSignal) => apiJson<DatasetFileV2 | null>(`${dataset(id)}/export?format=v2&ifPrepared=1`, { signal, cache: "no-store" }),
  exportFile: (id: string, signal?: AbortSignal) => apiJson<DatasetFileV2>(`${dataset(id)}/export?format=v2`, { signal, cache: "no-store" }),
  importFile: (file: DatasetFileV2) => apiJson<DatasetRevision>(`${root}/datasets/import`, jsonInit("POST", file)),
  adoptKeys: (id: string, request: AdoptKeysRequest) => apiJson<DatasetRevision>(`${dataset(id)}/adopt-keys`, jsonInit("POST", request)),
  sync: (request: SyncRequest) => apiJson<SyncResult>(`${root}/datasets/sync`, jsonInit("POST", request)),
};
