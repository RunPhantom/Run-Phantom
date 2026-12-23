import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { exportDatasetFile, formatDatasetFile, readDatasetFile, type CaseReaders } from "../src/evaluations/dataset-file";
import { freezeExecution, parseExecutionDraft } from "../src/evaluations/executor";
import { callEvaluationTool, EVALUATION_TOOLS } from "../src/mcp/evaluation-tools";
import { loadSnapshot } from "../src/evaluations/loader";
import { EVALUATION_LIMITS as L, type DatasetRevision, type Experiment, type GatePolicy, type Rule } from "../src/evaluations/protocol";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, pendingCase, type EvaluationService } from "../src/evaluations/service";
import { sanitizeSnapshotText } from "../src/evaluations/snapshot";
import * as store from "../src/evaluations/store";
import { parseRule } from "../src/evaluations/validation";
import { everyRule } from "./helpers/evaluation-w3-d";

const root = path.resolve(import.meta.dir, "..");
let directory: string, previous: string | undefined, service: EvaluationService, server: Server, base: string;
const sql = () => getDrizzleDb().$client;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-w3-foundation-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evaluations.db"); getDrizzleDb();
});
beforeEach(async () => {
  clearAll(); service = createEvaluationService();
  const app = express(); app.use(express.json({ limit: "2mb" })); app.use("/api/evaluations", createEvaluationRouter(service));
  server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => { service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
afterAll(() => {
  closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
  rmSync(directory, { recursive: true, force: true });
});

const readers: CaseReaders = { parseRule, keepsText: text => sanitizeSnapshotText(text).value === text };
const passing: Rule = { kind: "output", operation: "equals", value: "Answer" };
function run(id: string, output = "Answer") {
  sql().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,10)").run(id, id);
  sql().query(`INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES(?,'root','agent','AGENT_ROOT','OK','Question',?,1,10,'{}')`).run(id, output);
}
function dataset(count: number, extras: object = {}): DatasetRevision {
  const { datasetId } = service.createDataset({ name: "Regression" });
  return service.updateDataset(datasetId, { expectedVersion: 1, cases: Array.from({ length: count }, (_, index) => ({ name: `Case ${index + 1}`, input: "Question", rules: [passing], ...extras })) });
}
async function api(pathname: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${base}/api/evaluations${pathname}`, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
async function finished(id: string): Promise<Experiment> {
  for (let i = 0; i < 400; i++) { const value = service.getExperiment(id); if (value.status === "completed") return value; await Bun.sleep(5); }
  throw new Error("The experiment did not finish");
}
async function command(id: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", path.join(root, "scripts/check-evaluation.ts"), "--experiment", id, "--url", base], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

describe("the newer kinds of check", () => {
  test("all of them can be saved, by update and by import", async () => {
    const { datasetId } = service.createDataset({ name: "Regression" });
    let expectedVersion = 1;
    for (const rule of everyRule) {
      const cases = [{ name: "Case", input: "Question", expectedAnswer: "Yes", rules: [rule] }];
      const updated = await api(`/datasets/${datasetId}`, { expectedVersion: expectedVersion++, cases }, "PUT"),
        // This file format has no expected answers.
        portable = rule.kind === "rubric" ? { ...rule, evidence: { toolPath: true } } : rule, imported = await api("/datasets/import", { format: "runphantom-evaluations/v1", name: "File", cases: [{ name: "Case", input: "Question", rules: [portable] }] });
      expect([rule.kind, updated.status, imported.status]).toEqual([rule.kind, 201, 201]);
      expect(updated.body.cases[0].rules).toEqual([rule]); expect(imported.body.cases[0].rules).toEqual([portable]);
    }
  });
  test("judge limits and reuse are refused, not ignored", () => {
    run("one"); const revision = dataset(1), draft = { datasetId: revision.datasetId, name: "Run", assignments: [{ caseId: revision.cases[0].id, runId: "one" }] };
    expect(() => service.start({ ...draft, reuseJudgeResults: true })).toThrow("not available yet");
    expect(() => service.start({ ...draft, judgeConsent: { maxCalls: 1, maxCostUsd: 1 } })).toThrow();
    expect(service.start(draft).status).toBe("queued");
  });
});

describe("a case key and an expected answer", () => {
  const extras = { key: "refund-ok", expectedAnswer: "Refunded in full" };
  test("survive a save, an edit that leaves them out, a file and an execution", () => {
    const first = dataset(1, extras);
    expect(first.cases[0]).toMatchObject(extras);
    const { id, name, input, rules } = first.cases[0];
    const second = service.updateDataset(first.datasetId, { expectedVersion: 2, cases: [{ id, name: `${name} edited`, input: input!, rules }] });
    expect(second.cases[0]).toMatchObject({ ...extras, name: "Case 1 edited" });

    const text = formatDatasetFile(exportDatasetFile({ datasetId: second.datasetId, version: second.version, key: "refunds", name: second.datasetName, gate: null, cases: second.cases }, readers));
    const [restored] = readDatasetFile(text, readers).cases;
    expect(restored).toMatchObject(extras);
    const copy = service.createDataset({ name: "Copy" });
    expect(service.updateDataset(copy.datasetId, { expectedVersion: 1, cases: [restored] }).cases[0]).toMatchObject(extras);

    const frozen = freezeExecution(second, parseExecutionDraft({ datasetId: second.datasetId, version: second.version, datasetHash: second.hash, endpointName: "native", operationKey: "operation",
      allowSideEffects: true, maxCostPerAttemptUsd: 0, maxTotalCostUsd: 0 }));
    expect(frozen.cases[0].case).toMatchObject(extras);
  });
  test("an empty answer removes the saved one, and a v1 file refuses to lose it", async () => {
    const first = dataset(1, extras), { id, name, input, rules } = first.cases[0];
    expect((await api(`/datasets/${first.datasetId}/export`)).status).toBe(409);
    const cleared = service.updateDataset(first.datasetId, { expectedVersion: 2, cases: [{ id, name, input: input!, rules, expectedAnswer: "" }] });
    expect(cleared.cases[0]).not.toHaveProperty("expectedAnswer");
    expect((await api(`/datasets/${first.datasetId}/export`)).status).toBe(200);
  });
  test("two cases cannot share a key, and a dataset without either keeps no trace of them", () => {
    const { datasetId } = service.createDataset({ name: "Regression" }), item = { name: "Case", input: "Question", rules: [passing], key: "same" };
    expect(() => service.updateDataset(datasetId, { expectedVersion: 1, cases: [item, item] })).toThrow("duplicate case key");
    const plain = dataset(1).cases[0];
    expect("key" in plain || "expectedAnswer" in plain).toBe(false);
  });
  test("the agent tools offer both fields and every check that can be saved", () => {
    const schema = JSON.stringify(EVALUATION_TOOLS.find(tool => tool.name === "eval_dataset")!.inputSchema);
    expect(schema).toContain("expectedAnswer");
    for (const kind of ["calls", "value", "shape", "limit", "reported"]) expect(schema).toContain(`"const":"${kind}"`);
  });
  test("the agent tools reach every revision a dataset may have", async () => {
    const { datasetId } = service.createDataset({ name: "Regression" });
    expect(await callEvaluationTool("eval_dataset", { action: "get", datasetId, version: L.MAX_REVISIONS + 1 }, base).then(() => "resolved", (error: Error) => error.message)).toContain(`from 1 to ${L.MAX_REVISIONS}`);
    expect(await callEvaluationTool("eval_dataset", { action: "get", datasetId, version: 21 }, base).then(() => "resolved", (error: Error) => error.message)).toContain("not found");
  });
});

describe("a case without a result", () => {
  test.each([["noRun", 1, false], ["notSelected", 2, true]] as const)("%s never passes in the app, the report or the command", async (reason, code, chosen) => {
    run("one"); const revision = dataset(2), [first, second] = revision.cases;
    const draft = { datasetId: revision.datasetId, name: "Partial", assignments: [{ caseId: first.id, runId: "one" }] };
    expect(() => service.start(draft)).toThrow("every dataset case");
    const experiment = await finished(service.start({ ...draft, allowMissing: true, ...(chosen ? { caseIds: [first.id] } : {}) }).id);
    expect(experiment.results[0].status).toBe("pass");
    expect(experiment).toMatchObject({ verdict: "inconclusive", summary: { total: 2, pass: 1, inconclusive: 1, passRate: .5 }, partial: { missing: [{ caseId: second.id, reason }] } });
    const { body } = await api(`/experiments/${experiment.id}/report`);
    expect(body.gate.pass).toBe(false);
    expect(body.missing).toEqual([{ id: second.id, name: "Case 2", reason }]);
    const result = await command(experiment.id);
    expect(result.code, result.stdout + result.stderr).toBe(code);
    expect(sql().query("SELECT status,missing_reason FROM evaluation_case_index WHERE experiment_id=? ORDER BY status").all(experiment.id)).toEqual([{ status: null, missing_reason: reason }, { status: "pass", missing_reason: null }]);
  }, 20_000);
  test("the command still passes a complete experiment", async () => {
    run("one"); const revision = dataset(2);
    const { id } = await finished(service.start({ datasetId: revision.datasetId, name: "Full", assignments: revision.cases.map(item => ({ caseId: item.id, runId: "one" })) }).id);
    expect((await command(id)).code).toBe(0);
  }, 20_000);
});

describe("experiments that the daemon starts", () => {
  const prepared = (revision: DatasetRevision, origin: object, name = "Pass") => ({ name, revision, origin, results: revision.cases.map(item => pendingCase(item, "one", loadSnapshot("one"))) });
  test("wait in their own queue, one at a time, and leave both places for a person", async () => {
    run("one"); const revision = dataset(1);
    const queued = Array.from({ length: 4 }, (_, index) => service.enqueue(prepared(revision, { batch: { id: "batch", pass: index + 1, passes: 4, minPassing: 3 } })));
    const draft = { datasetId: revision.datasetId, name: "Mine", assignments: [{ caseId: revision.cases[0].id, runId: "one" }] };
    const mine = [service.start(draft), service.start(draft)];
    expect(() => service.start(draft)).toThrow("already queued or running");
    await Promise.all(queued.map(item => item.finished));
    for (const { experiment } of queued) expect(service.getExperiment(experiment.id).status).toBe("completed");
    for (const { id } of mine) expect((await finished(id)).verdict).toBe("pass");
  });
  test("a prompt run never passes, because the agent did not run", async () => {
    run("one"); const { experiment, finished: done } = service.enqueue(prepared(dataset(1), { origin: "promptRun" }));
    await done;
    expect(service.getExperiment(experiment.id)).toMatchObject({ verdict: "inconclusive", summary: { pass: 1 } });
  });
  test("a clear ends the queue without writing anything back", async () => {
    run("one"); const revision = dataset(1), waiting = [1, 2, 3].map(() => service.enqueue(prepared(revision, { origin: "promptRun" })));
    service.reset(); clearAll();
    await Promise.all(waiting.map(item => item.finished)); await Bun.sleep(20);
    expect(sql().query("SELECT count(*) n FROM evaluation_experiments").get()).toEqual({ n: 0 });
  });
  test("the gate is the one the dataset had when the experiment started", async () => {
    run("one"); const gate: GatePolicy = { minPassRate: .5, mustPassTags: [] };
    const { datasetId } = store.createDataset("Gated", [], { gate });
    const revision = service.updateDataset(datasetId, { expectedVersion: 1, cases: [{ name: "Case", input: "Question", rules: [passing] }] });
    const { id } = service.start({ datasetId, name: "Run", assignments: revision.cases.map(({ id: caseId }) => ({ caseId, runId: "one" })) });
    sql().query("UPDATE evaluation_datasets SET gate=NULL").run();
    expect((await finished(id)).gate).toEqual(gate);
    expect((await api(`/experiments/${id}/report`)).body.gate).toMatchObject({ pass: true, decision: "passes" });
  });
});

describe("keeping 200 experiments", () => {
  function fill(first: Experiment, name: (index: number) => string, changes: (index: number) => Partial<Experiment> = () => ({})) {
    const have = (sql().query("SELECT count(*) n FROM evaluation_experiments").get() as { n: number }).n;
    for (let index = have; index < L.MAX_EXPERIMENTS; index++) {
      const value = { ...first, id: name(index), createdAt: first.createdAt + index, ...changes(index) }, { results: _, ...summary } = value;
      sql().query("INSERT INTO evaluation_experiments VALUES(?,'completed','t',1,?,?,?,1)").run(value.id, JSON.stringify(value), JSON.stringify(summary), value.createdAt);
    }
  }
  const ids = () => new Set((sql().query("SELECT id FROM evaluation_experiments").all() as Array<{ id: string }>).map(row => row.id));
  async function seed() {
    run("one"); const revision = dataset(1), draft = { datasetId: revision.datasetId, name: "Run", assignments: [{ caseId: revision.cases[0].id, runId: "one" }] };
    return { revision, draft, first: await finished(service.start(draft).id) };
  }
  test("the approved baseline and its newest regrade stay", async () => {
    const { revision, draft, first } = await seed();
    sql().query("INSERT INTO evaluation_baselines VALUES('b',?,?,?,?,'',0,1,NULL)").run(revision.datasetId, revision.version, revision.hash, first.id);
    fill(first, index => `e${index}`, index => index <= 2 ? { derivedFrom: { experimentId: first.id, mode: "rules", removedCases: [] } } as Partial<Experiment> : {});
    await finished(service.start(draft).id);
    const left = ids();
    expect(left.size).toBe(L.MAX_EXPERIMENTS);
    expect(left.has(first.id) && left.has("e2")).toBe(true);
    expect(left.has("e1")).toBe(false);
  });
  test("the passes of a batch leave together", async () => {
    const { draft, first } = await seed();
    sql().query("DELETE FROM evaluation_experiments").run();
    fill(first, index => `e${index}`, index => index < 3 ? { batch: { id: "old", pass: index + 1, passes: 3, minPassing: 3 } } as Partial<Experiment> : {});
    await finished(service.start(draft).id);
    const left = ids();
    for (const id of ["e0", "e1", "e2"]) expect(left.has(id)).toBe(false);
    expect(left.has("e3")).toBe(true);
  });
});

test("a saved result from an unknown check version decides nothing", async () => {
  run("one"); const revision = dataset(1);
  const { id } = await finished(service.start({ datasetId: revision.datasetId, name: "Run", assignments: [{ caseId: revision.cases[0].id, runId: "one" }] }).id);
  const saved = service.getExperiment(id); saved.results[0].checks[0].evaluatorVersion = "code:99";
  sql().query("UPDATE evaluation_experiments SET data=? WHERE id=?").run(JSON.stringify(saved), id);
  expect((await api(`/experiments/${id}/report`)).body.gate).toMatchObject({ pass: false, decision: "noDecision" });
  expect((await command(id)).code).toBe(2);
}, 20_000);
