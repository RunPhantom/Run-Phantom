import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import type { DatasetRevision, Rule } from "../src/evaluations/protocol";
import type { MonitorPreview, MonitorRequest } from "../src/evaluations/monitor-protocol";
import { monitorSample, parseMonitorRequest } from "../src/evaluations/monitor";

const directory = mkdtempSync(join(tmpdir(), "rp-monitor-"));
const previous = process.env.RUNPHANTOM_DB_PATH;
const db = () => getDrizzleDb().$client;
let service: EvaluationService, server: Server, url: string, judgeCalls = 0;
const input = "Private order\nPlease refund";
const output = "Private captured answer";
const equals: Rule = { kind: "output", operation: "equals", value: output };
const rubric: Rule = { kind: "rubric", provider: "openai", model: "local-fixture", rubric: "Private rubric", threshold: .8 };

beforeAll(async () => {
  closeDb(); process.env.RUNPHANTOM_DB_PATH = join(directory, "test.db");
  service = createEvaluationService({ judge: async () => { judgeCalls++; throw new Error("Unexpected model grading"); } });
  const app = express();
  app.use(express.json());
  app.use("/api/evaluations", createEvaluationRouter(service));
  server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/evaluations/monitor";
});
beforeEach(() => { clearAll(); judgeCalls = 0; });
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  service.close(); closeDb();
  if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
  rmSync(directory, { recursive: true, force: true });
});

