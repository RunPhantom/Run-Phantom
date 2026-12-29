import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, eraseDeletedContent, getDrizzleDb, runInTransaction } from "../src/db";
import { ExecutionStore } from "../src/evaluations/execution-store";
import { EXECUTION_LIMITS } from "../src/evaluations/execution-protocol";
import { freezeExecution, parseExecutionDraft } from "../src/evaluations/executor";
import { applyMigrations, MIGRATIONS } from "./helpers/migrated-database";

const journal = JSON.parse(readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string }> };
let directory: string, previous: string | undefined;
beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), "rp-w3-storage-")); previous = process.env.RUNPHANTOM_DB_PATH; closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "workspace.db"); });
afterEach(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });

const NEW_TABLES = ["conversation_content", "conversation_receipts", "dataset_execution_batches", "evaluation_baselines", "evaluation_case_index", "evaluation_judge_index", "evaluation_rubric_trials",
  "evaluation_scenario_revisions", "evaluation_scenarios", "failure_marks", "prompt_runs", "provider_spend", "standing_checks", "standing_results"];
const catalog = (db: Database) => db.query("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all() as Array<{ type: string; name: string; sql: string }>;
const columns = (db: Database) => Object.fromEntries(catalog(db).filter(row => row.type === "table").map(({ name }) => [name,
  (db.query(`SELECT name,type,"notnull",dflt_value,pk FROM pragma_table_info('${name}') ORDER BY name`).all())]));
const rest = (db: Database) => catalog(db).filter(row => row.type !== "table");

describe("migration 0017", () => {
  let clean: Database;
  beforeEach(() => { clean = applyMigrations(new Database(":memory:")); });
  afterEach(() => clean.close());
  test("creates exactly the planned tables in a clean database", () => {
    const before = readdirSync(MIGRATIONS).filter(name => /^00(0\d|1[0-6])_/.test(name)).map(name => readFileSync(path.join(MIGRATIONS, name), "utf8")).join("\n");
    for (const name of NEW_TABLES) { expect(clean.query("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name=?").get(name)).toEqual({ n: 1 }); expect(before).not.toContain(`CREATE TABLE \`${name}\``); }
    const added = readFileSync(path.join(MIGRATIONS, "0017_evaluation_wave3.sql"), "utf8").match(/CREATE TABLE `[^`]+`/g)!;
    expect(added.map(line => line.slice(14, -1)).sort()).toEqual(NEW_TABLES);
  });
  for (let last = 0; last <= 16; last++) test(`gives a database from schema ${last} the same tables, indexes and triggers, with its rows`, () => {
    const folder = path.join(directory, "prefix"), entries = journal.entries.slice(0, last + 1);
    mkdirSync(path.join(folder, "meta"), { recursive: true });
    writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) copyFileSync(path.join(MIGRATIONS, `${tag}.sql`), path.join(folder, `${tag}.sql`));
    const old = new Database(process.env.RUNPHANTOM_DB_PATH!); applyMigrations(old, folder);
    old.exec("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('kept','Kept run',1,2); INSERT INTO spans(run_id,id,name) VALUES('kept','root','Kept step')");
    const datasets = old.query("SELECT 1 FROM sqlite_master WHERE name='evaluation_datasets'").get();
    if (datasets) old.exec("INSERT INTO evaluation_datasets(id,name,latest_version,case_count,created_at) VALUES('d','Kept dataset',1,0,1)");
    old.close(true);
    const db = getDrizzleDb().$client;
    expect(columns(db)).toEqual(columns(clean));
    expect(rest(db)).toEqual(rest(clean));
    expect(db.query("SELECT r.name run,s.name span FROM runs r JOIN spans s ON s.run_id=r.id").all()).toEqual([{ run: "Kept run", span: "Kept step" }]);
    if (datasets) expect(db.query("SELECT name,dataset_key,gate FROM evaluation_datasets").all()).toEqual([{ name: "Kept dataset", dataset_key: null, gate: null }]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });
});

test("a clear removes the content of every new table and keeps only identities and spending", () => {
  const db = getDrizzleDb().$client, secret = "PRIVATE-MARKER", record = JSON.stringify({ text: secret }), digest = "a".repeat(64);
  db.exec(`INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('run','${secret}',1,1);
    INSERT INTO evaluation_datasets VALUES('dataset','${secret}',1,0,1,'${secret}','{"note":"${secret}"}');
    INSERT INTO evaluation_experiments VALUES('experiment','completed','t',1,'{"note":"${secret}"}','{"note":"${secret}"}',1,1);
    INSERT INTO evaluation_baselines VALUES('baseline','dataset',1,'h','experiment','${secret}',0,1,NULL);
    INSERT INTO evaluation_case_index VALUES('experiment','case','dataset',1,'fail',NULL,NULL,NULL,'run','agentRun',NULL,NULL,1,1,'${secret}','[]',1);
    INSERT INTO evaluation_judge_index VALUES('key','experiment','case',0,1);
    INSERT INTO evaluation_scenarios VALUES('scenario','${secret}',1,1); INSERT INTO evaluation_scenario_revisions VALUES('scenario',1,'h','${record}',1);
    INSERT INTO standing_checks(id,name,agent,rules,enabled,revision,created_at,updated_at) VALUES('check','${secret}','${secret}','[]',1,1,1,1); INSERT INTO standing_results VALUES('check',1,'run',1,'fail','${record}',1);
    INSERT INTO failure_marks VALUES('${secret}',1); INSERT INTO evaluation_rubric_trials VALUES('trial','trial-key','completed','${record}',1);
    INSERT INTO provider_spend VALUES('spend','judge','operation','openai','gpt-4.1','settled',5,0,5,1,1);`);
  for (const status of ["running", "completed"]) {
    db.query("INSERT INTO dataset_execution_batches VALUES(?,?,?,?,'[]','[]',?,1)").run(`batch-${status}`, `batch-key-${status}`, digest, status, record);
    db.query("INSERT INTO prompt_runs VALUES(?,?,?,?,?,'experiment',1)").run(`prompt-${status}`, `prompt-key-${status}`, digest, status, record);
    db.query("INSERT INTO conversation_receipts VALUES(?,?,?,?,'scripted','token',?,1)").run(`talk-${status}`, `talk-key-${status}`, digest, digest, status);
    db.query("INSERT INTO conversation_content VALUES(?,'scenario',?,?,NULL)").run(`talk-${status}`, record, digest);
  }
  for (const name of NEW_TABLES) expect((db.query(`SELECT count(*) n FROM ${name}`).get() as { n: number }).n, name).toBeGreaterThan(0);
  expect(readdirSync(directory).some(file => readFileSync(path.join(directory, file)).includes(secret))).toBe(true);
  clearAll(); eraseDeletedContent({ rebuild: true });
  const kept = NEW_TABLES.filter(name => (db.query(`SELECT count(*) n FROM ${name}`).get() as { n: number }).n > 0);
  expect(kept).toEqual(["conversation_receipts", "dataset_execution_batches", "prompt_runs", "provider_spend"]);
  expect(db.query("SELECT status,record FROM dataset_execution_batches ORDER BY id").all()).toEqual([{ status: "completed", record: null }, { status: "cancelled", record: null }]);
  expect(db.query("SELECT status,record,experiment_id FROM prompt_runs ORDER BY id").all()).toEqual([{ status: "completed", record: null, experiment_id: null }, { status: "cancelled", record: null, experiment_id: null }]);
  expect(db.query("SELECT status FROM conversation_receipts").all()).toEqual([{ status: "deleted" }, { status: "deleted" }]);
  expect(db.query("SELECT charged_microusd FROM provider_spend").get()).toEqual({ charged_microusd: 5 });
  for (const { name } of catalog(db).filter(row => row.type === "table")) expect(JSON.stringify(db.query(`SELECT * FROM "${name}"`).all()), name).not.toContain(secret);
  const onDisk = () => readdirSync(directory).filter(file => readFileSync(path.join(directory, file)).includes(secret));
  expect(onDisk()).toEqual([]);
  closeDb();
  expect(onDisk()).toEqual([]);
  // A repeated request must still meet its own identity after the clear.
  const again = getDrizzleDb().$client;
  expect(() => again.query("INSERT INTO dataset_execution_batches VALUES('new','batch-key-running',?,'running','[]','[]','{}',1)").run(digest)).toThrow("UNIQUE");
  expect(() => again.exec("DELETE FROM conversation_receipts")).toThrow("retained");
  expect(() => again.exec("UPDATE dataset_execution_batches SET record='{}'")).toThrow("Immutable");
});

describe("room for a batch", () => {
  const frozen = (key: string, attempts = 1) => freezeExecution({ datasetId: "dataset", datasetName: "Dataset", version: 1, hash: "a".repeat(64), createdAt: 1, cases: [{ id: "case", name: "Case", input: "Question", sourceRunId: null,
    sourceSpanId: null, sourceOutput: null, tags: [], rules: [{ kind: "json" }], sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null }] },
    parseExecutionDraft({ datasetId: "dataset", version: 1, datasetHash: "a".repeat(64), endpointName: "native", operationKey: key, allowSideEffects: true, maxAttempts: attempts, ...(attempts > 1 ? { allowRetrySideEffects: true } : {}), maxCostPerAttemptUsd: 0, maxTotalCostUsd: 0 }));
  const policy = { costAccount: "free", policyDigest: "b".repeat(64), maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0 };
  function full() {
    const db = getDrizzleDb().$client, store = new ExecutionStore(db, { assertCurrent() {} }), ids: string[] = [];
    runInTransaction(() => { for (let index = 0; index < EXECUTION_LIMITS.MAX_OPERATIONS; index++) {
      const execution = frozen(`operation-${index}`); store.admit(execution, policy); store.cancel(execution.id); ids.push(execution.id);
      db.query("UPDATE dataset_execution_content SET completed_at=? WHERE execution_id=?").run(index, execution.id);
    } });
    return { db, store, ids };
  }
  test("only a batch removes the oldest finished execution, and never one that a running batch still needs", () => {
    const { db, store, ids } = full();
    expect(() => store.admit(frozen("single"), policy)).toThrow("saved executions");
    db.query("INSERT INTO dataset_execution_batches VALUES('batch','key',?,'running',?,'[]','{}',1)").run("c".repeat(64), JSON.stringify([ids[0]]));
    const next = frozen("batch"); store.admit(next, policy, { makeRoom: true });
    expect(store.get(ids[0]).id).toBe(ids[0]);
    expect(() => store.get(ids[1])).toThrow("removed");
    expect(store.get(ids[2]).id).toBe(ids[2]);
    expect(store.retained().executions.used).toBe(EXECUTION_LIMITS.MAX_OPERATIONS);
    // The evicted request keeps its identity, so it is refused instead of being sent again.
    store.cancel(next.id);
    expect(() => store.admit(frozen("operation-1"), policy, { makeRoom: true })).toThrow();
  }, 20_000);
  test("nothing is removed when the request is refused for another reason", () => {
    const { store, ids } = full();
    expect(() => store.admit(frozen("paid"), { ...policy, maximumAttemptMicrousd: 1 }, { makeRoom: true })).toThrow("cost authority");
    expect(store.get(ids[0]).id).toBe(ids[0]);
  }, 20_000);
});
