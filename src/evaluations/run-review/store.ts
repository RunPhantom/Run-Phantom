import type { Database } from "bun:sqlite";
import { RUN_REVIEW_LIMITS as L, type AiReview } from "./types";

/** Written by this version of the reader. Another shape is treated as absent, so an old answer is never misread. */
const FORMAT = 1;
export function readAiReview(db: Database, runId: string): AiReview | null {
  const row = db.query("SELECT record FROM run_reviews WHERE run_id=?").get(runId) as { record: string } | null;
  if (!row) return null;
  const { format, review } = JSON.parse(row.record) as { format: number; review: AiReview };
  return format === FORMAT ? review : null;
}
/** Returns false when the run was deleted while the judge was reading it. */
export function saveAiReview(db: Database, review: AiReview): boolean {
  const record = JSON.stringify({ format: FORMAT, review });
  if (Buffer.byteLength(record) > L.recordBytes) return false;
  return db.query(`INSERT INTO run_reviews(run_id,run_updated_at,record,reviewed_at) SELECT id,?,?,? FROM runs WHERE id=?
    ON CONFLICT(run_id) DO UPDATE SET run_updated_at=excluded.run_updated_at,record=excluded.record,reviewed_at=excluded.reviewed_at`).run(review.runUpdatedAt, record, review.reviewedAt, review.runId).changes > 0;
}
