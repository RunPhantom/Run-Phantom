import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, deleteRun, getDrizzleDb } from "../src/db";
import { migrateDatabase } from "../src/db/migrate";
import type { CodeVersion } from "../src/evaluations/code-change";
import { compareExperimentCode, readRunCode, saveRunCode } from "../src/evaluations/code-version-store";
import { RUN_DELETED } from "../src/evaluations/fix-check-runner";
import { caseResult, experiment } from "./helpers/evaluation-w3-c";

const migrations = path.resolve(import.meta.dir, "../drizzle"), digest = "a".repeat(64);
let directory: string, previous: string | undefined;
beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), "rp-fix-loop-db-")); previous = process.env.RUNPHANTOM_DB_PATH; closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "workspace.db"); });
afterEach(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });
const db = () => getDrizzleDb().$client;
const addRun = (id: string) => db().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,1)").run(id, id);
const version = (letter: string, changes: Partial<CodeVersion> = {}): CodeVersion => ({ commit: letter.repeat(40), dirty: false, complete: true, files: [{ path: "agent.ts", fingerprint: letter.repeat(40) }], ...changes });
const count = (table: string) => (db().query(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
const addCheck = (id: string, status = "running", record: string | null = "{}") => db().query("INSERT INTO evaluation_fix_checks VALUES(?,?,?,?,'run',?,1)").run(id, `key-${id}`, digest, status, record);

test("a database from before the fix loop keeps its rows and gets the new tables", () => {
  const folder = path.join(directory, "prefix"), journal = JSON.parse(readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: Array<{ tag: string }> };
  const at = journal.entries.findIndex(entry => readFileSync(path.join(migrations, `${entry.tag}.sql`), "utf8").includes("CREATE TABLE `run_code_versions`")), entries = journal.entries.slice(0, at);
  expect(at).toBeGreaterThan(17);
  mkdirSync(path.join(folder, "meta"), { recursive: true });
  writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) copyFileSync(path.join(migrations, `${tag}.sql`), path.join(folder, `${tag}.sql`));
  const old = new Database(process.env.RUNPHANTOM_DB_PATH!);
  old.exec("PRAGMA legacy_alter_table=ON"); migrateDatabase(old, folder); old.exec("PRAGMA legacy_alter_table=OFF");
  old.exec("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('kept','Kept run',1,2)");
  old.close(true);
  saveRunCode(db(), "kept", version("b"));
  expect(readRunCode(db(), "kept")).toEqual(version("b"));
  expect(db().query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db().query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
});

test("runs on the same code share one version, which leaves with the last of them", () => {
  for (const id of ["one", "two", "three"]) addRun(id);
  saveRunCode(db(), "one", version("b")); saveRunCode(db(), "two", version("b")); saveRunCode(db(), "three", version("c"));
  saveRunCode(db(), "gone", version("d"));
  expect([count("code_versions"), count("run_code_versions")]).toEqual([2, 3]);
  deleteRun("one");
  expect(readRunCode(db(), "two")).toEqual(version("b"));
  saveRunCode(db(), "two", version("c"));
  expect([count("code_versions"), readRunCode(db(), "two"), readRunCode(db(), "one")]).toEqual([1, version("c"), null]);
  expect(() => saveRunCode(db(), "two", { ...version("c"), contents: "x" } as never)).toThrow("unsupported field");
  clearAll();
  expect([count("code_versions"), count("run_code_versions")]).toEqual([0, 0]);
});

test("the identity of a fix check outlives its content", () => {
  addCheck("running", "running", '{"secret":"PRIVATE"}'); addCheck("done", "completed", '{"secret":"PRIVATE"}');
  expect(() => db().exec("DELETE FROM evaluation_fix_checks")).toThrow("retained");
  expect(() => db().exec("UPDATE evaluation_fix_checks SET status='running' WHERE id='done'")).toThrow("Immutable");
  expect(() => db().exec("UPDATE evaluation_fix_checks SET operation_key='other'")).toThrow("Immutable");
  clearAll();
  expect(db().query("SELECT id,status,run_id,record FROM evaluation_fix_checks ORDER BY id").all()).toEqual([
    { id: "done", status: "completed", run_id: null, record: null }, { id: "running", status: "cancelled", run_id: null, record: null }]);
  expect(() => addCheck("running")).toThrow("UNIQUE");
  expect(() => db().exec("UPDATE evaluation_fix_checks SET record='{}'")).toThrow("Immutable");
});

test("deleting the original run removes what its fix checks kept", () => {
  addRun("run"); addCheck("done", "completed", '{"secret":"PRIVATE"}'); addCheck("running");
  deleteRun("run");
  expect(db().query("SELECT id,run_id,record FROM evaluation_fix_checks ORDER BY id").all()).toEqual([{ id: "done", run_id: null, record: null }, { id: "running", run_id: "run", record: "{}" }]);
});

test("deleting a repeat removes what its checks read and keeps the verdict", () => {
  const repeat = (runId: string | null) => ({ runId, status: "pass", failure: null, problem: null, checks: [{ status: "pass", actual: `PRIVATE ${runId}` }], costUsd: 0.5 });
  const record = { runId: "run", checks: [{ actual: "original" }], repeats: [repeat("one"), repeat(null), repeat("two")], result: { headline: "Fixed 2 of 3", repeats: [{ runId: "one", problem: "PRIVATE one" }, { runId: null, problem: null }, { runId: "two", problem: null }] } };
  for (const id of ["run", "one", "two", "unrelated"]) addRun(id);
  addCheck("done", "completed", JSON.stringify(record)); addCheck("running", "running", JSON.stringify(record)); addCheck("cleared", "completed", null);
  const read = (id: string) => (db().query("SELECT record FROM evaluation_fix_checks WHERE id=?").get(id) as { record: string }).record;
  deleteRun("unrelated");
  expect(JSON.parse(read("done"))).toEqual(record);
  deleteRun("one");
  for (const id of ["done", "running"]) {
    expect(read(id)).not.toContain("PRIVATE one");
    expect(JSON.parse(read(id))).toEqual({ ...record, repeats: [{ ...repeat("one"), checks: [], problem: RUN_DELETED }, repeat(null), repeat("two")], result: { ...record.result, repeats: [{ runId: "one", problem: RUN_DELETED }, ...record.result.repeats.slice(1)] } });
  }
});

test("an experiment has a code version only when all its runs agree on one", () => {
  const make = (id: string, ...runs: string[]) => experiment(id, runs.map((runId, index) => caseResult(`c${index}`, "pass", { runId })));
  for (const id of ["a1", "a2", "b1", "b2", "none"]) addRun(id);
  for (const id of ["a1", "a2"]) saveRunCode(db(), id, version("a"));
  saveRunCode(db(), "b1", version("b")); saveRunCode(db(), "b2", version("c"));
  expect(compareExperimentCode(db(), make("x", "a1", "a2"), make("y", "b1"))).toMatchObject({ status: "changed", count: 1, complete: true, before: { commit: "a".repeat(40) }, after: { commit: "b".repeat(40), dirty: false } });
  expect(compareExperimentCode(db(), make("x", "a1", "a2"), make("y", "b1", "b2"))).toMatchObject({ status: "mixed", count: 0, after: null });
  // One unrecorded run is enough to make a list of changes untrue for it.
  expect(compareExperimentCode(db(), make("x", "a1", "none"), make("y", "b1"))).toMatchObject({ status: "notRecorded", before: null });
  expect(compareExperimentCode(db(), make("x"), make("y", "b1"))).toMatchObject({ status: "notRecorded" });
  expect(compareExperimentCode(db(), make("x", "a1"), make("y", "a2"))).toMatchObject({ status: "same", count: 0 });
});
