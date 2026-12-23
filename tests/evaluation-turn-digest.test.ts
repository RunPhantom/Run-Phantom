import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, deleteRun, getDrizzleDb } from "../src/db";
import { brokenEvidence, traceDigest } from "../src/evaluations/turn-evidence";

let directory: string, previous: string | undefined, db: Database;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-turn-digest-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "workspace.db"); db = getDrizzleDb().$client;
});
afterEach(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });

/** Stores steps as an ingest does: the run is written once for each batch, also when its time stays the same. */
const store = (step: string, output: string) => db.transaction(() => {
  db.query("INSERT INTO runs(id,event_id,convo_id,started_at,last_updated_at) VALUES('run','turn','conversation',1,1) ON CONFLICT(id) DO UPDATE SET last_updated_at=excluded.last_updated_at").run();
  db.query("INSERT INTO spans(id,run_id,name,output_payload) VALUES(?,'run','step',?) ON CONFLICT(run_id,id) DO UPDATE SET output_payload=excluded.output_payload").run(step, output);
})();
/** How many of these reads had to go through the steps of a run. */
function stepReads(read: () => unknown): number {
  const query = db.query.bind(db); let count = 0;
  const spy = spyOn(db, "query").mockImplementation(((sql: string) => { if (sql.includes("otlp_evidence")) count++; return query(sql); }) as typeof db.query);
  try { read(); } finally { spy.mockRestore(); }
  return count;
}

test("the steps of a turn are read again only after its run was written", () => {
  store("a", "first");
  const digest = traceDigest(db, "run")!, evidence = [{ turnId: "turn", runId: "run", digest }];
  expect(stepReads(() => { for (let i = 0; i < 5; i++) expect(brokenEvidence(db, "conversation", evidence).size).toBe(0); })).toBe(0);
  store("a", "first");
  expect(traceDigest(db, "run")).toBe(digest);
  store("a", "other");
  expect(traceDigest(db, "run")).not.toBe(digest);
  expect(brokenEvidence(db, "conversation", evidence).has("turn")).toBe(true);
});

test("a deleted run has no digest, and another run under its ID has its own", () => {
  store("a", "first");
  const digest = traceDigest(db, "run");
  deleteRun("run");
  expect(traceDigest(db, "run")).toBeNull();
  Bun.sleepSync(5);
  store("a", "second");
  expect(traceDigest(db, "run")).not.toBe(digest);
});

test("what a transaction wrote and undid is never remembered", () => {
  store("a", "first");
  const digest = traceDigest(db, "run");
  expect(() => db.transaction(() => { store("a", "undone"); expect(traceDigest(db, "run")).not.toBe(digest); throw new Error("undo"); })()).toThrow("undo");
  expect(traceDigest(db, "run")).toBe(digest);
  store("a", "second");
  const second = traceDigest(db, "run");
  expect(stepReads(() => { expect(traceDigest(db, "run")).toBe(second); })).toBe(0);
  expect(second).not.toBe(digest);
});

test("the runs of a conversation are found without reading every run", () => {
  const plan = db.query("EXPLAIN QUERY PLAN SELECT id FROM runs WHERE convo_id=? LIMIT ?").all("conversation", 2) as Array<{ detail: string }>;
  expect(plan.map(step => step.detail)).toEqual(["SEARCH runs USING INDEX idx_runs_convo_id (convo_id=?)"]);
});
