import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { clearAll, closeDb, deleteRun, getDrizzleDb } from "../src/db";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import type { DatasetRevision } from "../src/evaluations/protocol";
import { previewCandidates } from "../src/evaluations/candidates";
import { judgeOutputLimit, judgePrompt } from "../src/evaluations/judge-request";
import { worstCaseMicrousd } from "../src/evaluations/spend";
import { ceilMicrousd } from "../src/prompts/spend-ledger";
import { candidateChoices, judgePlan, registeredRunIds, selectionStatus, verifiedCaptures, type Selection } from "../app/src/components/evaluations/candidate-model";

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
  db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'private title',?,?)").run(id, updatedAt - 9, updatedAt);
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
  run("real", "same", "private answer", 20);
  const choices = candidateChoices(revision, read(), new Map([["real", 20]]));
  expect(choices[0].suggestion?.runId).toBe("real");
});

test("one new match is eligible, duplicate inputs, stale selections and incomplete responses require review", () => {
  run("source", "checkout");
  run("fresh", "checkout", "private answer", 20);
  run("incomplete", "cancel", null);
  run("omitted", null);
  const revision = dataset({ sourceRunId: "source" }, "cancel", { sourceRunId: "omitted" });
  const read = () => previewCandidates(revision.datasetId, revision.version);
  const roster = new Map([["source", 10], ["fresh", 20], ["incomplete", 10], ["second", 20]]);
  const choose = (preview = read()) => candidateChoices(revision, preview, roster);
  expect(choose()[0].suggestion?.runId).toBe("fresh");
  expect(choose()[1].suggestion).toBeUndefined();
  expect(choose()[1].alternatives).toHaveLength(1);
  expect(choose()[2].suggestion).toBeUndefined();
  expect(choose({ ...read(), hash: "changed" })[0].suggestion).toBeUndefined();
  roster.set("fresh", 30);
  expect(choose()[0].suggestion).toBeUndefined();
  roster.delete("fresh");
  expect(choose()[0].suggestion).toBeUndefined();
  run("second", "checkout", "private answer", 20);
  expect(choose()[0].suggestion).toBeUndefined();
  roster.set("fresh", 20);
  expect(choose()[0].alternatives).toHaveLength(2);
  expect(choose()[0].suggestion).toBeUndefined();
});

/** What Fill would assign for each case, using the same roster the dialog builds from the run list. */
function suggested(revision: DatasetRevision) {
  const roster = new Map((getDrizzleDb().$client.query("SELECT id, last_updated_at updated FROM runs").all() as { id: string; updated: number }[]).map(row => [row.id, row.updated]));
  return candidateChoices(revision, previewCandidates(revision.datasetId, revision.version), roster);
}

test("one case's source run is never suggested as the candidate for another case", () => {
  const revision = dataset({ sourceRunId: run("source-a", "refund please", "approved", 10) }, { sourceRunId: run("source-b", "refund please", "approved", 30) }, "refund please");
  const before = suggested(revision);
  expect(before.map(choice => choice.suggestion)).toEqual([undefined, undefined, undefined]);
  expect(before.map(choice => choice.alternatives)).toEqual([[], [], []]);
  // Both stay listed as matches, so a baseline can still be checked by hand.
  expect(before[0].matches.map(match => match.runId).sort()).toEqual(["source-a", "source-b"]);
  run("fresh", "refund please", "approved", 50);
  expect(suggested(revision).map(choice => choice.suggestion?.runId)).toEqual(["fresh", "fresh", "fresh"]);
});

test("a run that did not start after the source finished cannot be suggested as its fix", () => {
  run("old-good", "refund please", "approved", 1000);
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" });
  expect(suggested(revision)[0].suggestion).toBeUndefined();
  expect(suggested(revision)[0].alternatives.map(match => match.runId)).toEqual(["old-good"]);
  // A run already in flight when the source finished used the same build.
  const db = getDrizzleDb().$client;
  db.query("UPDATE runs SET last_updated_at = 6000 WHERE id = 'old-good'").run();
  expect(suggested(revision)[0].suggestion).toBeUndefined();
  run("fix", "refund please", "approved", 7000);
  expect(suggested(revision)[0].suggestion?.runId).toBe("fix");
  expect(suggested(revision)[0].alternatives).toHaveLength(2);
  run("second-fix", "refund please", "approved", 8000);
  expect(suggested(revision)[0].suggestion).toBeUndefined();
});