function capture(id: string, prompt: string | null = input, answer: string | null = output, status = "OK", metadata: string | null = null) {
  db().query("INSERT INTO runs(id,name,started_at,last_updated_at,metadata) VALUES(?, 'Private run',1,10,?)").run(id, metadata);
  db().query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES(?,'root','agent','AGENT_ROOT',?,?,?,1,10,'{}')").run(id, status, prompt, answer);
}
/** Without a recorded model call, no check can tell that a tool did not run. */
function reply(...ids: string[]) {
  const add = db().query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES(?,'reply','root','chat','LLM_GENERATION','OK',4,5,?)");
  for (const id of ids) add.run(id, JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Let me check."}]}]' }));
}
function dataset(rules: Rule[] = [equals], prompts = [input]) {
  const created = service.createDataset({ name: "Private dataset" });
  return service.updateDataset(created.datasetId, { expectedVersion: 1, cases: prompts.map(prompt => ({ name: "Private case", input: prompt, rules })) });
}
function request(revision: DatasetRevision, ...runIds: string[]): MonitorRequest {
  return { datasetId: revision.datasetId, version: revision.version, runIds, samplePercent: 100 };
}
const post = (body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function preview(body: MonitorRequest): Promise<MonitorPreview> {
  const response = await post(body);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response.json() as Promise<MonitorPreview>;
}

test("the read-only route scores the requested frozen version and links the first deterministic failure without returning payloads", async () => {
  const revision = dataset([equals, { kind: "tools", operation: "forbidden", names: ["refund"] }]);
  capture("failed"); capture("ok", input.replace("\n", "\r\n")); capture("other", input + " "); reply("ok", "failed", "other");
  db().run("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,start_time_ms,end_time_ms,attributes) VALUES('failed','tool-span','root','refund','TOOL_CALL','OK','{}',2,3,'{}')");
  service.updateDataset(revision.datasetId, { expectedVersion: revision.version, cases: [{ name: "Edited", input, rules: [{ ...equals, value: "changed" }] }] });
  const before = db().query("SELECT total_changes() AS changes").get();
  db().run("PRAGMA query_only=ON");
  try {
    const result = await preview(request(revision, "ok", "failed", "other"));
    expect(result.rows.map(row => row.runId)).toEqual(["ok", "failed", "other"]);
    expect(result.rows[0]).toMatchObject({ caseId: revision.cases[0].id, status: "pass", sourceSpanId: "root", checked: 2, total: 2 });
    expect(result.rows[1]).toMatchObject({ caseId: revision.cases[0].id, status: "fail", sourceSpanId: "tool-span", checked: 2, total: 2 });
    expect(result.rows[2]).toMatchObject({ caseId: null, status: "unmatched", checked: 0 });
    expect(JSON.stringify(result)).not.toContain("Private");
    expect(await preview(request(revision, "ok", "failed", "other"))).toEqual(result);
  } finally { db().run("PRAGMA query_only=OFF"); }
  expect(db().query("SELECT total_changes() AS changes").get()).toEqual(before);
  expect(db().query("SELECT id FROM evaluation_experiments").all()).toEqual([]);
  expect(judgeCalls).toBe(0);
});

test("monitor never invokes a provider or converts partial checks, ambiguous input, or missing measurements to a pass", async () => {
  capture("ok"); capture("wrong", input, "Private contradiction"); capture("error", input, output, "ERROR");
  const mixed = await preview(request(dataset([equals, rubric]), "ok", "wrong"));
  expect(mixed.rows[0]).toMatchObject({ status: "inconclusive", checked: 1, total: 2 });
  expect(mixed.rows[1]).toMatchObject({ status: "fail", checked: 1, total: 2 });
  expect(JSON.stringify(mixed)).not.toContain("Private");
  expect((await preview(request(dataset([rubric]), "ok"))).rows[0]).toMatchObject({ status: "inconclusive", checked: 0, total: 1 });
  expect((await preview(request(dataset([equals, { kind: "budget", metric: "costUsd", max: 1 }]), "ok"))).rows[0].status).toBe("inconclusive");
  expect((await preview(request(dataset([equals], [input, input.replace("\n", "\r\n")]), "ok"))).rows[0])
    .toMatchObject({ status: "inconclusive", caseId: null, checked: 0 });
  expect((await preview(request(dataset([equals]), "error"))).rows[0].status).toBe("inconclusive");
  expect((await preview(request(dataset([{ kind: "errors", max: 0 }]), "error"))).rows[0].status).toBe("fail");
  expect(judgeCalls).toBe(0);
});

test("selection is explicit, bounded and validated before acquisition", async () => {
  const valid = request(dataset(), "one");
  for (const change of [
    { version: undefined }, { version: 0 }, { datasetId: "" }, { samplePercent: 1 }, { samplePercent: "50" },
    { runIds: [] }, { runIds: ["x", "x"] }, { runIds: [null] }, { runIds: ["[REDACTED]"] }, { allowModelJudges: true },
  ]) expect((await post({ ...valid, ...change })).status).toBe(400);
  expect((await post({ ...valid, runIds: Array.from({ length: 9 }, (_, i) => "run-" + i) })).status).toBe(413);
  expect((await post({ ...valid, version: 42 })).status).toBe(404);
  const empty = service.createDataset({ name: "No cases" });
  expect((await post(request(empty, "one"))).status).toBe(409);
  db().query("UPDATE evaluation_revisions SET hash='stale' WHERE dataset_id=? AND version=?").run(valid.datasetId, valid.version);
  expect((await post(valid)).status).toBe(409);
});

test("the reproducible cohort stays nested and the server intersects identities with the newest hundred runs", async () => {
  const ids = Array.from({ length: 16 }, (_, index) => index);
  for (const [percent, expected] of [[10, [2, 7, 14]], [25, [2, 3, 7, 13, 14]], [50, [0, 2, 3, 7, 8, 13, 14]], [100, ids]] as const) {
    expect(ids.filter(id => monitorSample("fixed", "run-" + id, percent))).toEqual(expected);
  }
  const revision = dataset();
  for (let index = 0; index < 105; index++) capture("run-" + index);
  const selected = request(revision, "run-104", "run-4", "run-5", "missing");
  const recent = await preview(selected);
  expect(recent.rows.map(row => row.status)).toEqual(["pass", "inconclusive", "pass", "inconclusive"]);
  const runIds = Array.from({ length: 8 }, (_, index) => "run-" + (index + 60));
  const first = await preview({ ...selected, samplePercent: 25, runIds });
  const next = await preview({ ...selected, samplePercent: 25, runIds: [...runIds].reverse() });
  expect(first.rows).toEqual(next.rows.reverse());
  for (const row of first.rows) {
    const included = monitorSample(revision.datasetId, row.runId, 25);
    expect(row.status).toBe(included ? "pass" : "sampled_out");
    expect(row.checked).toBe(Number(included));
    if (!included) expect(row).toMatchObject({ caseId: null, sourceSpanId: null, total: 0 });
  }
});

test("live, failed replay, demonstration, incomplete and partial hook captures stay unresolved without displacing usable runs", async () => {
  capture("live", input, output, "UNSET"); capture("demo_fixture");
  capture("sample", input, output, "OK", '{"demo":true,"default":true}');
  capture("cancelled", input, output, "ERROR", '{"replay":{"error":{"code":"replay_cancelled"}}}');
  capture("missing", null); capture("incomplete"); capture("hook"); capture("ok");
  db().run("UPDATE spans SET end_time_ms=NULL WHERE run_id='incomplete'");
  const hook = JSON.stringify({ captureContract: "runphantom.codex-hook.observation/v1", source: "codex_hook",
    entityKind: "session", coverage: "partial", producerVerified: false, runtimeVerified: false, reportedPhase: "unknown" });
  db().query("UPDATE spans SET attributes=? WHERE run_id='hook'").run(hook);
  const result = await preview(request(dataset(), "live", "demo_fixture", "sample", "cancelled", "missing", "incomplete", "hook", "ok"));
  for (const row of result.rows.slice(0, -1)) expect(row).toMatchObject({ status: "inconclusive", checked: 0, caseId: null });
  expect(result.rows.at(-1)?.status).toBe("pass");
});

test("malformed or oversized evidence stays bounded per capture without exposing prompts or guessing outcomes", async () => {
  capture("malformed", input, output, "OK", "{");
  capture("huge-meta", input, output, "OK", JSON.stringify({ value: "x".repeat(16384) }));
  capture("duplicate-meta", input, output, "OK", '{"demo":true,"demo":false,"default":true}');
  capture("redacted", input, "[REDACTED]"); capture("huge", input, "x".repeat(256 * 1024 + 1));
  capture("many"); capture("orphan"); capture("ok");
  const append = db().query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES(?,?,?,'step','INTERNAL','OK',2,3,'{}')");
  for (let i = 0; i < 256; i++) append.run("many", "span-" + i, "root");
  append.run("orphan", "child", "absent");
  const result = await preview(request(dataset(), "malformed", "huge-meta", "duplicate-meta", "redacted", "huge", "many", "orphan", "ok"));
  for (const row of result.rows.slice(0, -1)) {
    // A withheld response still leaves an input to match, so its own check reports the gap.
    expect(row).toMatchObject(row.runId === "redacted"
      ? { status: "inconclusive", checked: 1, reason: "Check 1 lacks enough recorded evidence." }
      : { status: "inconclusive", checked: 0 });
  }
  expect(result.rows.at(-1)?.status).toBe("pass");
  expect(JSON.stringify(result)).not.toContain("Private");
});

test("a matching error policy links to the failing child and ambiguous structured evidence never proves a pass", async () => {
  capture("failed"); capture("duplicate", input, '{"id":"other","\\u0069d":"paid"}');
  db().run("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES('failed','bad-child','root','bad-step','INTERNAL','ERROR',2,3,'{}')");
  const result = await preview(request(dataset([{ kind: "errors", max: 0 }]), "failed"));
  expect(result.rows[0]).toMatchObject({ status: "fail", sourceSpanId: "bad-child" });
  const json = await preview(request(dataset([{ kind: "jsonPath", path: "id", equals: "paid" }]), "duplicate"));
  expect(json.rows[0].status).toBe("inconclusive");
});

test("a malformed internal request cannot execute a run ID getter", () => {
  let called = false;
  const runIds = Object.defineProperty([], "0", { get() { called = true; return "private"; } });
  expect(() => parseMonitorRequest({ datasetId: "id", version: 1, runIds, samplePercent: 100 })).toThrow();
  expect(called).toBe(false);
});

test("a complete-looking root cannot certify an unknown child or conflicting tool attributes", async () => {
  capture("bad-status"); capture("bad-name"); capture("bad-args"); capture("bad-usage"); capture("control");
  const add = db().query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,start_time_ms,end_time_ms,attributes) VALUES(?,'child','root','lookup',?,?,?,2,3,?)");
  add.run("bad-status", "INTERNAL", "UNKNOWN", null, "{}");
  add.run("bad-name", "TOOL_CALL", "OK", "{}", '{"ai.toolCall.name":"refund","ai.toolCall.\\u006eame":"lookup"}');
  add.run("bad-args", "TOOL_CALL", "OK", null, JSON.stringify({ "ai.toolCall.name": "lookup", "ai.toolCall.args": '{"id":"a","id":"b"}' }));
  add.run("bad-usage", "LLM_GENERATION", "OK", null, '{"gen_ai.usage.cost_usd":9,"gen_ai.usage.cost_usd":0}');
  const result = await preview(request(dataset([equals]), "bad-status", "bad-name", "bad-args", "bad-usage", "control"));
  expect(result.rows.map(row => row.status)).toEqual(["inconclusive", "inconclusive", "inconclusive", "inconclusive", "pass"]);
});

test("dot path identities cannot change a monitor evidence link", async () => {
  capture("dot");
  db().run("UPDATE spans SET id='..' WHERE run_id='dot'");
  const revision = dataset();
  expect((await preview(request(revision, "dot"))).rows[0]).toMatchObject({ status: "pass", sourceSpanId: null });
  expect((await post(request(revision, ".."))).status).toBe(400);
});

test("conflicting tool identities and oversized aggregate payloads cannot establish absence", async () => {
  capture("conflict"); capture("oversized-total"); capture("normal"); reply("conflict", "oversized-total", "normal");
  const add = db().query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,start_time_ms,end_time_ms,attributes) VALUES(?,?,'root','lookup',?,'OK',?,2,3,?)");
  add.run("conflict", "tool", "TOOL_CALL", "{}", '{"ai.toolCall.name":"lookup","tool.name":"refund"}');
  for (let i = 0; i < 5; i++) add.run("oversized-total", "s-" + i, "INTERNAL", "x".repeat(55 * 1024), "{}");
  const revision = dataset([{ kind: "tools", operation: "forbidden", names: ["refund"] }]);
  const result = await preview(request(revision, "conflict", "oversized-total", "normal"));
  expect(result.rows.map(row => row.status)).toEqual(["inconclusive", "inconclusive", "pass"]);
});

