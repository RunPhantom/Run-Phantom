import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import type { DatasetRevision } from "../src/evaluations/protocol";
import { previewCandidates } from "../src/evaluations/candidates";
import { candidateChoices, judgePlan } from "../app/src/components/evaluations/candidate-model";

let directory: string, oldDb: string | undefined, service: EvaluationService;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-candidates-"));
  oldDb = process.env.RUNPHANTOM_DB_PATH;
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "candidates.db");
  service = createEvaluationService();
});
beforeEach(() => clearAll());
afterAll(() => {
  service.close();
  closeDb();
  if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH;
  else process.env.RUNPHANTOM_DB_PATH = oldDb;
  rmSync(directory, { recursive: true, force: true });
});

function run(id: string, input: string | null, output: string | null = "private answer", updatedAt = 10) {
  const db = getDrizzleDb().$client;
  db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'private title',1,?)").run(id, updatedAt);
  db.query(`INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes)
    VALUES(?,'root','agent','AGENT_ROOT','OK',?,?,1,10,'{}')`).run(id, input, output);
  return id;
}

function dataset(...inputs: (string | {sourceRunId: string})[]): DatasetRevision {
  const created = service.createDataset({ name: "Candidate selection" });
  return service.updateDataset(created.datasetId, { expectedVersion: created.version,
    cases: inputs.map((input, index) => ({ name: "Case " + index, ...(typeof input === "string" ? { input } : input), rules: [{ kind: "json" }] })) });
}

test("candidate preview preserves exact input semantics and withholds unrelated data", async () => {
  const source = run("source", "exact\nquestion");
  run("matching", "exact\r\nquestion", "汉字\n");
  run("near", "exact\nquestion ");
  run("unrelated", "private question");
  run("missing", null);
  run("secret", '{"password":"private"}');
  run("multimodal", JSON.stringify([{ role: "user", content: [{ type: "image", image: "photo" }] }]));
  run("empty", "");
  const frozen = dataset({ sourceRunId: source }, "", "exact\r\nquestion");
  const app = express().use("/evaluations", createEvaluationRouter(service));
  const path = "/evaluations/datasets/" + frozen.datasetId + "/candidates";
  for (const suffix of ["", "?version=-1", "?version=0", "?version=1&version=2"]) {
    await request(app).get(path + suffix).expect(400);
  }
  await request(app).get(path + "?version=3").expect(404);
  service.updateDataset(frozen.datasetId, { expectedVersion: 2, cases: [] });
  const response = await request(app).get(path + "?version=2").expect(200).expect("Cache-Control", "no-store");
  expect(response.body).toMatchObject({ datasetId: frozen.datasetId, version: 2, hash: frozen.hash, inspected: 8, unavailable: 3, hasMore: false });
  expect(response.body.matches).toMatchObject([
    { runId: "empty", updatedAt: 10, caseIndexes: [1], responseBytes: Buffer.byteLength("private answer") },
    { runId: "matching", updatedAt: 10, caseIndexes: [0,2], responseBytes: Buffer.byteLength("汉字\\n") },
    { runId: "source", updatedAt: 10, caseIndexes: [0,2], responseBytes: Buffer.byteLength("private answer") },
  ]);
  expect(response.text).not.toMatch(/private|photo|password|unrelated|exact|near/);
  expect(response.body.matches[0]).not.toHaveProperty("input");
  expect(service.start({ datasetId: frozen.datasetId, version: frozen.version, name: "CRLF",
    assignments: frozen.cases.map((item, index) => ({ caseId: item.id, runId: index === 1 ? "empty" : "matching" })) })
    .results.map(result => result.inputMatch)).toEqual(["match", "match", "match"]);
  service.reset();
});