/** The text beside each case, before or after a run is picked for the first one. */
function statuses(revision: DatasetRevision, picked?: string, edit: Partial<Selection> = {}) {
  const rows = getDrizzleDb().$client.query("SELECT id, started_at startedAt, last_updated_at updatedAt FROM runs").all() as { id: string; startedAt: number; updatedAt: number }[];
  const runs = new Map(rows.map(row => [row.id, row]));
  const choices = suggested(revision);
  const selection = picked === undefined ? undefined : { runId: picked, updatedAt: runs.get(picked)!.updatedAt, outputSpanId: "", ...edit };
  return revision.cases.map((item, index) => selectionStatus(item, choices[index], index ? undefined : selection, runs, true));
}
/** A run whose input the scan leaves unread. */
function unread(id: string, updatedAt: number, startedAt = updatedAt - 9) {
  run(id, "refund please", "declined", updatedAt);
  getDrizzleDb().$client.query("UPDATE runs SET started_at = ?, metadata = ? WHERE id = ?").run(startedAt, JSON.stringify({ padding: "x".repeat(9000) }), id);
}

test("earlier runs are never counted or described as exact candidates", () => {
  run("old-1", "refund please", "approved", 1000);
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" });
  expect(statuses(revision)).toEqual(["Only an earlier run matches · choose manually"]);
  run("old-2", "refund please", "approved", 2000);
  expect(statuses(revision)).toEqual(["Only earlier runs match · choose manually"]);
  run("new-1", "refund please", "approved", 7000);
  expect(statuses(revision)).toEqual(["1 exact match"]);
  run("new-2", "refund please", "approved", 8000);
  expect(statuses(revision)).toEqual(["2 exact matches · choose one"]);

  const hint = " · earlier run cannot show a fix", checked = { input: "exact" as const, responseBytes: 8, snapshotTag: "tag" };
  for (const id of ["old-1", "old-2"]) {
    expect(statuses(revision, id)).toEqual(["Exact input" + hint]);
    expect(statuses(revision, id, { outputSpanId: "root" })).toEqual(["Exact input · custom response" + hint]);
    expect(statuses(revision, id, { checked })).toEqual(["Exact input" + hint]);
    expect(statuses(revision, id, { checked: { ...checked, responseBytes: null } })).toEqual(["Check response" + hint]);
    expect(statuses(revision, id, { checked: { ...checked, input: "different" } })).toEqual(["Input differs · grading will be inconclusive"]);
  }
  for (const [id, status] of [["new-1", "Exact input"], ["new-2", "Newest of 2 matching runs"], ["regressed", "Exact input"]]) {
    expect(statuses(revision, id)).toEqual([status]);
    expect(statuses(revision, id, { checked })).toEqual(["Exact input"]);
  }
});

test("a previewed run outside the scanned window still shows that it is earlier", () => {
  run("old", "refund please", "approved", 1000);
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" });
  for (let i = 0; i < 65; i++) run("other-" + i, "different", "B", 6000 + i);
  expect(suggested(revision)[0].matches).toEqual([]);
  expect(statuses(revision, "old")).toEqual(["Preview to verify input"]);
  const checked = { input: "exact" as const, responseBytes: 8, snapshotTag: "tag" };
  expect(statuses(revision, "old", { checked })).toEqual(["Exact input · earlier run cannot show a fix"]);
  expect(statuses(revision, "regressed", { checked })).toEqual(["Exact input"]);
  expect(statuses(revision, "other-1", { checked })).toEqual(["Exact input"]);
});