test("a crashed run without a response still fails the checks its trace can prove", async () => {
  capture("crash", input, null, "ERROR");
  db().run("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,start_time_ms,end_time_ms,attributes) VALUES('crash','bad-tool','root','delete_account','TOOL_CALL','ERROR','{}',2,3,'{}')");
  const errors: Rule = { kind: "errors", max: 0 }, forbidden: Rule = { kind: "tools", operation: "forbidden", names: ["delete_account"] };
  for (const rule of [errors, forbidden, { kind: "budget", metric: "toolCalls", max: 0 }, { kind: "budget", metric: "durationMs", max: 5 }] as Rule[]) {
    const revision = dataset([rule]);
    expect((await preview(request(revision, "crash"))).rows[0]).toMatchObject({ status: "fail", caseId: revision.cases[0].id, checked: 1, total: 1 });
  }
  expect((await preview(request(dataset([equals, errors]), "crash"))).rows[0])
    .toMatchObject({ status: "fail", reason: "Check 2 failed.", sourceSpanId: "bad-tool", checked: 2, total: 2 });
  expect((await preview(request(dataset([forbidden]), "crash"))).rows[0].sourceSpanId).toBe("bad-tool");
});

test("missing, private or ambiguous responses never pass, even when every other check does", async () => {
  capture("silent", input, null); capture("private", input, "Authorization: Bearer abcdefghijklmnopqrstuvwxyz");
  capture("ambiguous", input, '{"id":"other","\\u0069d":"paid"}'); capture("answered");
  const ids = ["silent", "private", "ambiguous", "answered"];
  const statuses = async (...rules: Rule[]) => (await preview(request(dataset(rules), ...ids))).rows.map(row => row.status);
  expect(await statuses({ kind: "errors", max: 0 })).toEqual(["inconclusive", "inconclusive", "inconclusive", "pass"]);
  expect(await statuses({ kind: "jsonPath", path: "id", equals: "other" })).toEqual(["inconclusive", "inconclusive", "inconclusive", "fail"]);
  reply(...ids);
  expect(await statuses({ kind: "tools", operation: "required", names: ["lookup"] })).toEqual(["fail", "fail", "fail", "fail"]);
});

test("a trace without a model call leaves tool checks open and still passes the other checks", async () => {
  capture("root-only");
  const forbidden: Rule = { kind: "tools", operation: "forbidden", names: ["refund"] };
  expect((await preview(request(dataset([equals, forbidden]), "root-only"))).rows[0]).toMatchObject({ status: "inconclusive", reason: "Check 2 lacks enough recorded evidence." });
  expect((await preview(request(dataset([equals]), "root-only"))).rows[0].status).toBe("pass");
});
