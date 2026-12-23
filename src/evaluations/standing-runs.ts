import type { Database } from "bun:sqlite";
import { deriveRunAgent, selectRootAgentHints } from "../run-agent";
import { runStatusSql } from "../run-status-sql";
import { runDisplayName } from "../stats/common";

/** What decides whether, and as whose run, a captured run is checked. */
export interface RunHead {
  id: string; name: string; agent: string | null; startedAt: number; updatedAt: number;
  /** Every root step recorded its end. */
  finished: boolean;
  /** Changes with the steps of the run. A result made from other steps is out of date. */
  marker: string;
}
interface Row { id: string; name: string | null; event_name: string | null; display_name: string | null; started_at: number; last_updated_at: number; finished: number; marker: string }

const ROOT_BYTES = 192 * 1024, METADATA_BYTES = 16 * 1024;
const status = runStatusSql("r");
const metadata = `CASE WHEN octet_length(r.metadata)<=${METADATA_BYTES} AND json_valid(r.metadata) THEN r.metadata END`;
/** The agent's own runs: no sample, no Playground or prompt run, and no replay that ended before it recorded a step. */
export const OWN_RUN_SQL = `(substr(r.id,1,5)<>'demo_'
  AND NOT coalesce(json_extract(${metadata},'$.demo')=1 AND json_extract(${metadata},'$.default')=1,0)
  AND ${status.replay} IS NULL
  AND EXISTS(SELECT 1 FROM spans o WHERE o.run_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM spans p WHERE p.run_id=r.id AND p.parent_span_id IS NULL AND octet_length(p.attributes)<=${ROOT_BYTES}
    AND json_valid(p.attributes) AND json_extract(p.attributes,'$."runphantom.playground"') IN (1,'true')))`;
/** Lengths come from the row header, so a large payload is never read here. */
const MARKER_SQL = `(SELECT count(*)||':'||total(m.status='ERROR')||':'||total(m.parent_span_id IS NULL)||':'||total(m.end_time_ms)||':'||total(octet_length(m.attributes))
  ||':'||total(octet_length(m.input_payload))||':'||total(octet_length(m.output_payload)) FROM spans m WHERE m.run_id=r.id)`;

/** `where` reads the run as `r`. Newest first. */
export function selectOwnRuns(db: Database, where: string, params: readonly (string | number)[], limit: number): RunHead[] {
  const rows = db.query(`SELECT r.id,substr(r.name,1,1024) name,substr(r.event_name,1,1024) event_name,substr(r.display_name,1,1024) display_name,
    r.started_at,r.last_updated_at,${status.finished} finished,${MARKER_SQL} marker
    FROM runs r WHERE (${where}) AND ${OWN_RUN_SQL} ORDER BY r.started_at DESC,r.id LIMIT ?`).all(...params, limit) as Row[];
  const hints = selectRootAgentHints(db, rows.map(row => row.id));
  return rows.map(row => ({ id: row.id, name: runDisplayName(row), startedAt: row.started_at, updatedAt: row.last_updated_at, finished: !!row.finished, marker: row.marker,
    agent: deriveRunAgent({ event_name: row.event_name, name: row.name, finished: row.finished, hints: hints.get(row.id)! }) }));
}
