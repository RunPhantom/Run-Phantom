import type { Database } from "bun:sqlite";
import { deriveRunAgent, selectRootAgentHints, type RootAgentHints } from "../run-agent";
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
interface Row { id: string; name: string | null; event_name: string | null; display_name: string | null; started_at: number; last_updated_at: number; metadata_bytes: number }
/** What only the steps and the metadata of a run can say. Reading them means parsing its root step, so an unchanged run is read once. */
interface Facts { key: string; own: boolean; finished: boolean; hints: RootAgentHints }

const ROOT_BYTES = 192 * 1024, METADATA_BYTES = 16 * 1024, BATCH = 200, MAX_CACHED = 20_000;
const status = runStatusSql("r");
const metadata = `CASE WHEN octet_length(r.metadata)<=${METADATA_BYTES} AND json_valid(r.metadata) THEN r.metadata END`;
/** The agent's own runs: no sample, no Playground or prompt run, and no replay that ended before it recorded a step. */
const OWN_RUN_SQL = `(substr(r.id,1,5)<>'demo_'
  AND NOT coalesce(json_extract(${metadata},'$.demo')=1 AND json_extract(${metadata},'$.default')=1,0)
  AND ${status.replay} IS NULL
  AND EXISTS(SELECT 1 FROM spans o WHERE o.run_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM spans p WHERE p.run_id=r.id AND p.parent_span_id IS NULL AND octet_length(p.attributes)<=${ROOT_BYTES}
    AND json_valid(p.attributes) AND json_extract(p.attributes,'$."runphantom.playground"') IN (1,'true')))`;
/** Lengths come from the row header, so a large payload is never read here. */
const MARKER_SQL = `(SELECT count(*)||':'||total(m.status='ERROR')||':'||total(m.status IN ('OK','ERROR'))||':'||total(m.parent_span_id IS NULL)||':'||total(m.end_time_ms)||':'||total(octet_length(m.attributes))
  ||':'||total(octet_length(m.input_payload))||':'||total(octet_length(m.output_payload)) FROM spans m WHERE m.run_id=r.id)`;

export class OwnRuns {
  #facts = new Map<string, Facts>();
  constructor(private readonly db: Database) {}
  forget(): void { this.#facts.clear(); }

  /** `where` reads the run as `r`. Newest first. */
  select(where: string, params: readonly (string | number)[], limit = Infinity): RunHead[] {
    const rows = this.db.query(`SELECT r.id,substr(r.name,1,1024) name,substr(r.event_name,1,1024) event_name,substr(r.display_name,1,1024) display_name,
      r.started_at,r.last_updated_at,coalesce(octet_length(r.metadata),0) metadata_bytes FROM runs r WHERE ${where} ORDER BY r.started_at DESC,r.id`).all(...params) as Row[];
    const found: RunHead[] = [];
    // The steps are read in batches, because a run that is left out does not count towards the limit.
    for (let at = 0; at < rows.length && found.length < limit; at += BATCH) found.push(...this.#heads(rows.slice(at, at + BATCH)));
    return found.slice(0, limit);
  }
  #heads(rows: readonly Row[]): RunHead[] {
    const markers = new Map((this.db.query(`SELECT r.id,${MARKER_SQL} marker FROM runs r WHERE r.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(rows.map(row => row.id))) as Array<{ id: string; marker: string }>).map(row => [row.id, row.marker]));
    const key = (row: Row) => `${markers.get(row.id)}:${row.metadata_bytes}`;
    const known = new Map(rows.map(row => [row.id, this.#facts.get(row.id)])), unread = rows.filter(row => known.get(row.id)?.key !== key(row));
    if (unread.length) {
      const ids = unread.map(row => row.id), hints = selectRootAgentHints(this.db, ids);
      const read = new Map((this.db.query(`SELECT r.id,${OWN_RUN_SQL} own,${status.finished} finished FROM runs r WHERE r.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Array<{ id: string; own: number; finished: number }>).map(row => [row.id, row]));
      for (const row of unread) {
        this.#facts.delete(row.id);
        if (this.#facts.size >= MAX_CACHED) this.#facts.delete(this.#facts.keys().next().value!);
        const answer = read.get(row.id), facts = { key: key(row), own: !!answer?.own, finished: !!answer?.finished, hints: hints.get(row.id)! };
        this.#facts.set(row.id, facts);
        known.set(row.id, facts);
      }
    }
    return rows.flatMap(row => {
      const facts = known.get(row.id)!;
      return facts.own ? [{ id: row.id, name: runDisplayName(row), startedAt: row.started_at, updatedAt: row.last_updated_at, finished: facts.finished, marker: markers.get(row.id)!,
        agent: deriveRunAgent({ event_name: row.event_name, name: row.name, finished: facts.finished, hints: facts.hints }) }] : [];
    });
  }
}