test("an unread newer run is reported when every readable match is older than the source", () => {
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" }, "something else");
  unread("unread-old", 3000);
  unread("in-flight", 6000, 4000);
  // Neither run could show a fix for the first case. The second case has no source, so either could match it.
  expect(statuses(revision)).toEqual(["Only source runs match", "A recent run could not be checked · choose manually"]);
  run("old-1", "refund please", "approved", 1000);
  expect(statuses(revision)[0]).toBe("Only an earlier run matches · choose manually");
  unread("unread-new", 9000);
  const newer = "A newer run could not be checked · choose manually";
  expect(statuses(revision)[0]).toBe(newer);
  run("old-2", "refund please", "approved", 2000);
  expect(statuses(revision)[0]).toBe(newer);
  deleteRun("old-1");
  deleteRun("old-2");
  expect(statuses(revision)[0]).toBe(newer);
  expect(suggested(revision).map(choice => choice.suggestion)).toEqual([undefined, undefined]);
  run("new-1", "refund please", "approved", 7000);
  expect(statuses(revision)[0]).toBe(newer);
  run("new-2", "refund please", "approved", 8000);
  expect(statuses(revision)[0]).toBe("2 exact matches · choose one · another run could not be checked");
  deleteRun("new-1");
  deleteRun("new-2");
  run("new-3", "refund please", "approved", 10_000);
  expect(statuses(revision)[0]).toBe("1 exact match · another run could not be checked");
  expect(suggested(revision)[0].suggestion?.runId).toBe("new-3");
});

test("an unread source run cannot hide a candidate, because it is never one itself", () => {
  run("source-a", "refund please", "declined", 1000);
  run("source-b", "something else", "declined", 5000);
  const revision = dataset({ sourceRunId: "source-a" }, { sourceRunId: "source-b" });
  getDrizzleDb().$client.query("UPDATE runs SET metadata = ? WHERE id = 'source-b'").run(JSON.stringify({ padding: "x".repeat(9000) }));
  expect(statuses(revision)).toEqual(["Only source runs match", "No recent match"]);
  run("fix", "refund please", "approved", 3000);
  expect(statuses(revision)).toEqual(["1 exact match", "No recent match"]);
});

test("a deleted source falls back to the time its case was saved", () => {
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" });
  deleteRun("regressed");
  run("unknown-age", "refund please", "approved", 7000);
  expect(suggested(revision)[0].suggestion).toBeUndefined();
  expect(suggested(revision)[0].alternatives).toHaveLength(1);
  run("fix", "refund please", "approved", revision.cases[0].sourceCapturedAt! + 60_000);
  expect(suggested(revision)[0].suggestion?.runId).toBe("fix");
});

test("matches for a case whose source was deleted are described as undated, not as earlier", () => {
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" }), saved = revision.cases[0].sourceCapturedAt!;
  deleteRun("regressed");
  run("after-source", "refund please", "approved", 7000);
  expect(suggested(revision)[0]).toMatchObject({ earlier: [], undated: [{ runId: "after-source" }] });
  expect(statuses(revision)).toEqual(["The match may be older than the deleted source · choose manually"]);
  expect(statuses(revision, "after-source")).toEqual(["Exact input · may be older than the source"]);
  run("before-source", "refund please", "approved", 1000);
  expect(statuses(revision)).toEqual(["Matches may be older than the deleted source · choose manually"]);
  // Any unread run could be newer as well, but nothing shows that it is.
  unread("unread", 9000);
  expect(statuses(revision)).toEqual(["A recent run could not be checked · choose manually"]);
  run("fix", "refund please", "approved", saved + 60_000);
  expect(statuses(revision)).toEqual(["1 exact match · another run could not be checked"]);
  expect(statuses(revision, "fix")).toEqual(["Exact input"]);
  // Outside the scan the run list decides, and it does not hold the source either.
  for (let i = 0; i < 65; i++) run("other-" + i, "different", "B", saved + 70_000 + i);
  const checked = { input: "exact" as const, responseBytes: 8, snapshotTag: "tag" };
  expect(statuses(revision, "after-source", { checked })).toEqual(["Exact input · may be older than the source"]);
  expect(statuses(revision, "fix", { checked })).toEqual(["Exact input"]);
});

