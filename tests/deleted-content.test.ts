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
