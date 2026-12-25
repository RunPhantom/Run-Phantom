import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { createReviewQueue, deleteReviewItem, insertReviewItem, previewReviewIntake, applyReviewIntake, readReviewItem, reviewCounts } from "../src/review-queues/store";
import { INTAKE_LIMITS as L, REVIEW_LIMITS, type IntakeOptions } from "../src/review-queues/protocol";
import { reviewItemId } from "../src/review-queues/validation";

const directory = mkdtempSync(path.join(tmpdir(), "review-intake-"));
const prior = process.env.RUNPHANTOM_DB_PATH;
const options: IntakeOptions = { scope: "errors", samplePercent: 100, limit: 10 };
let queueId: string;

beforeAll(() => {
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "fixture.db");
});
beforeEach(() => {
  clearAll();
  queueId = createReviewQueue({ name: "Support" }).id;
});
afterAll(() => {
  closeDb();
  if (prior === undefined) delete process.env.RUNPHANTOM_DB_PATH;
  else process.env.RUNPHANTOM_DB_PATH = prior;
  rmSync(directory, { recursive: true, force: true });
});

const db = () => getDrizzleDb().$client;
function source(id: string, status = "ERROR", output: string | null = "Unexpected refund", metadata: string | null = null) {
  db().query("INSERT INTO runs(id,name,started_at,last_updated_at,metadata) VALUES(?,?,1,2,?)").run(id, "Run " + id, metadata);
  db().query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,attributes,start_time_ms,end_time_ms) VALUES(?,'root','agent','AGENT_ROOT',?,'Private input',?,'{}',1,2)").run(id, status, output);
}
function preview(changes: Partial<IntakeOptions> = {}) {
  return previewReviewIntake(queueId, { ...options, ...changes });
}
function selection(changes: Partial<IntakeOptions> = {}) {
  const selected = preview(changes).candidates.map(({ runId, fingerprint }) => ({ runId, fingerprint }));
  return { confirm: true, options: { ...options, ...changes }, selected };
}

test("only terminal, unambiguous, safe local evidence can become a draft", () => {
  source("root-failure");
  source("child-failure", "OK");
  db().run("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,attributes,start_time_ms,end_time_ms) VALUES('child-failure','child','root','lookup','TOOL_CALL','ERROR','{}',1,2)");
  source("success", "OK");
  source("pending", "UNSET");
  source("demo_123");
  source("builtin", "ERROR", "Answer", '{"demo":true,"default":true}');
  source("cancelled", "ERROR", "Answer", '{"replay":{"error":{"code":"replay_cancelled"}}}');
  source("crashed", "ERROR", null);
  source("silent-success", "OK", null);
  source("silent-child-failure", "OK", null);
  db().run("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,attributes,start_time_ms,end_time_ms) VALUES('silent-child-failure','child','root','lookup','TOOL_CALL','ERROR','{}',1,2)");
  source("secret", "ERROR", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz");
  source("oversized", "ERROR", "x".repeat(L.TRACE_BYTES + 1));
  source("still-open");
  db().run("UPDATE spans SET end_time_ms=NULL WHERE run_id='still-open'");
  const result = preview();
  expect(result.scanned).toBe(13);
  expect(result.candidates.map(({ runId, status }) => [runId, status])).toEqual([
    ["crashed", "failed"], ["child-failure", "completed_with_errors"], ["root-failure", "failed"],
  ]);
  expect(result.unavailable).toBeGreaterThanOrEqual(4);
  expect(JSON.stringify(result)).not.toMatch(/Private input|Unexpected refund|Bearer|abcdefghijklmnopqrstuvwxyz/);
  expect(preview({ scope: "finished" }).candidates.map(c => c.runId)).toEqual(["crashed", "success", "child-failure", "root-failure"]);
  expect(reviewCounts(queueId).total).toBe(0);
});

test("partial observations, malformed identities, oversized traces and metadata fail closed per run", () => {
  source("ready");
  source("hook");
  const attributes = JSON.stringify({ captureContract: "runphantom.codex-hook.observation/v1", source: "codex_hook",
    entityKind: "session", coverage: "partial", producerVerified: false, runtimeVerified: false, reportedPhase: "unknown" });
  db().query("UPDATE spans SET attributes=? WHERE run_id='hook'").run(attributes);
  source("x".repeat(129));
  source("bad-json", "ERROR", "Answer", "{");
  source("too-big", "ERROR", "Answer", JSON.stringify({ value: "a".repeat(16384) }));
  source("too-many");
  for (let i = 0; i < L.SPANS; i++) {
    db().query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,attributes,start_time_ms,end_time_ms) VALUES('too-many',?,'root','step','TOOL_CALL','OK','{}',1,2)").run("step-" + i);
  }
  expect(preview()).toMatchObject({ scanned: 6, candidates: [{ runId: "ready" }] });
});

