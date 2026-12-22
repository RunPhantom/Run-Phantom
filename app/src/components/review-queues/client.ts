import type { ReviewQueue, ReviewCounts, ReviewItem, ReviewItemSummary, ReviewCursor, ReviewMutation, PromotionRequest, PromotionReceipt } from "../../../../src/review-queues/protocol";
import { REVIEW_LIMITS as L } from "../../../../src/review-queues/protocol";
import type { IntakeOptions, IntakePreview, IntakeReceipt, IntakeSelection } from "../../../../src/review-queues/protocol";
export { INTAKE_LIMITS } from "../../../../src/review-queues/protocol";
export type { IntakeOptions, IntakePreview, IntakeReceipt, IntakeSelection };
export type { ReviewQueue, ReviewItem, ReviewDraft, ReviewField, ReviewSchema, ReviewItemSummary, ReviewCounts, ReviewScalar, PromotionReceipt } from "../../../../src/review-queues/protocol";
export interface ReviewPage { items: ReviewItemSummary[]; nextCursor: { afterOrdinal: number; afterId: string } | null; counts: ReviewCounts }
export class ReviewRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}
const root = "/api/review-queues";
const at = (queueId: string) => `${root}/${encodeURIComponent(queueId)}`;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const tooLarge = () => new ReviewRequestError("Review response exceeds its byte limit", 502, "invalid_response");
/**
 * Chromium can report a completely delivered response as net::ERR_ABORTED when page code
 * drains it through a stream reader, so a response that declares its length is checked
 * up front and read natively. The reader stays for lengths that cannot be trusted:
 * absent, malformed, or describing compressed bytes.
 */
async function readBounded(response: Response): Promise<string> {
  const declared = response.headers.get("Content-Length");
  if (declared !== null && /^\d+$/.test(declared) && !response.headers.has("Content-Encoding")) {
    if (Number(declared) > MAX_RESPONSE_BYTES) { await response.body?.cancel(); throw tooLarge(); }
    return response.text();
  }
  const reader = response.body?.getReader(); if (!reader) throw new ReviewRequestError("Review response is unavailable", 502, "invalid_response");
  const decoder = new TextDecoder(); let text = "", bytes = 0;
  for (;;) {
    const chunk = await reader.read(); if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel(); throw tooLarge(); }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}
async function request<T>(url: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  if (serialized !== undefined && new TextEncoder().encode(serialized).length > L.MAX_REQUEST_BYTES) throw new ReviewRequestError("Review request exceeds its byte limit", 413, "size_limit");
  const response = await fetch(url, { method, headers: serialized === undefined ? {} : { "Content-Type": "application/json" }, body: serialized, cache: "no-store", signal });
  if (response.status === 204) return undefined as T;
  const text = await readBounded(response);
  let value: unknown; try { value = JSON.parse(text); } catch { throw new ReviewRequestError("Review response is invalid", 502, "invalid_response"); }
  if (!response.ok) {
    const error = (value as { error?: { message?: unknown; code?: unknown } })?.error;
    throw new ReviewRequestError(typeof error?.message === "string" ? error.message.slice(0, 500) : "Review request failed", response.status, typeof error?.code === "string" ? error.code.slice(0, 128) : "request_failed");
  }
  return value as T;
}
export const reviewQueuesApi = {
  queues: async () => { const rows = await request<Array<ReviewQueue & { counts: ReviewCounts }>>(root); if (!Array.isArray(rows) || rows.length > L.MAX_QUEUES) throw new Error("Invalid queue list"); return rows; },
  create: (name: string, schema?: ReviewQueue["schema"]) => request<ReviewQueue>(root, "POST", { name, ...(schema ? { schema } : {}) }),
  deleteQueue: (queueId: string) => request<void>(at(queueId), "DELETE"),
  previewIntake: async (queueId: string, options: IntakeOptions, signal: AbortSignal) => {
    const result = await request<IntakePreview>(`${at(queueId)}/intake/preview`, "POST", options, signal);
    if (!Array.isArray(result.candidates) || result.candidates.length > options.limit) throw new Error("Invalid sample preview");
    return result;
  },
  addIntake: async (queueId: string, options: IntakeOptions, choices: IntakeSelection[], signal: AbortSignal) => {
    const selected = choices.map(({ runId, fingerprint }) => ({ runId, fingerprint }));
    const result = await request<IntakeReceipt>(`${at(queueId)}/intake`, "POST", { options, selected, confirm: true }, signal);
    if (!Array.isArray(result.itemIds) || result.itemIds.length + result.alreadyQueued !== selected.length) throw new Error("Invalid intake receipt");
    return result;
  },
  insert: (queueId: string, runId: string, outputSpanId?: string) => request<ReviewItem>(`${at(queueId)}/items`, "POST", { runId, ...(outputSpanId === undefined ? {} : { outputSpanId }) }),
  page: async (queueId: string, cursor: ReviewCursor = { limit: L.MAX_PAGE }) => {
    const query = new URLSearchParams({ limit: String(cursor.limit), ...(cursor.afterOrdinal === undefined ? {} : { afterOrdinal: String(cursor.afterOrdinal), afterId: cursor.afterId! }) });
    const page = await request<ReviewPage>(`${at(queueId)}/items?${query}`);
    if (!Array.isArray(page.items) || page.items.length > L.MAX_PAGE || page.counts.total > L.MAX_ITEMS_PER_QUEUE) throw new Error("Invalid review page"); return page;
  },
  window: async (queueId: string, centerId: string) => { const items = await request<ReviewItem[]>(`${at(queueId)}/window?${new URLSearchParams({ centerId })}`); if (!Array.isArray(items) || items.length > L.MAX_WINDOW) throw new Error("Invalid review window"); return items; },
  mutate: (queueId: string, itemId: string, kind: "save" | "approve" | "reopen", mutation: ReviewMutation) => request<ReviewItem>(`${at(queueId)}/items/${encodeURIComponent(itemId)}${kind === "save" ? "" : `/${kind}`}`, kind === "save" ? "PUT" : "POST", mutation),
  deleteItem: (queueId: string, itemId: string, expectedRevision: number) => request<void>(`${at(queueId)}/items/${encodeURIComponent(itemId)}`, "DELETE", { expectedRevision }),
  promote: (requestBody: PromotionRequest) => { const { queueId, ...body } = requestBody; return request<PromotionReceipt>(`${at(queueId)}/promotions`, "POST", body); },
  receipt: (queueId: string, key: string) => request<PromotionReceipt>(`${at(queueId)}/promotions/${encodeURIComponent(key)}`),
};
export type ReviewQueuesClient = typeof reviewQueuesApi;
