import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { closeDb, getDrizzleDb, upsertRun } from "../src/db";
import { evaluatePredicate } from "../src/verification/predicates";
import { BUSINESS_CAPABILITY, VERIFICATION_LIMITS as L, type BusinessPredicate, type VerificationReport } from "../src/verification/protocol";
import { createVerificationRouter } from "../src/verification/router";
import { createVerificationService } from "../src/verification/service";
import { listReports, saveReport } from "../src/verification/store";

const service = createVerificationService({ broadcast() {} });
const app = express().use("/api/verification", createVerificationRouter(service));
const directory = mkdtempSync(path.join(tmpdir(), "rp-outcomes-"));
const originalDb = process.env.RUNPHANTOM_DB_PATH;

beforeAll(() => {
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "test.db");
  getDrizzleDb();
});
afterAll(() => {
  service.close();
  closeDb();
  if (originalDb === undefined) delete process.env.RUNPHANTOM_DB_PATH;
  else process.env.RUNPHANTOM_DB_PATH = originalDb;
  rmSync(directory, { recursive: true, force: true });
});

function run() {
  const id = randomUUID();
  upsertRun({ id, name: "Refund completed", started_at: 10, last_updated_at: 20 });
  return id;
}

const predicate: BusinessPredicate = {
  kind: "business-response", urlContains: "/refund", method: "POST", operationPath: "operationId",
  operationId: "order-249", path: "refund.amountUsd", equals: 249, phase: "acceptance",
};
const coverage = { network: true, dom: true, route: true, console: true, signal: true, state: true };

function receipt(runId: string, amountUsd: unknown = 249, contract = predicate): VerificationReport {
  const request = { requestId: "rq-1", url: "http://localhost:8090/refund", method: "POST", initiator: "fetch" };
  const body = { operationId: "order-249", refund: { amountUsd, privateNote: "unselected response field" } };
  const verdict = evaluatePredicate(contract, {
    capabilities: [BUSINESS_CAPABILITY], coverage, complete: true, settled: true,
    events: [
      { type: "network.start", t: 20, data: request },
      { type: "network", t: 21, data: { ...request, status: 200, ok: true, durationMs: 1 } },
      { type: "network.body", t: 22, data: { requestId: request.requestId, url: request.url, method: request.method, source: "sdk-reported", state: "complete", status: 200,
        format: "json", bytes: 100, chunks: 1, body } },
    ],
  });
  return {
    ...verdict, id: randomUUID(), sessionId: randomUUID(), runId, flowId: null, createdAt: 30,
    name: "Success regardless of evidence", reason: "Agent claimed the refund succeeded",
    context: { origin: "http://localhost:8090", quietMs: L.QUIET_MS, redacted: false, truncated: false,
      checks: [{ step: 1, status: verdict.status, reason: verdict.reason, predicate: contract, since: 19,
        through: 23, generation: 1, coverage: { ...coverage }, complete: true, settled: true, dropped: 0 }] },
  };
}

const read = (runId: string) => request(app).get("/api/verification/outcomes").query({ runId });

test("new standalone contracts retain the original request, response and selected body for a second local reading", () => {
  for (const amount of [249, 0]) {
    const report = receipt("synthetic", amount);
    expect(report.status).toBe(amount === 249 ? "pass" : "fail");
    expect(report.evidence.map(event => event.type)).toEqual(["network.start", "network", "network.body"]);
  }
  expect(receipt("synthetic", 249, { ...predicate, phase: "final" }).status).toBe("inconclusive");
});

test("the same scoped contract can have conflicting receipts without revealing the rest of the response or changing prior verdicts", async () => {
  const runId = run();
  saveReport(receipt(runId));
  saveReport({ ...receipt(runId, 0), createdAt: 31 });
  saveReport({ ...receipt(runId, 249, { ...predicate, phase: "final" }), createdAt: 32 });
  saveReport(receipt(run(), 73));
  const before = listReports(runId);
  const response = await read(runId).expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body.runId).toBe(runId);
  expect(response.body.checks).toMatchObject([
    { status: "inconclusive", phase: "final" },
    { status: "fail", expected: "249", observed: "0", conflicting: true },
    { status: "pass", expected: "249", observed: "249", conflicting: true },
  ]);
  expect(response.text).not.toMatch(/unselected response field|privateNote|claimed the refund|regardless of evidence|rq-1|sessionId/);
  expect(listReports(runId)).toEqual(before);
});