test("stable threshold sampling is nested, bounded, newest-first and restricted to the watched batch", () => {
  for (let i = 0; i < 105; i++) source("capture-" + i);
  const all = preview();
  expect(all).toMatchObject({ scanned: 100, inScope: 100, sampled: 100, deferred: 90, queued: 0, unavailable: 0 });
  expect(all.candidates).toHaveLength(10);
  expect(all.candidates[0]!.runId).toBe("capture-104");
  const ids = Array.from({ length: 8 }, (_, i) => "capture-" + (100 - i));
  const quarter = preview({ runIds: ids, samplePercent: 25 });
  expect(quarter).toEqual(preview({ runIds: ids, samplePercent: 25 }));
  expect(quarter.candidates.map(c => c.runId)).toEqual(ids.filter(id => Number.parseInt(reviewItemId(queueId, id, null).slice(0, 8), 16) < 2 ** 30));
  const half = preview({ runIds: ids, samplePercent: 50 });
  for (const candidate of quarter.candidates) expect(half.candidates.map(c => c.runId)).toContain(candidate.runId);
  expect(preview({ runIds: ["capture-0", "capture-100", "missing"] }).candidates.map(c => c.runId)).toEqual(["capture-100"]);
});

test("confirmation freezes only chosen drafts, never grades, backfills or duplicates a run", () => {
  source("old");
  source("middle");
  source("new");
  const request = selection({ limit: 2 });
  request.selected = [request.selected[1]!];
  const result = applyReviewIntake(queueId, request);
  expect(result.itemIds).toHaveLength(1);
  const item = readReviewItem(queueId, result.itemIds[0]!);
  expect(item).toMatchObject({ state: "draft", approvedAt: null, source: { runId: "middle", output: "Unexpected refund" }, draft: { target: {} } });
  expect(applyReviewIntake(queueId, request)).toEqual({ itemIds: [], alreadyQueued: 1 });
  insertReviewItem(queueId, { runId: "old", outputSpanId: "root" });
  expect(preview()).toMatchObject({ queued: 2, candidates: [{ runId: "new" }] });
  deleteReviewItem(queueId, item.id, item.revision);
  expect(() => applyReviewIntake(queueId, request)).toThrow(/preview/i);
  expect(reviewCounts(queueId).total).toBe(1);
});

test("a changed response, queue or policy invalidates the original confirmation atomically", () => {
  source("old");
  source("new");
  const request = selection();
  const second = createReviewQueue({ name: "Another" });
  expect(() => applyReviewIntake(second.id, request)).toThrow(/preview/i);
  expect(() => applyReviewIntake(queueId, { ...request, options: { ...options, scope: "finished" } })).toThrow(/preview/i);
  db().run("UPDATE spans SET output_payload='Changed after preview' WHERE run_id='old'");
  expect(() => applyReviewIntake(queueId, request)).toThrow(/preview/i);
  expect(reviewCounts(queueId).total).toBe(0);
  const fresh = selection();
  db().run("UPDATE spans SET status='UNSET' WHERE run_id='old'");
  expect(() => applyReviewIntake(queueId, fresh)).toThrow(/preview/i);
  expect(reviewCounts(queueId).total).toBe(0);
});

