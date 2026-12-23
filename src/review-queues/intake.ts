import { PROMPT_ONLY_SQL } from "../evaluations/prompt-run-evidence";
import { getDrizzleDb, runCaptureCompletion } from "../db";
import { loadSnapshot } from "../evaluations/loader";
import { EvaluationError, fields, object, parseId, parseVersion } from "../evaluations/validation";
import { runStatusSql } from "../run-status-sql";
import { isSampleRun } from "../sample-runs";
import { INTAKE_LIMITS as L, type IntakeCandidate, type IntakeOptions, type IntakePreview, type ReviewSource } from "./protocol";
import { freezeReviewSource, reviewDigest, reviewHash, reviewItemId, ReviewQueueError } from "./validation";

function invalid(reason: string): never { throw new ReviewQueueError("invalid_request", reason); }

export function parseIntakeOptions(value: unknown): IntakeOptions {
  const row = object(value, "sampling options");
  fields(row, ["scope", "samplePercent", "limit", "runIds"], "sampling options");
  if (row.scope !== "errors" && row.scope !== "finished") invalid("Choose errors or all finished runs");
  const limit = parseVersion(row.limit), samplePercent = parseVersion(row.samplePercent);
  if (limit > L.BATCH || samplePercent > 100) invalid("Sample rate or draft limit is too high");
  const options: IntakeOptions = { scope: row.scope, samplePercent, limit };
  if (row.runIds !== undefined) {
    if (!Array.isArray(row.runIds) || !row.runIds.length || row.runIds.length > L.RECENT) invalid("Invalid run update batch");
    options.runIds = row.runIds.map(parseId);
    if (new Set(options.runIds).size !== options.runIds.length) invalid("Run updates must be unique");
  }
  return options;
}

export function parseIntakeConfirmation(value: unknown) {
  const row = object(value, "sample confirmation");
  fields(row, ["options", "selected", "confirm"], "sample confirmation");
  const options = parseIntakeOptions(row.options);
  if (row.confirm !== true || !Array.isArray(row.selected) || !row.selected.length || row.selected.length > options.limit) {
    invalid("Confirm a nonempty selection within the draft limit");
  }
  const selected = row.selected.map(value => {
    const choice = object(value, "selected run");
    fields(choice, ["runId", "fingerprint"], "selected run");
    return { runId: parseId(choice.runId), fingerprint: reviewDigest(choice.fingerprint) };
  });
  if (new Set(selected.map(s => s.runId)).size !== selected.length) invalid("Select each run only once");
  return { options, selected };
}

type RecentRun = {
  id: string | null; metadata: string | null; updated: number | null;
  status: IntakeCandidate["status"] | null; queued: number;
};

const status = runStatusSql("r");
// Bound the window and the number of spans before deriving status. A watch
// batch intersects this window, so it cannot pull in unrelated older runs.
const recentSql = `WITH recent AS MATERIALIZED (
    SELECT rowid AS tie, last_updated_at,
      CASE WHEN length(CAST(id AS BLOB))<=512 AND coalesce(length(CAST(metadata AS BLOB)),0)<=16384 THEN id END AS id,
      CASE WHEN length(CAST(metadata AS BLOB))<=16384 THEN metadata END AS metadata
    FROM runs WHERE NOT ${PROMPT_ONLY_SQL} ORDER BY last_updated_at DESC,rowid DESC LIMIT ${L.RECENT}
  )
  SELECT r.id,r.metadata,r.last_updated_at AS updated,
    EXISTS(SELECT 1 FROM review_queue_items WHERE queue_id=? AND source_run_id=r.id) AS queued,
    CASE WHEN r.id IS NULL OR (r.metadata IS NOT NULL AND NOT json_valid(r.metadata)) THEN NULL
      WHEN EXISTS(SELECT 1 FROM spans WHERE run_id=r.id LIMIT 1 OFFSET ${L.SPANS}) THEN NULL
      WHEN ${status.finished} AND ${status.replay} IS NULL THEN ${status.status}
    END AS status
  FROM recent r ORDER BY r.last_updated_at DESC,r.tie DESC`;

function safeSource(runId: string, status: IntakeCandidate["status"]): ReviewSource | null {
  const db = getDrizzleDb().$client;
  const size = db.query(`SELECT sum(coalesce(length(CAST(input_payload AS BLOB)),0)
    +coalesce(length(CAST(output_payload AS BLOB)),0)+coalesce(length(CAST(attributes AS BLOB)),0)
    +coalesce(length(CAST(otlp_evidence AS BLOB)),0)) AS bytes
    FROM spans WHERE run_id=?`).get(runId) as { bytes: number };
  if (size.bytes > L.TRACE_BYTES) return null;
  const roots = db.query(`SELECT attributes FROM spans WHERE run_id=? AND parent_span_id IS NULL AND span_type='AGENT_ROOT'`)
    .all(runId) as { attributes: string | null }[];
  if (roots.some(({ attributes }) => attributes && (Buffer.byteLength(attributes) > 16384 || runCaptureCompletion(attributes)))) return null;
  const source = freezeReviewSource(loadSnapshot(runId), null);
  if (!source.complete || source.redacted || source.truncated || source.input === null) return null;
  // A crash often leaves no response, or part of one. The frozen source keeps that warning for the reviewer.
  return status === "failed" || (source.outputComplete && source.output !== null) ? source : null;
}

export function scanReviewIntake(queueId: string, options: IntakeOptions, queueSlots: number, ordinal: number) {
  const rows = getDrizzleDb().$client.query(recentSql).all(queueId) as RecentRun[];
  const watched = options.runIds && new Set(options.runIds);
  const sources = new Map<string, ReviewSource>();
  const preview: IntakePreview = { queueSlots, scanned: 0, inScope: 0, sampled: 0, queued: 0, unavailable: 0, deferred: 0, candidates: [] };
  for (const row of rows) {
    if (watched && (!row.id || !watched.has(row.id))) continue;
    preview.scanned++;
    if (!row.id || !row.status || (row.status === "complete" && options.scope === "errors")
      || isSampleRun({ id: row.id, metadata: row.metadata })) continue;
    let bucket: number;
    try { bucket = Number.parseInt(reviewItemId(queueId, row.id, null).slice(0, 8), 16); }
    catch (error) {
      if (error instanceof EvaluationError) continue;
      throw error;
    }
    preview.inScope++;
    if (bucket / 2 ** 32 * 100 >= options.samplePercent) continue;
    preview.sampled++;
    if (row.queued) { preview.queued++; continue; }
    if (sources.size >= Math.min(queueSlots, options.limit)) { preview.deferred++; continue; }
    try {
      const source = safeSource(row.id, row.status);
      if (!source) { preview.unavailable++; continue; }
      // capturedAt is the snapshot's read time. Compare the actual frozen
      // evidence and queue generation so retries cannot resurrect a deletion.
      const fingerprint = reviewHash({ queueId, ordinal, options, status: row.status, updated: row.updated, source: { ...source, capturedAt: 0 } });
      sources.set(row.id, source);
      preview.candidates.push({ runId: source.runId, runName: source.runName, status: row.status, fingerprint });
    } catch (error) {
      if (!(error instanceof EvaluationError)) throw error;
      preview.unavailable++;
    }
  }
  return { preview, sources };
}