test("an unread run that was already running when the source finished cannot block a newer match", () => {
  run("regressed", "refund please", "declined", 5000);
  const revision = dataset({ sourceRunId: "regressed" }, "refund please");
  unread("in-flight", 9000, 4000);
  run("fix", "refund please", "approved", 7000);
  // The second case has no source, so the unread run could match it.
  expect(statuses(revision)).toEqual(["1 exact match", "A newer run could not be checked · choose manually"]);
  expect(suggested(revision).map(choice => choice.suggestion?.runId)).toEqual(["fix", undefined]);
  // An unread run from after the source blocks only a match that is not newer still.
  unread("early-fix", 6500);
  expect(statuses(revision)[0]).toBe("1 exact match · another run could not be checked");
  unread("late-fix", 9500);
  expect(statuses(revision)[0]).toBe("A newer run could not be checked · choose manually");
});

test("a newer run that exceeded a scan limit prevents a claim of uniqueness", () => {
  run("older", "refund please", "approved", 100);
  const revision = dataset("refund please");
  expect(suggested(revision)[0].suggestion?.runId).toBe("older");
  run("newest", "refund please", "declined", 200);
  const db = getDrizzleDb().$client;
  db.exec(`WITH RECURSIVE indexes(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM indexes WHERE n < 2100)
    INSERT INTO spans(run_id,id,name,parent_span_id,start_time_ms,end_time_ms) SELECT 'newest', 'span-' || n, 'step', 'root', 2, 3 FROM indexes;`);
  const blocked = suggested(revision)[0];
  expect(blocked.suggestion).toBeUndefined();
  expect(blocked.unchecked).toBe(true);
  expect(blocked.alternatives.map(match => match.runId)).toEqual(["older"]);
  // Once a readable run is the newest, the oversized one no longer hides a later answer.
  run("fresh", "refund please", "approved", 300);
  expect(suggested(revision)[0].alternatives).toHaveLength(2);
  deleteRun("older");
  expect(suggested(revision)[0].suggestion?.runId).toBe("fresh");
});

