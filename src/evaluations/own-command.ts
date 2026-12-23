import type { Database } from "bun:sqlite";

/** The program and script of the command that a person made this run with, or null. */
export function ownCommandOf(db: Database, runId: string): string | null {
  const row = db.query(`SELECT json_extract(b.record,'$.endpointName') label FROM dataset_execution_batches b WHERE b.record IS NOT NULL AND json_valid(b.record) AND json_extract(b.record,'$.ownCommand')
    AND EXISTS(SELECT 1 FROM json_each(b.record,'$.graded') g WHERE json_extract(g.value,'$.runId')=?) LIMIT 1`).get(runId) as { label: string } | null;
  return row?.label ?? null;
}
