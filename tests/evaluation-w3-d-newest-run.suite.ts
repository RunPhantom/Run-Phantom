import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { candidateChoices } from "../app/src/components/evaluations/candidate-model";
import { clearAll, closeDb, getDrizzleDb, runInTransaction } from "../src/db";
import { previewCandidates } from "../src/evaluations/candidates";
import { createEvaluationService, pendingCase, type EvaluationService } from "../src/evaluations/service";
import { loadSnapshot } from "../src/evaluations/loader";
import type { DatasetRevision } from "../src/evaluations/protocol";

let directory: string, previous: string | undefined, service: EvaluationService;
beforeAll(() => { directory = mkdtempSync(path.join(tmpdir(), "rp-newest-")); previous = process.env.RUNPHANTOM_DB_PATH; closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "test.db"); service = createEvaluationService(); });
beforeEach(() => { service.reset(); clearAll(); });
afterAll(() => { service.close(); closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });

const sql = () => getDrizzleDb().$client;
function run(id: string, startedAt: number, { input = "refund please", attributes = {}, endedAt = startedAt + 5, steps = 0 }: { input?: string; attributes?: object; endedAt?: number; steps?: number } = {}) {
  sql().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,?,?)").run(id, id, startedAt, endedAt);
  sql().query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES(?,'root','agent','AGENT_ROOT','OK',?,'done',?,?,?)").run(id, input, startedAt, endedAt, JSON.stringify(attributes));
  runInTransaction(() => { for (let index = 0; index < steps; index++) sql().query("INSERT INTO spans(run_id,id,parent_span_id,name,attributes) VALUES(?,?,'root','step','{}')").run(id, `s${index}`); });
  return id;
}
function dataset(...cases: object[]): DatasetRevision {
  const { datasetId } = service.createDataset({ name: "Newest" });
  return service.updateDataset(datasetId, { expectedVersion: 1, cases: cases.map((item, index) => ({ name: `Case ${index}`, rules: [{ kind: "json" }], ...item })) });
}
function experiment(revision: DatasetRevision, runId: string, batch?: { id: string; pass: number; passes: number; minPassing: number }): string {
  const results = revision.cases.map(item => pendingCase(item, runId, loadSnapshot(runId)));
  return service.enqueue({ name: runId, revision, results, origin: { batch: batch ?? { id: runId, pass: 1, passes: 1, minPassing: 1 } } }).experiment.id;
}
function newest(revision: DatasetRevision, baseline?: string) {
  const roster = new Map((sql().query("SELECT id,last_updated_at updated FROM runs").all() as Array<{ id: string; updated: number }>).map(row => [row.id, row.updated]));
  return candidateChoices(revision, previewCandidates(revision.datasetId, revision.version, undefined, baseline), roster).map(choice => [choice.newest?.runId, choice.newestInDoubt]);
}

test("the run that started last is offered, also when an older one was updated later", () => {
  const revision = dataset({ input: "refund please" });
  run("first", 100, { endedAt: 900 }); run("second", 200); run("other", 300, { input: "cancel" });
  expect(newest(revision)).toEqual([["second", false]]);
});
test("the source, the baseline's own run and anything older than either is never offered", () => {
  run("source", 100); run("before-source", 50);
  const revision = dataset({ sourceRunId: "source" });
  expect(newest(revision)).toEqual([[undefined, false]]);
  run("baseline", 200); run("between", 150);
  const id = experiment(revision, "baseline");
  expect(newest(revision)).toEqual([["baseline", false]]);
  expect(newest(revision, id)).toEqual([[undefined, false]]);
  run("candidate", 300);
  expect(newest(revision, id)).toEqual([["candidate", false]]);
});
test("every pass of a repeated baseline counts, not only the one that was named", () => {
  const revision = dataset({ input: "refund please" }), batch = (pass: number) => ({ id: "b", pass, passes: 2, minPassing: 2 });
  const first = experiment(revision, run("pass-1", 100), batch(1)); experiment(revision, run("pass-2", 200), batch(2));
  run("between", 150);
  expect(newest(revision, first)).toEqual([[undefined, false]]);
});
test("an unread run that started later is in doubt, whenever either of them ended", () => {
  const revision = dataset({ input: "refund please" }), unread = (id: string, startedAt: number, endedAt: number) => sql().query("UPDATE runs SET metadata=? WHERE id=?").run(JSON.stringify({ x: "y".repeat(9000) }), run(id, startedAt, { endedAt }));
  run("readable", 100, { endedAt: 900 });
  unread("older", 50, 60);
  expect(newest(revision)).toEqual([["readable", false]]);
  unread("newer", 200, 300);
  expect(newest(revision)).toEqual([["readable", true]]);
  const roster = new Map([["readable", 900]]);
  expect(candidateChoices(revision, previewCandidates(revision.datasetId, revision.version), roster)[0].suggestion).toBeUndefined();
});
test("a Playground prompt answers the same question and is not a run of the agent", () => {
  const revision = dataset({ input: "refund please" });
  run("agent", 100); run("prompt", 200, { attributes: { "runphantom.playground": true } });
  expect(newest(revision)).toEqual([["agent", false]]);
});
test("a newer run that could not be read keeps the choice from being called the newest", () => {
  const revision = dataset({ input: "refund please" });
  run("readable", 100);
  run("unreadable", 200, { steps: 2100 });
  expect(newest(revision)).toEqual([["readable", true]]);
  run("newer", 300);
  expect(newest(revision)).toEqual([["newer", false]]);
});
test("a baseline of another dataset is refused", () => {
  const revision = dataset({ input: "refund please" }), other = dataset({ input: "refund please" });
  expect(() => newest(revision, experiment(other, run("a", 1)))).toThrow("another dataset");
});
