import type { Database, SQLQueryBindings } from "bun:sqlite";

/**
 * Reads row by row. `db.query` keeps its statement, and one that was stopped in the middle, by a `return`, a `break` or an
 * error, refuses its next use. This one belongs to the read alone and ends with it.
 */
export function* readRows<Row>(db: Database, sql: string, ...values: SQLQueryBindings[]): Generator<Row, void> {
  const statement = db.prepare(sql);
  try { yield* statement.iterate(...values) as Iterable<Row>; } finally { statement.finalize(); }
}