test("sample-only inputs never produce an automatic candidate, including metadata-only demos", () => {
  const revision = dataset("same");
  run("demo_only", "same");
  const read = () => previewCandidates(revision.datasetId, revision.version);
  expect(read().matches).toEqual([]);
  run("other", "same");
  const db = getDrizzleDb().$client;
  db.query("UPDATE runs SET metadata = ? WHERE id = 'other'").run(JSON.stringify({ demo: true, default: true }));
  expect(read()).toMatchObject({ inspected: 2, samples: 2, matches: [] });
  run("large", "same");
  db.query("UPDATE runs SET metadata = ? WHERE id = 'large'").run(JSON.stringify({ padding: "x".repeat(30000), demo: true, default: true }));
  expect(read()).toMatchObject({ unavailable: 1, matches: [] });
  run("real", "same");
  const choices = candidateChoices(revision, read(), new Map([["real", 10]]));
  expect(choices[0].suggestion?.runId).toBe("real");
});

test("one new match is eligible, duplicate inputs, stale selections and incomplete responses require review", () => {
  run("source", "checkout");
  run("fresh", "checkout");
  run("incomplete", "cancel", null);
  run("omitted", null);
  const revision = dataset({ sourceRunId: "source" }, "cancel", { sourceRunId: "omitted" });
  const read = () => previewCandidates(revision.datasetId, revision.version);
  const roster = new Map([["source", 10], ["fresh", 10], ["incomplete", 10], ["second", 10]]);
  const choose = (preview = read()) => candidateChoices(revision, preview, roster);
  expect(choose()[0].suggestion?.runId).toBe("fresh");
  expect(choose()[1].suggestion).toBeUndefined();
  expect(choose()[1].alternatives).toHaveLength(1);
  expect(choose()[2].suggestion).toBeUndefined();
  expect(choose({ ...read(), hash: "changed" })[0].suggestion).toBeUndefined();
  roster.set("fresh", 20);
  expect(choose()[0].suggestion).toBeUndefined();
  roster.delete("fresh");
  expect(choose()[0].suggestion).toBeUndefined();
  run("second", "checkout");
  expect(choose()[0].suggestion).toBeUndefined();
  roster.set("fresh", 10);
  expect(choose()[0].alternatives).toHaveLength(2);
  expect(choose()[0].suggestion).toBeUndefined();
});

test("candidate scan has a deterministic recent window and rejects oversized traces without exposing partial matches", () => {
  const revision = dataset("target");
  run("too-old", "target", "A", 1);
  for (let i = 0; i < 62; i++) run("other-" + i, "different", "B", 100 + i);
  run("too-big", "target", "C", 200);
  const db = getDrizzleDb().$client;
  db.exec(`WITH RECURSIVE indexes(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM indexes WHERE n < 2048)
    INSERT INTO spans(run_id,id,name) SELECT 'too-big', 'span-' || n, 'large' FROM indexes;`);
  run("latest", "target", "D", 300);
  const result = previewCandidates(revision.datasetId, revision.version);
  expect(result).toMatchObject({ inspected: 64, unavailable: 1, hasMore: true });
  expect(result.matches.map(run => run.runId)).toEqual(["latest"]);
});

test("candidate scans charge an aggregate payload budget across otherwise eligible traces", () => {
  const revision = dataset("target");
  const db = getDrizzleDb().$client;
  const insert = db.query("INSERT INTO spans(run_id,id,name,status,start_time_ms,end_time_ms,attributes) VALUES (?,?, 'work', 'OK', 1, 2, ?)");
  for (const id of ["earlier", "later"]) {
    run(id, "target");
    const padding = "{}" + " ".repeat(62 * 1024);
    for (let index = 0; index < 34; index++) insert.run(id, "step-" + index, padding);
  }
  const result = previewCandidates(revision.datasetId, revision.version);
  expect(result).toMatchObject({ inspected: 2, unavailable: 1 });
  expect(result.matches.map(match => match.runId)).toEqual(["later"]);
});