test("unknown, ambiguous or mislinked evidence never inherits a passing receipt", async () => {
  const runId = run();
  for (const change of [
    (r: VerificationReport) => { r.evidence.shift(); },
    (r: VerificationReport) => { r.evidence[2].data.body = { operationId: "a-different-order", refund: { amountUsd: 249 } }; },
    (r: VerificationReport) => { r.evidence[2].data.requestId = "other"; },
    (r: VerificationReport) => { r.evidence[2].data.redacted = true; },
    (r: VerificationReport) => { r.evidence[2].data.source = "untrusted"; },
    (r: VerificationReport) => { r.evidence[2].t = 99; },
    (r: VerificationReport) => { r.evidence[1].actionId = "other-action"; },
    (r: VerificationReport) => { r.evidence[2].data.body = { operationId: "order-249", refund: { amountUsd: 15 } }; },
    (r: VerificationReport) => { r.context!.checks[0].complete = false; },
    (r: VerificationReport) => { r.context!.checks[0].settled = false; },
    (r: VerificationReport) => { r.context!.checks[0].status = "inconclusive"; },
    (r: VerificationReport) => { r.context!.checks[0].coverage.network = false; },
    (r: VerificationReport) => { r.context!.truncated = true; },
    (r: VerificationReport) => { r.createdAt = 1; },
    (r: VerificationReport) => { r.evidence[1].data.initiator = "xhr"; },
    (r: VerificationReport) => { r.evidence[1].data.ok = false; },
    (r: VerificationReport) => { r.evidence[2].data.format = ["json"]; },
    (r: VerificationReport) => { r.evidence[2].data.url = "http://localhost:8090/another"; },
    (r: VerificationReport) => { r.evidence[1].data.status = 201; },
    (r: VerificationReport) => { r.evidence.push({ t: 23, type: "signal", data: { name: "unrelated" } }); },
  ]) {
    const report = receipt(runId);
    change(report);
    saveReport(report);
  }
  const response = await read(runId).expect(200);
  expect(response.body.checks.length + response.body.unavailable).toBe(20);
  for (const item of response.body.checks) {
    expect(item.status).toBe("inconclusive");
    expect(item.observed).toBeNull();
  }
});

test("run scope is mandatory and malformed or oversized rows cannot turn missing evidence into a match", async () => {
  const id = run();
  const empty = await read(id).expect(200);
  expect(empty.body.checks).toEqual([]);
  expect(empty.body.hasOlderReports).toBe(false);
  await read("missing").expect(404);
  await read(" " + id).expect(400);
  await request(app).get("/api/verification/outcomes").expect(400);
  await request(app).get("/api/verification/outcomes").query({ runId: [id, id] }).expect(400);
  await request(app).get("/api/verification/outcomes").query({ runId: id, includeBody: true }).expect(400);
  for (const encoded of ["{", " ".repeat(L.MAX_CONTEXT_BYTES + 1), '{"checks":[],"checks":[]}']) {
    const report = saveReport(receipt(id));
    getDrizzleDb().$client.query("UPDATE verification_reports SET context=? WHERE id=?").run(encoded, report.id);
  }
  const rows = await read(id).expect(200);
  expect(rows.body.unavailable).toBe(3);
  expect(rows.body.checks).toEqual([]);
});

test("qualified receipt browsing is bounded and never treats unrelated checks as business results", async () => {
  const id = run();
  for (let i = 0; i < 23; i++) saveReport({ ...receipt(id), createdAt: 100 + i });
  const nonBusiness = receipt(id);
  nonBusiness.context!.checks[0].predicate = { kind: "network", urlContains: "/refund", status: 200 };
  saveReport({ ...nonBusiness, createdAt: 200 });
  const response = await read(id).expect(200);
  expect(response.body.hasOlderReports).toBe(true);
  expect(response.body.reportsInspected).toBe(20);
  expect(response.body.checks).toHaveLength(19);
  expect(response.body.checks[0].createdAt).toBe(122);
  expect(response.body.checks.at(-1).createdAt).toBe(104);
});

test("a declared witness must belong to the captured action and its own active observer", async () => {
  const id = run();
  function witnessed() {
    const report = receipt(id);
    report.context!.checks[0].predicate = { ...predicate,
      witness: { kind: "state", store: "orders", operationPath: "operationId", path: "amountUsd" } };
    report.evidence.push({ t: 23, type: "state", data: { store: "orders", value: { operationId: "order-249", amountUsd: 249 } } });
    return report;
  }
  const good = saveReport(witnessed());
  const mixed = witnessed();
  mixed.evidence[3].actionId = "earlier-action";
  saveReport(mixed);
  const unavailable = witnessed();
  unavailable.context!.checks[0].coverage.state = false;
  saveReport(unavailable);
  const invalid = saveReport(witnessed());
  const db = getDrizzleDb().$client;
  db.query("UPDATE verification_reports SET context=? WHERE id=?")
    .run(JSON.stringify(invalid.context).replace('"state":true', '"state":"false"'), invalid.id);
  const result = (await read(id).expect(200)).body;
  expect(result.checks.filter((check: { status: string }) => check.status === "pass"))
    .toMatchObject([{ reportId: good.id }]);
  expect(result.checks.length + result.unavailable).toBe(4);
});

