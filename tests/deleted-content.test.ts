import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { once } from "node:events";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, deleteRun, getDrizzleDb, insertSpan, upsertRun } from "../src/db";
import { createServer } from "../src/server";

const originalPath = process.env.RUNPHANTOM_DB_PATH;
let directory: string, dbPath: string, base: string, server: http.Server;

beforeAll(async () => {
  directory = mkdtempSync(path.join(realpathSync(tmpdir()), "runphantom-deleted-content-"));
  closeDb();
  dbPath = process.env.RUNPHANTOM_DB_PATH = path.join(directory, "traces.db");
  ({ server } = await createServer(0));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  closeDb();
  if (originalPath === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = originalPath;
  rmSync(directory, { recursive: true, force: true });
});

function capture(id: string, marker: string): void {
  upsertRun({ id, name: id, started_at: 1, last_updated_at: 2 });
  // Larger than one page, so the text also reaches overflow pages.
  insertSpan({ id: `${id}-span`, run_id: id, name: "model", start_time_ms: 1, end_time_ms: 2, duration_ms: 1, output_payload: `${marker} `.repeat(2_000) });
}

const storedCopies = (marker: string) => ["", "-wal"].reduce((total, suffix) =>
  total + (existsSync(dbPath + suffix) ? readFileSync(dbPath + suffix).toString("latin1").split(marker).length - 1 : 0), 0);

test("deleting a run removes its text from the database files", async () => {
  capture("deleted-run", "DELETED-CONTENT");
  capture("kept-run", "KEPT-CONTENT");
  expect(storedCopies("DELETED-CONTENT")).toBeGreaterThan(0);
  expect((await fetch(`${base}/api/runs/deleted-run`, { method: "DELETE" })).status).toBe(200);
  expect(storedCopies("DELETED-CONTENT")).toBe(0);
  expect(storedCopies("KEPT-CONTENT")).toBeGreaterThan(0);
});

test("deleting all runs erases them and keeps the work that is no run", async () => {
  const send = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${base}${route}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text(); expect(response.ok, `${route}: ${text}`).toBe(true); return JSON.parse(text);
  };
  capture("bulk-run", "BULK-CONTENT"); capture("bulk-other", "BULK-CONTENT");
  const client = getDrizzleDb().$client, rows = (table: string) => (client.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const rules = [{ kind: "output", operation: "contains", value: "refund" }], { datasetId } = await send("POST", "/api/evaluations/datasets", { name: "Refunds" });
  const { cases: [refund] } = await send("PUT", `/api/evaluations/datasets/${datasetId}`, { expectedVersion: 1, cases: [{ name: "Refund", input: "Refund order 1", rules }] });
  const experiment = await send("POST", "/api/evaluations/experiments", { datasetId, name: "First", assignments: [{ caseId: refund.id, runId: "bulk-run" }] });
  const read = async () => await (await fetch(`${base}/api/evaluations/experiments/${experiment.id}`)).json();
  for (let attempt = 0; attempt < 100 && ["queued", "running"].includes((await read()).status); attempt++) await Bun.sleep(20);
  await send("POST", "/api/evaluations/scenarios", { format: "runphantom-scenario/v2", name: "Refund twice", turns: [{ user: "Refund order 1", rules }] });
  await send("POST", "/api/evaluations/standing-checks", { name: "Answers", agent: null, rules, enabled: true });
  await send("POST", "/api/prompts", { operationKey: crypto.randomUUID(), name: "Support", template: "Help {{name}}" });
  await send("POST", "/api/annotations", { run_id: "bulk-run", kind: "note", source: "user", note: "Look here" });
  // The second one is a check that no longer has a run of its own, but still names one.
  const check = (id: string, status: string, runId: string | null) => client.query("INSERT INTO evaluation_fix_checks(id,operation_key,request_digest,status,run_id,record,created_at) VALUES(?,?,?,?,?,?,1)")
    .run(id, id, "0".repeat(64), status, runId, JSON.stringify({ runId: "bulk-other", repeats: [], result: { headline: "BULK-CONTENT", repeats: [] } }));
  check("own", "completed", "bulk-run"); check("named", "completed", null);
  const before = await read(), kept = ["evaluation_datasets", "evaluation_revisions", "evaluation_experiments", "evaluation_scenarios", "standing_checks", "prompt_revisions"].map(table => [table, rows(table)] as const);
  expect((await fetch(`${base}/api/runs`, { method: "DELETE" })).status).toBe(200);
  for (const table of ["runs", "spans", "live_events", "annotations"]) expect(rows(table), table).toBe(0);
  for (const [table, count] of kept) { expect(count, table).toBeGreaterThan(0); expect(rows(table), table).toBe(count); }
  expect(client.query("SELECT run_id,record FROM evaluation_fix_checks").all()).toEqual([{ run_id: null, record: null }, { run_id: null, record: null }]);
  expect(before.status).toBe("completed"); expect((await read()).results).toEqual(before.results);
  expect(storedCopies("BULK-CONTENT")).toBe(0);
});

test("clearing the workspace removes captured text from the database files", async () => {
  capture("cleared-run", "CLEARED-CONTENT");
  expect(storedCopies("CLEARED-CONTENT")).toBeGreaterThan(0);
  expect((await fetch(`${base}/api/clear`, { method: "POST" })).status).toBe(200);
  expect(storedCopies("CLEARED-CONTENT")).toBe(0);
});

test("clearing the workspace removes text that an older version deleted without erasing", async () => {
  const client = getDrizzleDb().$client;
  client.exec("PRAGMA secure_delete = OFF");
  capture("legacy-run", "LEGACY-CONTENT");
  deleteRun("legacy-run");
  client.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  client.exec("PRAGMA secure_delete = ON");
  expect(storedCopies("LEGACY-CONTENT")).toBeGreaterThan(0);
  expect((await fetch(`${base}/api/clear`, { method: "POST" })).status).toBe(200);
  expect(storedCopies("LEGACY-CONTENT")).toBe(0);
});

test("an open reader does not delay a deletion, and the text is erased once it closes", async () => {
  capture("read-run", "READ-CONTENT");
  const reader = new Database(dbPath);
  try {
    reader.exec("BEGIN");
    reader.query("SELECT count(*) FROM runs").get();
    const startedAt = performance.now();
    expect((await fetch(`${base}/api/runs/read-run`, { method: "DELETE" })).status).toBe(200);
    // Waiting for the reader would take the connection's full one-second busy timeout.
    expect(performance.now() - startedAt).toBeLessThan(800);
    expect(getDrizzleDb().$client.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 1000 });
    expect(storedCopies("READ-CONTENT")).toBeGreaterThan(0);
  } finally {
    reader.close(true);
  }
  const deadline = Date.now() + 10_000;
  while (storedCopies("READ-CONTENT") > 0 && Date.now() < deadline) await Bun.sleep(50);
  expect(storedCopies("READ-CONTENT")).toBe(0);
});
