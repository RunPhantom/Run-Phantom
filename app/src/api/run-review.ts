import type { AiReviewJob, AiReviewPlan, AiReviewRequest, RunReview } from "../../../src/evaluations/run-review/types";
import { apiJson, jsonInit } from "./request";

export type { AiReview, AiReviewJob, AiReviewPlan, AiReviewRequest, ReviewCheck, ReviewedArea, ReviewFinding, RunReview } from "../../../src/evaluations/run-review/types";
const root = "/api/evaluations", job = (id: string) => `${root}/run-review-jobs/${encodeURIComponent(id)}`;

/** Reading a large trace keeps the daemon busy. A selection is read a few runs at a time, so that the rest of the app stays quick. */
const MAX_READS = 3, queue: Array<() => void> = [];
let reads = 0;
async function one<T>(read: () => Promise<T>): Promise<T> {
  if (reads >= MAX_READS) await new Promise<void>(resolve => queue.push(resolve)); else reads++;
  try { return await read(); } finally { const next = queue.shift(); if (next) next(); else reads--; }
}

export const runReviewApi = {
  review: (runId: string, signal?: AbortSignal) => one(() => apiJson<RunReview>(`${root}/run-reviews/${encodeURIComponent(runId)}`, { signal, cache: "no-store" })),
  /** Works out what would be sent and the highest price. Sends nothing to a model. */
  plan: (runIds: readonly string[], signal?: AbortSignal) => apiJson<AiReviewPlan>(`${root}/run-review-jobs/plan`, jsonInit("POST", { runIds }, { signal, cache: "no-store" })),
  start: (request: AiReviewRequest) => apiJson<AiReviewJob>(`${root}/run-review-jobs`, jsonInit("POST", request)),
  job: (id: string, signal?: AbortSignal) => apiJson<AiReviewJob>(job(id), { signal, cache: "no-store" }),
  cancel: (id: string) => apiJson<AiReviewJob>(`${job(id)}/cancel`, jsonInit("POST", {})),
};
