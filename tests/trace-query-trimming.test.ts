import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, insertSpan, queryTraces, queryTracesBounded, upsertRun } from "../src/db";

const previousPath = process.env.RUNPHANTOM_DB_PATH;
const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "runphantom-query-trimming-"));
const ROWS = 1_000;

beforeAll(() => {
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "traces.db");
  upsertRun({ id: "run", started_at: 1, last_updated_at: 1 });
  for (let index = 0; index < ROWS; index++) {
    insertSpan({ id: `span-${String(index).padStart(4, "0")}`, run_id: "run", name: "tool", start_time_ms: index, end_time_ms: index, duration_ms: 0, output_payload: "x".repeat(20_000) });
  }
});

afterAll(() => {
  closeDb();
  if (previousPath === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previousPath;
  rmSync(directory, { recursive: true, force: true });
});

const serializedLength = (result: ReturnType<typeof queryTraces>, rows = result.rows) =>
  JSON.stringify({ columns: result.columns, rows, row_count: rows.length, truncated: true, elapsed_ms: 0 }).length;

test("a query result is cut to the most leading rows that fit", () => {
  const sql = "SELECT id, output_payload FROM spans ORDER BY id";
  const all = queryTraces(sql, { limit: 60, maxBytes: 1_000_000 }).rows;
  for (const maxBytes of [1_000, 20_000, 60_123, 120_000]) {
    const result = queryTraces(sql, { limit: 60, maxBytes });
    expect(result).toMatchObject({ row_count: result.rows.length, truncated: true });
    expect(result.rows).toEqual(all.slice(0, result.rows.length));
    if (result.rows.length > 0) expect(serializedLength(result)).toBeLessThanOrEqual(maxBytes);
    expect(serializedLength(result, all.slice(0, result.rows.length + 1))).toBeGreaterThan(maxBytes);
  }
  expect(queryTraces("SELECT id FROM spans ORDER BY id", { limit: ROWS, maxBytes: 1_000_000 })).toMatchObject({ row_count: ROWS, truncated: false });
});

test("cutting a large result does not serialize the remaining rows again for each row removed", async () => {
  const sql = "SELECT id, output_payload FROM spans ORDER BY id";
  const read = performance.now();
  const direct = queryTraces(sql, { limit: ROWS });
  const directMs = performance.now() - read;
  const bounded = await queryTracesBounded(sql, { limit: ROWS });
  expect(bounded.rows).toEqual(direct.rows);
  // Serializing 20 MB once per removed row takes several seconds.
  expect(directMs).toBeLessThan(1_000);
  expect(performance.now() - read - directMs).toBeLessThan(1_500);
});
