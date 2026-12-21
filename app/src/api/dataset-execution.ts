import type { DatasetRevision } from "../../../src/evaluations/protocol";
import type { DatasetExecution, ExecutionCapabilities, ExecutionHistory, ExecutionRequest } from "../../../src/evaluations/execution-protocol";
import { apiJson, jsonInit } from "./request";

const root = "/api/evaluations/executions";
const executionPath = (id: string) => `${root}/${encodeURIComponent(id)}`;

export const datasetExecutionApi = {
  capabilities: (signal: AbortSignal) => apiJson<ExecutionCapabilities>(`${root}/capabilities`, { signal, cache: "no-store" }),
  history: ({ datasetId, version, hash }: DatasetRevision, signal: AbortSignal) => {
    const query = new URLSearchParams({ datasetId, version: String(version), datasetHash: hash });
    return apiJson<ExecutionHistory>(`${root}?${query}`, { signal, cache: "no-store" });
  },
  start: (request: ExecutionRequest, signal: AbortSignal) => apiJson<DatasetExecution>(root, jsonInit("POST", request, { signal })),
  get: (id: string, signal: AbortSignal) => apiJson<DatasetExecution>(executionPath(id), { signal, cache: "no-store" }),
  cancel: (id: string, signal: AbortSignal) => apiJson<DatasetExecution>(`${executionPath(id)}/cancel`, jsonInit("POST", {}, { signal })),
};
