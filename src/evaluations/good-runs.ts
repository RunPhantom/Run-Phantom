import { createHash } from "node:crypto";
import { getDrizzleDb } from "../db";
import { loadSnapshot } from "./loader";
import { normalizeEvaluationInput, type GoodRun } from "./protocol";
import { sanitizeSnapshotText } from "./snapshot";

const MAX_GOOD_RUNS = 3, MAX_NAME = 128;

/**
 * Runs with the same input whose newest result in a finished experiment is a pass. A later failure or a person who
 * disagreed takes the run out, because its checks may have been too weak when it passed.
 */
export function findGoodRuns(runId: string): GoodRun[] {
  const { input } = loadSnapshot(runId);
  if (input === null) return [];
  const digest = createHash("sha256").update(normalizeEvaluationInput(input)).digest("hex");
  const rows = getDrizzleDb().$client.query(`WITH graded AS (
      SELECT i.run_id, i.experiment_id, i.case_id, i.status, row_number() OVER (PARTITION BY i.run_id ORDER BY i.created_at DESC, i.experiment_id DESC, i.status) AS newest
      FROM evaluation_case_index i WHERE i.input_digest = ? AND i.origin = 'agentRun' AND i.run_id IS NOT NULL AND i.run_id <> ?)
    SELECT r.id AS runId, substr(coalesce(r.display_name, r.event_name, r.name, r.id), 1, 512) AS runName, r.started_at AS startedAt, g.experiment_id AS experimentId
    FROM graded g JOIN runs r ON r.id = g.run_id
    WHERE g.newest = 1 AND g.status = 'pass' AND coalesce((SELECT rating FROM evaluation_reviews v
      WHERE v.experiment_id = g.experiment_id AND v.case_id = g.case_id ORDER BY v.created_at DESC, v.id DESC LIMIT 1), 'pass') = 'pass'
    ORDER BY r.started_at DESC, r.id DESC LIMIT ?`).all(digest, runId, MAX_GOOD_RUNS) as GoodRun[];
  return rows.map(row => ({ ...row, runName: (sanitizeSnapshotText(row.runName).value ?? "Unavailable").slice(0, MAX_NAME) }));
}