test("invalid or ambiguous intake requests never mutate a queue", () => {
  source("one");
  for (const changes of [{ samplePercent: 0 }, { samplePercent: 1.5 }, { samplePercent: 101 },
    { limit: 0 }, { limit: 11 }, { scope: "all" }, { runIds: [] }, { runIds: ["one", "one"] },
    { runIds: Array.from({ length: 101 }, (_, i) => String(i)) }, { rawInput: "no" }]) {
    expect(() => previewReviewIntake(queueId, { ...options, ...changes })).toThrow();
  }
  const request = selection();
  for (const changes of [{ confirm: false }, { confirm: 1 }, { selected: [] },
    { selected: [...request.selected, ...request.selected] }, { selected: [{ runId: "one", fingerprint: "bad" }] },
    { selected: [{ ...request.selected[0], draft: { target: {} } }] }, { approve: true }]) {
    expect(() => applyReviewIntake(queueId, { ...request, ...changes })).toThrow();
  }
  expect(reviewCounts(queueId).total).toBe(0);
});

test("only the remaining queue slots can be previewed and committed", () => {
  source("retained");
  const max = REVIEW_LIMITS.MAX_ITEMS_PER_QUEUE;
  db().query(`WITH RECURSIVE seats(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seats WHERE n<?)
    INSERT INTO review_queue_items(id,queue_id,ordinal,source_run_id,source_span_key,source_json,source_hash,draft_json,draft_hash,created_at,updated_at)
    SELECT printf('%064x',n),?,n,'retained',printf('%d',n),'{}',printf('%064x',n),'{}',printf('%064x',n),1,2 FROM seats`)
    .run(max - 1, queueId);
  db().query("UPDATE review_queues SET next_ordinal=? WHERE id=?").run(max, queueId);
  source("pending-1");
  source("pending-2");
  expect(preview()).toMatchObject({ queueSlots: 1, deferred: 1, candidates: [{ runId: "pending-2" }] });
  const request = selection();
  expect(applyReviewIntake(queueId, request).itemIds).toHaveLength(1);
  expect(preview()).toMatchObject({ queueSlots: 0, deferred: 1, candidates: [] });
  expect(applyReviewIntake(queueId, request)).toEqual({ itemIds: [], alreadyQueued: 1 });
  expect(reviewCounts(queueId).total).toBe(max);
});

test("ordering exhaustion and a failed second insert cannot leave a partial batch", () => {
  source("one");
  source("two");
  const request = selection();
  db().run("CREATE TEMP TRIGGER block_second BEFORE INSERT ON review_queue_items WHEN NEW.source_run_id='one' BEGIN SELECT RAISE(ABORT, 'stop'); END");
  try {
    expect(() => applyReviewIntake(queueId, request)).toThrow();
    expect(reviewCounts(queueId).total).toBe(0);
  } finally { db().run("DROP TRIGGER block_second"); }
  db().query("UPDATE review_queues SET next_ordinal=? WHERE id=?").run(Number.MAX_SAFE_INTEGER - 1, queueId);
  expect(() => applyReviewIntake(queueId, selection())).toThrow(/limit/i);
  expect(reviewCounts(queueId).total).toBe(0);
});

test("crashed runs reach the queue whether or not they answered, with the same evidence as a manual addition", () => {
  for (let i = 0; i < 8; i++) source("crash-" + i, "ERROR", null);
  source("cut-off", "ERROR", "Partial ans");
  db().run(`UPDATE spans SET attributes='{"gen_ai.is_streaming":true}' WHERE run_id='cut-off'`);
  source("answered", "ERROR", "Partial answer");
  expect(preview()).toMatchObject({ inScope: 10, sampled: 10, unavailable: 0 });
  const { itemIds } = applyReviewIntake(queueId, selection());
  const items = itemIds.map(id => readReviewItem(queueId, id));
  expect(items.map(item => item.source.output)).toEqual(["Partial answer", "Partial ans", ...Array(8).fill(null)]);
  expect(items.map(item => item.source.outputComplete)).toEqual([true, false, ...Array(8).fill(false)]);
  for (const item of items.slice(1)) expect(item.source.warnings.length).toBeGreaterThan(0);
  const manual = insertReviewItem(createReviewQueue({ name: "Manual" }).id, { runId: "crash-0" });
  const sampled = items.find(item => item.source.runId === "crash-0")!;
  expect({ ...sampled.source, capturedAt: 0 }).toEqual({ ...manual.source, capturedAt: 0 });
  expect(sampled.draft).toEqual(manual.draft);
});
