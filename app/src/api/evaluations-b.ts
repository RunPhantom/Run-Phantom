import type { Assignment, JudgeConsent, JudgeEstimate, JudgeTrial, JudgeTrialPreview, LocalJudgeProbe, LocalJudgeStatus, RubricRule } from "../../../src/evaluations/protocol";
import { apiJson, jsonInit } from "./request";

export type { JudgeAgreement, JudgeConsent, JudgeEstimate, JudgeInput, JudgeTrial, JudgeTrialPreview, LocalJudgeProbe, LocalJudgeStatus, RubricRule } from "../../../src/evaluations/protocol";
const root = "/api/evaluations";
const trialPath = (id: string) => `${root}/judge-trials/${encodeURIComponent(id)}`;
export interface TrialSelection { rule: RubricRule; experimentIds: string[] }

export const judgesApi = {
  local: (signal?: AbortSignal) => apiJson<LocalJudgeStatus>(`${root}/judges/local`, { signal, cache: "no-store" }),
  probe: (signal?: AbortSignal) => apiJson<LocalJudgeProbe>(`${root}/judges/local/probe`, jsonInit("POST", {}, { signal })),
  estimate: (selection: { datasetId: string; version: number; assignments: Assignment[] }, signal?: AbortSignal) => apiJson<JudgeEstimate>(`${root}/judges/estimate`, jsonInit("POST", selection, { signal, cache: "no-store" })),
  trials: (signal?: AbortSignal) => apiJson<JudgeTrial[]>(`${root}/judge-trials`, { signal, cache: "no-store" }),
  trial: (id: string, signal?: AbortSignal) => apiJson<JudgeTrial>(trialPath(id), { signal, cache: "no-store" }),
  previewTrial: (selection: TrialSelection, signal?: AbortSignal) => apiJson<JudgeTrialPreview>(`${root}/judge-trials/preview`, jsonInit("POST", selection, { signal, cache: "no-store" })),
  startTrial: (request: TrialSelection & { judgeConsent: JudgeConsent; operationKey: string; selectionTag: string }) => apiJson<JudgeTrial>(`${root}/judge-trials`, jsonInit("POST", request)),
  cancelTrial: (id: string) => apiJson<JudgeTrial>(`${trialPath(id)}/cancel`, jsonInit("POST", {})),
};
