import type { CheckPreview, CheckPreviewRequest, GoodRun } from "../../../src/evaluations/protocol";
import { apiJson, jsonInit } from "./request";

export const checksApi = {
  preview: (request: CheckPreviewRequest, signal?: AbortSignal) => apiJson<CheckPreview>("/api/evaluations/checks/preview", jsonInit("POST", request, { signal, cache: "no-store" })),
  goodRuns: (runId: string, signal?: AbortSignal) => apiJson<GoodRun[]>(`/api/evaluations/good-runs?${new URLSearchParams({ runId })}`, { signal, cache: "no-store" }),
};
