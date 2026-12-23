import type { Database } from "bun:sqlite";
import { RUN_REVIEW_LIMITS as L, type AiReview } from "./types";

/** Written by this version of the reader. Another shape is treated as absent, so an old answer is never misread. */
const FORMAT = 2;
const isReview = (value: unknown, runId: string): value is AiReview => {
  const review = value as AiReview | null | undefined;
  return !!review && typeof review === "object" && review.runId === runId && typeof review.fingerprint === "string" && typeof review.model === "string" && [review.findings, review.met, review.unknown].every(Array.isArray);
};
/** An answer that cannot be read counts as absent. The facts about the run do not depend on it. */
export function readAiReview(db: Database, runId: string): AiReview | null {
  const row = db.query("SELECT record FROM run_reviews WHERE run_id=?").get(runId) as { record: string } | null;
  if (!row) return null;
  try { const stored = JSON.parse(row.record) as { format?: number; review?: unknown } | null; return stored?.format === FORMAT && isReview(stored.review, runId) ? stored.review : null; } catch { return null; }
}
/** Returns false when the run was deleted while the judge was reading it. */
export function saveAiReview(db: Database, review: AiReview): boolean {
  const record = JSON.stringify({ format: FORMAT, review });
  if (Buffer.byteLength(record) > L.recordBytes) return false;
  return db.query(`INSERT INTO run_reviews(run_id,run_updated_at,record,reviewed_at) SELECT id,?,?,? FROM runs WHERE id=?
    ON CONFLICT(run_id) DO UPDATE SET run_updated_at=excluded.run_updated_at,record=excluded.record,reviewed_at=excluded.reviewed_at`).run(review.runUpdatedAt, record, review.reviewedAt, review.runId).changes > 0;
}