test("oversized metadata on a newer run blocks a suggestion, while a run without usable input does not", () => {
  run("older", "refund please", "approved", 100);
  const revision = dataset("refund please");
  run("no-input", null, "approved", 200);
  expect(suggested(revision)[0].suggestion?.runId).toBe("older");
  run("withheld", "refund please", "declined", 300);
  getDrizzleDb().$client.query("UPDATE runs SET metadata = ? WHERE id = 'withheld'").run(JSON.stringify({ padding: "x".repeat(9000) }));
  expect(suggested(revision)[0].suggestion).toBeUndefined();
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

test("the judge preview is what the ledger will hold for a call that OpenAI may write to its cache", () => {
  const revision = dataset("answer"), rule = { kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Was this accurate?", threshold: .5 } as const;
  revision.cases[0].rules = [rule];
  const { system, userData } = judgePrompt(rule, revision.cases[0].input!, "");
  const held = worstCaseMicrousd({ target: rule, promptBytes: Buffer.byteLength(system + userData) + 11, maxOutputTokens: judgeOutputLimit(rule) });
  expect(ceilMicrousd(judgePlan(revision, [11]).totalUsd! * 1e6)).toBe(held);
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

test("registered captures revalidate the exact case mapping even outside the recent window", async () => {
  const source = run("source", "checkout", "source");
  const refund = run("registered-refund", "refund", "ok");
  const checkout = run("registered-checkout", "checkout", "ok");
  const frozen = dataset({ sourceRunId: source }, "refund");
  for (let i = 0; i < 65; i++) run("recent-" + i, "unrelated", "ignored", 200 + i);
  expect(previewCandidates(frozen.datasetId, frozen.version).matches).toHaveLength(0);
  const draft = { datasetId: frozen.datasetId, version: frozen.version, datasetHash: frozen.hash,
    assignments: [{ caseId: frozen.cases[1].id, runId: refund }, { caseId: frozen.cases[0].id, runId: checkout }] };
  const ids = registeredRunIds(frozen, draft);
  expect(ids).toEqual([checkout, refund]);
  for (const invalid of [{ datasetId: "old" }, { version: 1 }, { datasetHash: "old" },
    { assignments: [] }, { assignments: [draft.assignments[0], draft.assignments[0]] },
    { assignments: [draft.assignments[0], { caseId: "unknown", runId: checkout }] },
    { assignments: [draft.assignments[0], { ...draft.assignments[1], runId: source }] },
    { assignments: [draft.assignments[0], { ...draft.assignments[1], runId: refund }] }]) {
    expect(registeredRunIds(frozen, { ...draft, ...invalid })).toBeNull();
  }
  const app = express().use(express.json()).use("/evaluations", createEvaluationRouter(service));
  const path = `/evaluations/datasets/${frozen.datasetId}/candidates?version=${frozen.version}`;
  const body = { datasetHash: frozen.hash, runIds: ids };
  for (const invalid of [{}, { ...body, unknown: true }, { ...body, runIds: [] }, { ...body, runIds: [checkout] },
    { ...body, runIds: [checkout, checkout] }, { ...body, runIds: Array(51).fill(refund) }]) {
    await request(app).post(path).send(invalid).expect(400);
  }
  await request(app).post(path).send({ ...body, datasetHash: "old" }).expect(409);
  const response = await request(app).post(path).send(body).expect(200).expect("Cache-Control", "no-store");
  expect(response.text).not.toMatch(/unrelated|ignored|source|recent-/);
  const preview = response.body;
  const eligible = new Map([[checkout, 10], [refund, 10]]);
  const select = () => verifiedCaptures(frozen, ids, preview, eligible);
  expect(Array.from(select()!.values()).map(row => row.runId)).toEqual([checkout, refund]);
  expect(verifiedCaptures(frozen, [refund, checkout], preview, eligible)).toBeNull();
  expect(verifiedCaptures(frozen, ids, { ...preview, hash: "old" }, eligible)).toBeNull();
  eligible.set(checkout, 11);
  expect(select()).toBeNull();
  eligible.delete(checkout);
  expect(select()).toBeNull();
  eligible.set(checkout, 10);
  const db = getDrizzleDb().$client;
  db.query("UPDATE spans SET output_payload = NULL WHERE run_id = ?").run(checkout);
  const incomplete = await request(app).post(path).send(body).expect(200);
  expect(verifiedCaptures(frozen, ids, incomplete.body, eligible)).toBeNull();
  db.query("UPDATE runs SET metadata = ? WHERE id = ?").run(JSON.stringify({ demo: true, default: true }), checkout);
  const sample = await request(app).post(path).send(body).expect(200);
  expect(sample.body.samples).toBe(1);
  expect(verifiedCaptures(frozen, ids, sample.body, eligible)).toBeNull();
  expect((await request(app).get("/evaluations/experiments").expect(200)).body).toEqual([]);
});

test("distinct attributed runs can resolve repeated case inputs without weakening ordinary matching", () => {
  const revision = dataset("same input", "same input");
  const ids = [run("first", "same input"), run("second", "same input")];
  const updated = new Map(ids.map(id => [id, 10]));
  const selected = { datasetHash: revision.hash, runIds: ids };
  const report = previewCandidates(revision.datasetId, revision.version, selected);
  expect(candidateChoices(revision, report, updated).every(row => !row.suggestion)).toBe(true);
  const verified = verifiedCaptures(revision, ids, report, updated);
  expect(verified?.get(revision.cases[0].id)?.runId).toBe("first");
  expect(verified?.get(revision.cases[1].id)?.runId).toBe("second");
  const missing = previewCandidates(revision.datasetId, revision.version, { ...selected, runIds: ["first", "missing"] });
  expect(verifiedCaptures(revision, ids, missing, updated)).toBeNull();
});
