import { apiJson, ApiError, jsonInit } from "./request";
import type { FailurePattern, FailurePatterns, StandingCheck, StandingCheckDraft, StandingPreview, StandingTrendDetail } from "../../../src/evaluations/standing-protocol";

export type { FailurePattern, FailurePatterns, StandingCheck, StandingCheckDraft, StandingDay, StandingPreview, StandingRun, StandingTrendDetail } from "../../../src/evaluations/standing-protocol";

const checks = "/api/evaluations/standing-checks", failures = "/api/evaluations/failures";
const check = (id: string) => `${checks}/${encodeURIComponent(id)}`;

/** Requests for live checks and repeated errors. */
export const liveApi = {
  checks: (signal?: AbortSignal) => apiJson<StandingCheck[]>(checks, { signal, cache: "no-store" }),
  create: (draft: StandingCheckDraft) => apiJson<StandingCheck>(checks, jsonInit("POST", draft)),
  update: (id: string, expectedRevision: number, draft: StandingCheckDraft) => apiJson<StandingCheck>(check(id), jsonInit("PUT", { ...draft, expectedRevision })),
  remove: async (id: string) => {
    const response = await fetch(check(id), { method: "DELETE" });
    if (response.ok) return;
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new ApiError(typeof body?.error === "string" ? body.error : "Could not delete this live check.", response.status);
  },
  preview: (draft: StandingCheckDraft, signal?: AbortSignal) => apiJson<StandingPreview>(`${checks}/preview`, jsonInit("POST", draft, { signal })),
  trend: (id: string, days: number, signal?: AbortSignal) => {
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return apiJson<StandingTrendDetail>(`${check(id)}/trend?${new URLSearchParams({ days: String(days), ...(timeZone ? { timeZone } : {}) })}`, { signal, cache: "no-store" });
  },
  failures: (days: FailurePatterns["days"], signal?: AbortSignal) => apiJson<FailurePatterns>(`${failures}?days=${days}`, { signal, cache: "no-store" }),
  mark: (key: string, resolved: boolean) => apiJson<FailurePattern>(`${failures}/${encodeURIComponent(key)}/${resolved ? "resolve" : "reopen"}`, jsonInit("POST", {})),
};
