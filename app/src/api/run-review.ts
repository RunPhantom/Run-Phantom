import type { AiReviewJob, AiReviewPlan, AiReviewRequest, RunReview } from "../../../src/evaluations/run-review/types";
import { apiJson, jsonInit } from "./request";

export type { AiReview, AiReviewJob, AiReviewPlan, ReviewCheck, ReviewedArea, ReviewFinding, RunReview } from "../../../src/evaluations/run-review/types";
const root = "/api/evaluations", job = (id: string) => `${root}/run-review-jobs/${encodeURIComponent(id)}`;

export const runReviewApi = {
  review: (runId: string, signal?: AbortSignal) => apiJson<RunReview>(`${root}/run-reviews/${encodeURIComponent(runId)}`, { signal, cache: "no-store" }),
  /** Works out what would be sent and the highest price. Sends nothing to a model. */
  plan: (runIds: readonly string[], signal?: AbortSignal) => apiJson<AiReviewPlan>(`${root}/run-review-jobs/plan`, jsonInit("POST", { runIds }, { signal, cache: "no-store" })),
  start: (request: AiReviewRequest) => apiJson<AiReviewJob>(`${root}/run-review-jobs`, jsonInit("POST", request)),
  job: (id: string, signal?: AbortSignal) => apiJson<AiReviewJob>(job(id), { signal, cache: "no-store" }),
  cancel: (id: string) => apiJson<AiReviewJob>(`${job(id)}/cancel`, jsonInit("POST", {})),
};
