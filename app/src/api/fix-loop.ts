import type { CodeChangeView, FixBriefView, FixCheckPlan, FixCheckRequest, FixCheckSource, FixCheckView, FixLoopOverview, SaveCaseRequest } from "../../../src/evaluations/fix-loop-protocol";
import { apiJson, jsonInit } from "./request";

const root = "/api/evaluations", checks = `${root}/fix-checks`;
const checkPath = (id: string) => `${checks}/${encodeURIComponent(id)}`;

export const fixLoopApi = {
  overview: (runId: string, signal?: AbortSignal) => apiJson<FixLoopOverview>(`${checks}?${new URLSearchParams({ runId })}`, { signal, cache: "no-store" }),
  plan: (source: FixCheckSource, signal?: AbortSignal) => apiJson<FixCheckPlan>(`${checks}/plan`, jsonInit("POST", { source }, { signal })),
  start: (request: FixCheckRequest) => apiJson<FixCheckView>(checks, jsonInit("POST", request)),
  get: (id: string, signal?: AbortSignal) => apiJson<FixCheckView>(checkPath(id), { signal, cache: "no-store" }),
  cancel: (id: string) => apiJson<FixCheckView>(`${checkPath(id)}/cancel`, jsonInit("POST", {})),
  saveCase: (id: string, request: SaveCaseRequest) => apiJson<FixCheckView>(`${checkPath(id)}/case`, jsonInit("POST", request)),
  brief: (experimentId: string, caseId: string) => apiJson<FixBriefView>(`${root}/experiments/${encodeURIComponent(experimentId)}/cases/${encodeURIComponent(caseId)}/fix-brief`, { cache: "no-store" }),
  codeChange: (baseline: string, candidate: string, signal?: AbortSignal) => apiJson<CodeChangeView>(`${root}/code-changes?${new URLSearchParams({ baseline, candidate })}`, { signal, cache: "no-store" }),
};