test("stale runs and same-timestamp edits are rejected before model dispatch or experiment insertion", async () => {
  const id = run("selected", "refund", "approved");
  const created = service.createDataset({ name: "Approval" });
  const revision = service.updateDataset(created.datasetId, { expectedVersion: created.version, cases: [{
    name: "Case", input: "refund", rules: [{ kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Accurate?", threshold: 1 }],
  }] });
  const selected = previewCandidates(revision.datasetId, revision.version).matches[0];
  const draft = { datasetId: revision.datasetId, version: revision.version, name: "Review", allowModelJudges: true };
  const assignment = { caseId: revision.cases[0].id, runId: id, expectedUpdatedAt: selected.updatedAt, expectedSnapshotTag: selected.snapshotTag };
  let calls = 0;
  const isolated = createEvaluationService({ judge: async () => { calls++; throw Error("Unexpected provider dispatch"); } });
  const app = express().use(express.json()).use("/evaluations", createEvaluationRouter(isolated));
  try {
    expect(selected.snapshotTag).toMatch(/^[a-f0-9]{64}$/);
    const captured = await request(app).get("/evaluations/runs/selected/snapshot").expect(200);
    expect(captured.body.snapshotTag).toBe(selected.snapshotTag);
    for (const malformed of [{ expectedUpdatedAt: "10" }, { expectedUpdatedAt: null }, { expectedUpdatedAt: 1.01 }, { expectedSnapshotTag: 5 }, { expectedSnapshotTag: "" }]) {
      await request(app).post("/evaluations/experiments").send({ ...draft, assignments: [{ ...assignment, ...malformed }] }).expect(400);
    }
    const db = getDrizzleDb().$client;
    db.query("UPDATE runs SET last_updated_at = 12 WHERE id = ?").run(id);
    await request(app).post("/evaluations/experiments").send({ ...draft, assignments: [assignment] }).expect(409);
    db.query("UPDATE runs SET last_updated_at = 10 WHERE id = ?").run(id);
    db.query("UPDATE spans SET output_payload = 'declined' WHERE run_id = ?").run(id);
    await request(app).post("/evaluations/experiments").send({ ...draft, assignments: [assignment] }).expect(409);
    expect(previewCandidates(revision.datasetId, revision.version).matches[0].snapshotTag).not.toBe(selected.snapshotTag);
    const listed = await request(app).get("/evaluations/experiments").expect(200);
    expect(listed.body).toEqual([]);
    expect(calls).toBe(0);
  } finally { isolated.close(); }
});

test("offline judge preview groups provider and model, preserves unknown estimates and honors reasoning ceilings", () => {
  const revision = dataset("answer", "second");
  const basic = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Was this accurate?", threshold: .5 } as const;
  revision.cases[0].rules = [basic, basic, { ...basic, model: "gpt-5-nano" }];
  revision.cases[1].rules = [{ ...basic, model: "unpriced" }, { ...basic, provider: "anthropic", model: "claude-sonnet-4-6" }];
  const plan = judgePlan(revision, [11, 17]);
  expect(plan.calls).toBe(5);
  expect(plan.totalUsd).toBeNull();
  expect(plan.groups).toHaveLength(4);
  expect(plan.groups[0]).toMatchObject({ provider: "openai", model: "gpt-4.1-mini", calls: 2 });
  expect(plan.groups[0].costUsd).toBeGreaterThan(0);
  expect(plan.groups[1].costUsd).toBeGreaterThan(0.0004 * 4.096);
  expect(plan.groups[2].costUsd).toBeNull();
  expect(plan.groups[3].costUsd).toBeGreaterThan(0);
  revision.cases[1].rules = [{ kind: "json" }];
  expect(judgePlan(revision, [null, 11]).totalUsd).toBeNull();
  expect(judgePlan(revision, [-1, 11]).totalUsd).toBeNull();
  expect(judgePlan(revision, [0, 11]).totalUsd).toBeGreaterThan(0);
  expect(judgePlan(revision, [11, 11]).totalUsd).toBeGreaterThan(0);
  expect(judgePlan(revision, [9999, 11]).totalUsd!).toBeGreaterThan(judgePlan(revision, [11, 11]).totalUsd!);
});
