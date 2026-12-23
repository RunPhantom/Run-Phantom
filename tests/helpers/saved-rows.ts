import type { Database } from "bun:sqlite";

/**
 * Every row of a table as it was before 0017, which adds two empty columns to `evaluation_datasets`. A value in either
 * of them would mean that the upgrade invented something, so it stays in the result.
 */
export function savedRows(db: Database, table: string): unknown[] {
  const rows = db.query(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
  if (table !== "evaluation_datasets") return rows;
  return rows.map(row => Object.fromEntries(Object.entries(row).filter(([name, value]) => !(value === null && (name === "dataset_key" || name === "gate")))));
}
/** The same for the catalog text of that table. */
export const upgradedCatalogSql = (row: { name: string; sql: string | null }) => row.name === "evaluation_datasets"
  ? { ...row, sql: row.sql!.replace(/\n\)$/, "\n, `dataset_key` text, `gate` text)") } : row;
