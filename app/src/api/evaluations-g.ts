import { apiJson, jsonInit } from "./request";
import type { CheckPreview, ComparisonCheckResult, PromptRunPreviewRequest, PromptRunRequest, Rule } from "../../../src/evaluations/protocol";
import type { PromptRunPreviewView, PromptRunView } from "../../../src/evaluations/prompt-runs-protocol";
export type { PromptVariable, PromptRunPreviewRequest, PromptRunRequest } from "../../../src/evaluations/protocol";
export { PROMPT_RUN_LIMITS, type PromptRunPreviewView, type PromptRunView } from "../../../src/evaluations/prompt-runs-protocol";

const root = "/api/evaluations", runPath = (id: string) => `${root}/prompt-runs/${encodeURIComponent(id)}`;
export const promptRunsApi = {
  preview: (request: PromptRunPreviewRequest, signal?: AbortSignal) => apiJson<PromptRunPreviewView>(`${root}/prompt-runs/preview`, jsonInit("POST", request, { signal })),
  start: (request: PromptRunRequest) => apiJson<PromptRunView>(`${root}/prompt-runs`, jsonInit("POST", request)),
  list: (promptId: string, signal?: AbortSignal) => apiJson<PromptRunView[]>(`${root}/prompt-runs?${new URLSearchParams({ promptId })}`, { signal, cache: "no-store" }),
  get: (id: string, signal?: AbortSignal) => apiJson<PromptRunView>(runPath(id), { signal, cache: "no-store" }),
  cancel: (id: string) => apiJson<PromptRunView>(`${runPath(id)}/cancel`, jsonInit("POST", {})),
  checkComparison: (comparisonId: string, rules: Rule[]) => apiJson<ComparisonCheckResult>(`${root}/comparison-checks`, jsonInit("POST", { comparisonId, rules })),
  checkRun: (runId: string, rules: Rule[]) => apiJson<CheckPreview>(`${root}/checks/preview`, jsonInit("POST", { runId, rules })),
};