test("conflict markers require the same paired app and the same declared expectation", async () => {
  const id = run();
  saveReport(receipt(id));
  const anotherApp = receipt(id, 0);
  anotherApp.context!.origin = "http://localhost:8181";
  saveReport(anotherApp);
  saveReport(receipt(id, 249, { ...predicate, equals: 99 }));
  const result = (await read(id).expect(200)).body;
  expect(result.checks).toHaveLength(3);
  expect(result.checks.some((check: { conflicting: boolean }) => check.conflicting)).toBe(false);
});

test("selected values preserve JSON types and never expose nested records or long scalars", async () => {
  const id = run();
  const values = [null, false, 0, "0", { details: "hidden nested value" }, "a".repeat(513)];
  values.forEach((value, index) => saveReport({ ...receipt(id, value, { ...predicate, equals: value }), createdAt: 100 - index }));
  const response = await read(id).expect(200);
  expect(response.body.checks).toMatchObject([
    { status: "pass", expected: "null", observed: "null" },
    { status: "pass", expected: "false", observed: "false" },
    { status: "pass", expected: "0", observed: "0" },
    { status: "pass", expected: '"0"', observed: '"0"' },
    { status: "pass", expected: null, observed: null },
    { status: "pass", expected: null, observed: null },
  ]);
  expect(response.text).not.toContain("hidden nested value");
  expect(response.text).not.toContain("a".repeat(513));
});

test("a complete non-successful acceptance response remains a failure even if its amount matches", async () => {
  const id = run();
  const report = receipt(id);
  Object.assign(report.evidence[1].data, { status: 409, ok: false });
  report.evidence[2].data.status = 409;
  report.status = report.context!.checks[0].status = "fail";
  saveReport(report);
  saveReport({ ...receipt(id), flowId: randomUUID() });
  const result = (await read(id).expect(200)).body;
  expect(result.reportsInspected).toBe(1);
  expect(result.checks).toMatchObject([{ httpStatus: 409, status: "fail", observed: "249", expected: "249" }]);
  expect(result.checks[0].reason).toContain("HTTP status");
});

test("duplicate or oversized stored evidence cannot authorize a favorable last value", async () => {
  const id = run();
  const db = getDrizzleDb().$client;
  for (const mutate of [
    (raw: string) => raw.replace('"amountUsd":249', '"amountUsd":0,"amountUsd":249'),
    (raw: string) => raw + " ".repeat(L.MAX_EVIDENCE_BYTES),
  ]) {
    const report = saveReport(receipt(id));
    const raw = JSON.stringify(report.evidence);
    const changed = mutate(raw);
    expect(changed).not.toEqual(raw);
    db.query("UPDATE verification_reports SET evidence=? WHERE id=?").run(changed, report.id);
  }
  const result = (await read(id).expect(200)).body;
  expect(result.reportsInspected).toBe(2);
  expect(result.unavailable).toBe(1);
  expect(result.checks).toMatchObject([{ status: "inconclusive", observed: null }]);
});

test("only an intact application action can link a request and its optional source evidence", async () => {
  const id = run();
  function action() {
    const report = receipt(id);
    const actionId = randomUUID();
    report.evidence.forEach(event => { event.actionId = actionId; });
    report.context!.checks[0].since = 18;
    report.context!.checks[0].controlSource = { actionId, commandCursor: 18, cursor: 19, generation: 1,
      capture: "before-dispatch", observation: { source: "sdk-reported", framework: "react", status: "unavailable", reason: "not-react" } };
    return report;
  }
  const matched = saveReport(action());
  const stale = action();
  stale.context!.checks[0].controlSource!.generation++;
  saveReport(stale);
  const redacted = action();
  redacted.evidence.forEach(event => { event.data.requestId = "[REDACTED]"; });
  saveReport(redacted);
  const empty = action();
  empty.evidence[2].data.bytes = 0;
  saveReport(empty);
  const result = (await read(id).expect(200)).body;
  expect(result.checks.filter((check: { status: string }) => check.status === "pass"))
    .toMatchObject([{ reportId: matched.id }]);
  expect(result.checks.length + result.unavailable).toBe(4);
});
