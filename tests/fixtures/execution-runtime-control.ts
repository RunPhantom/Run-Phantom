import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server";
import { getDrizzleDb } from "../../src/db";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import type { DatasetExecution, ExecutionCapabilities, ExecutionHistory } from "../../src/evaluations/execution-protocol";
import { ExecutionStore } from "../../src/evaluations/execution-store";
import { freezeExecution, parseExecutionRequest } from "../../src/evaluations/executor";

async function start() {
  const instance = await createServer(0);
  instance.server.listen(0, "127.0.0.1");
  await once(instance.server, "listening");
  return instance;
}
let daemon = await start();
const base = () => "http://127.0.0.1:" + daemon.port;
const root = "/api/evaluations/executions";
const db = () => getDrizzleDb().$client;
const contentType = { "content-type": "application/json" };
const state = path.join(os.homedir(), ".runphantom");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
const input = "Private test input: confirm one order.";
const portable = { format: "runphantom-evaluations/v1", name: "Controlled dataset", cases: [
  { name: "One", input, tags: [], rules: [{ kind: "output", operation: "equals", value: "ok" }] },
] };
const post = (body: unknown) => ({ method: "POST", headers: contentType, body: JSON.stringify(body) });
async function request<T = unknown>(route: string, status = 200, init: RequestInit = {}): Promise<T> {
  const response = await fetch(base() + route, init);
  const text = await response.text();
  assert.equal(response.status, status, route + " " + response.status + " " + text.slice(0, 250));
  if (status === 204) return undefined as T;
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  if (status >= 400) {
    assert.deepEqual(Object.keys(JSON.parse(text)), ["error"]);
    for (const value of [os.homedir(), input, "127.0.0.1", "private-account", "private-response"]) assert(!text.includes(value));
  }
  return JSON.parse(text) as T;
}
const capabilities = () => request<ExecutionCapabilities>(root + "/capabilities");
const create = () => request<DatasetRevision>("/api/evaluations/datasets/import", 201, post(portable));
const lookup = (id: string) => request<DatasetExecution>(root + "/" + id);
async function until<T>(read: () => Promise<T>, condition: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 4000;
  do {
    const value = await read();
    if (condition(value)) return value;
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  throw new Error("Fixture state did not converge");
}
type Dispatch = { userMessage: string; replayRunId: string; executionId: string; datasetExecution: { maximumCostMicrousd: number } };
const calls: Dispatch[] = [];
let behavior: "retry" | "hold" | "partial" | "redirect" | "unattributed" = "retry";
const endpoint = http.createServer((req, res) => {
  void (async () => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body: Dispatch = JSON.parse(raw);
    calls.push(body);
    assert.equal(req.url, "/replay");
    assert.equal(body.userMessage, input);
    assert.equal(body.datasetExecution.maximumCostMicrousd, 0);
    if (behavior === "hold") return;
    if (behavior === "partial") { res.writeHead(200).write("{"); return; }
    if (behavior === "redirect") { res.writeHead(307, { location: "/ignored" }).end(); return; }
    if (behavior === "retry") {
      if (calls.length === 1) { res.writeHead(503).end("private-response"); return; }
      const attributes = {
        "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "controlled",
        "ai.prompt.messages": JSON.stringify([{ role: "user", content: body.userMessage }]),
        "ai.response.text": "ok", "runphantom.event.id": body.replayRunId, "runphantom.replay.run_id": body.replayRunId,
      };
      const timestamp = String(BigInt(Date.now()) * 1_000_000n);
      const span = { traceId: "1".repeat(32), spanId: "2".repeat(16), name: "Synthetic execution", status: { code: 1 },
        startTimeUnixNano: timestamp, endTimeUnixNano: timestamp,
        attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })) };
      const response = await fetch(base() + "/v1/traces", post({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }));
      assert.equal(response.status, 200);
    }
    res.end('{"status":"completed","runId":"private-response","actualCostUsd":0}');
  })().catch(error => { console.error(error); res.writeHead(500).end(); });
});
endpoint.listen(0, "127.0.0.1");
await once(endpoint, "listening");
const url = "http://127.0.0.1:" + (endpoint.address() as { port: number }).port + "/replay";
function register(target: string) {
  fs.writeFileSync(path.join(state, "agents.json"), JSON.stringify({ local: { url: target } }), { mode: 0o600 });
}
function policy(revision = "r1", costMode = "free_local") {
  fs.writeFileSync(path.join(state, "dataset-execution-policy.json"), JSON.stringify({
    version: 1, enabled: true, endpoints: [{ endpointName: "local", url, revision, enabled: true, costAccount: "private-account",
      costMode, maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1 }],
  }), { mode: 0o600 });
}
async function exercise() {
  assert.equal((await capabilities()).enabled, false);
  await request(root + "/capabilities", 403, { headers: { origin: "http://outside.invalid" } });
  await request(root + "/capabilities", 403, { headers: { referer: "http://127.0.0.1:1/" } });
  await request(root + "/capabilities", 403, { headers: { "sec-fetch-site": "cross-site" } });
  const hostRequest = http.get(base() + root + "/capabilities", { headers: { Host: "outside.invalid" } });
  const [hostResponse] = await once(hostRequest, "response");
  hostResponse.resume();
  assert.equal(hostResponse.statusCode, 403);
  await request(root + "/capabilities?url=x", 400);
  const revision = await create();
  const search = "?datasetId=" + revision.datasetId + "&version=1&datasetHash=" + revision.hash;
  const history = () => request<ExecutionHistory>(root + search);
  assert.deepEqual(await history(), { items: [], truncated: false });
  await request(root + search + "&datasetId=x", 400);
  await request(root + search.replace("version=1", "version=1.0"), 400);
  const draft = { datasetId: revision.datasetId, version: 1, datasetHash: revision.hash, endpointName: "local", operationKey: randomUUID(),
    maxCostPerAttemptUsd: 0, maxTotalCostUsd: 0, allowSideEffects: true, timeoutMs: 10_000, concurrency: 1, maxAttempts: 1, policyDigest: "0".repeat(64) };
  await request(root, 409, post(draft));
  await request(root, 415, { method: "POST", body: "{}" });
  await request(root, 415, { ...post(draft), headers: { ...contentType, "content-encoding": "gzip" } });
  await request(root, 413, post({ junk: "x".repeat(4096) }));
  await request(root, 400, { ...post(draft), body: Buffer.from([123, 34, 0xFF, 34, 58, 49, 125]) });
  for (const invalid of ['"allowSideEffects":false', '"allow\\u0053ideEffects":false', '"__proto__":{}']) {
    await request(root, 400, { ...post(draft), body: "{" + invalid + "," + JSON.stringify(draft).slice(1) });
  }
  await request(root, 400, { ...post(draft), body: JSON.stringify(draft).replace('"maxTotalCostUsd":0', '"maxTotalCostUsd":1e-400') });
  register(url); policy();
  const settings = await capabilities();
  if (process.platform === "win32") {
    assert.equal(settings.enabled, false);
    assert.deepEqual(settings.endpoints, []);
    await request(root, 409, post(draft));
    assert.equal(calls.length, 0);
    console.log("unsupported, no dispatch");
    return;
  }
  assert.equal(settings.enabled, true);
  assert.equal(settings.endpoints[0].name, "local");
  assert(!JSON.stringify(settings).includes("127.0.0.1"));
  assert(!JSON.stringify(settings).includes("private-account"));
  draft.policyDigest = settings.endpoints[0].policyDigest;
  assert.match(draft.policyDigest, /^[a-f0-9]{64}$/);
  for (const invalid of [{ allowSideEffects: false }, { maxAttempts: 2 }, { maxAttempts: null }, { operationKey: "opaque" }, { url }, { allowRetrySideEffects: true },
    { maxCostPerAttemptUsd: 1 }, { maxTotalCostUsd: 1 }, { endpointName: "🌕".repeat(40) }]) {
    await request(root, 400, post({ ...draft, ...invalid }));
  }
  await request(root, 409, post({ ...draft, endpointName: "unregistered" }));
  await request(root, 409, post({ ...draft, datasetHash: "0".repeat(64) }));
  register(url + "-retargeted");
  assert.equal((await capabilities()).enabled, false);
  await request(root, 409, post(draft));
  register(url); policy("r2");
  await request(root, 409, post(draft));
  policy("r1", "guarded_paid");
  assert.equal((await capabilities()).enabled, false);
  await request(root, 409, post(draft));
  policy();
  assert.equal(calls.length, 0);
  assert.deepEqual(db().query("SELECT count(*) n FROM dataset_execution_receipts").get(), { n: 0 });
  const repeat = { ...draft, maxAttempts: 2, allowRetrySideEffects: true };
  const [started, duplicate] = await Promise.all([request<DatasetExecution>(root, 202, post(repeat)), request<DatasetExecution>(root, 202, post(repeat))]);
  assert.equal(started.id, duplicate.id);
  const done = await until(() => lookup(started.id), item => item.status === "completed");
  assert.equal(calls.length, 2);
  assert.equal(done.cases[0].grading.status, "pass");
  assert.equal(done.cases[0].grading.runId, "1".repeat(32));
  assert.deepEqual(done.cases[0].attempts.map(attempt => attempt.status), ["failed", "transport_success"]);
  assert(!JSON.stringify(done).includes("private-response"));
  assert(!JSON.stringify(done).includes("private-account"));
  assert(!JSON.stringify(done).includes("job_token"));
  assert.equal((await request<DatasetExecution>(root, 202, post(repeat))).id, started.id);
  await request(root, 409, post(draft));
  assert.equal(calls.length, 2);
  const list = await history();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, done.id);
  assert(!JSON.stringify(list).includes(input));
  assert(!JSON.stringify(list).includes(draft.operationKey));
  const launch = (config = {}) => request<DatasetExecution>(root, 202, post({ ...draft, ...config, operationKey: randomUUID() }));
  behavior = "redirect";
  const redirected = await launch();
  assert.equal((await until(() => lookup(redirected.id), item => item.status === "completed")).cases[0].attempts[0].status, "failed");
  assert.equal(calls.length, 3);
  behavior = "unattributed";
  const untrusted = await launch();
  assert.equal((await until(() => lookup(untrusted.id), item => item.status === "completed")).cases[0].grading.status, "inconclusive");
  behavior = "hold";
  const held = await launch();
  await until(async () => calls.length, count => count === 5);
  const datasetPath = "/api/evaluations/datasets/" + revision.datasetId;
  await request(datasetPath, 201, { ...post({ expectedVersion: 1, cases: portable.cases }), method: "PUT" });
  const blocked = await request<{ error: string }>(datasetPath, 409, { method: "DELETE" });
  assert.match(blocked.error, /Open Execution history for revision 1/);
  register(url + "-gone");
  assert.equal((await capabilities()).enabled, false);
  assert.equal((await history()).items[0].id, held.id);
  await request(root + "/" + held.id + "/cancel", 400, post({ jobToken: "private" }));
  const cancelled = await request<DatasetExecution>(root + "/" + held.id + "/cancel", 200, post({}));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cases[0].attempts[0].sideEffects, "may_have_occurred");
  assert.equal((await lookup(held.id)).status, "cancelled");
  register(url);
  behavior = "partial";
  const timed = await launch({ timeoutMs: 1000 });
  await until(async () => calls.length, count => count === 6);
  assert.equal((await until(() => lookup(timed.id), item => item.status === "completed")).cases[0].attempts[0].status, "timed_out");
  const interrupted = await launch();
  await until(async () => calls.length, count => count === 7);
  // Seed an orphaned admission as left by a process killed before coordinator startup.
  const orphan = freezeExecution(revision, parseExecutionRequest({ ...draft, operationKey: randomUUID() }));
  new ExecutionStore(db(), { assertCurrent() {} }).admit(orphan, {
    costAccount: "private-account", policyDigest: draft.policyDigest, maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0,
  });
  await request(root, 409, post({ ...draft, operationKey: randomUUID() }));
  await daemon.close();
  daemon = await start();
  assert.equal((await lookup(interrupted.id)).status, "interrupted");
  assert.equal((await lookup(orphan.id)).status, "interrupted");
  assert.equal(calls.length, 7);
  await request("/api/evaluations/datasets/" + revision.datasetId, 204, { method: "DELETE" });
  await request(root + "/" + interrupted.id, 410);
  assert.deepEqual(await history(), { items: [], truncated: false });
  const next = await create();
  const cleared = await launch({ datasetId: next.datasetId, datasetHash: next.hash });
  await until(async () => calls.length, count => count === 8);
  const arrived = once(daemon.server, "request");
  const slow = http.request(base() + root, { method: "POST", headers: contentType });
  const reply = once(slow, "response");
  slow.write("{");
  await arrived;
  await request("/api/clear", 200, post({}));
  slow.end(JSON.stringify({ ...draft, datasetId: next.datasetId, datasetHash: next.hash, operationKey: randomUUID() }).slice(1));
  const [stale] = await reply;
  stale.resume();
  assert.equal(stale.statusCode, 409);
  await request(root + "/" + cleared.id, 410);
  assert.deepEqual(db().query("SELECT count(*) n FROM dataset_execution_content").get(), { n: 0 });
  assert.deepEqual(db().query("SELECT DISTINCT status FROM dataset_execution_receipts").all(), [{ status: "deleted" }]);
  assert.equal(calls.length, 8);
  assert.equal((await capabilities()).enabled, true);
  assert.equal(db().inTransaction, false);
  assert.equal(daemon.codingHooks.store.isOwnerActive(), true);

  // Simulate a storage failure during clear. Content and datasets must roll back as a unit.
  const retained = await create();
  behavior = "unattributed";
  const content = await launch({ datasetId: retained.datasetId, datasetHash: retained.hash });
  await until(() => lookup(content.id), item => item.status === "completed");
  db().exec("CREATE TEMP TRIGGER reject_clear BEFORE DELETE ON dataset_execution_content BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  await request("/api/clear", 500, post({}));
  assert.deepEqual(db().query("SELECT count(*) n FROM dataset_execution_content").get(), { n: 1 });
  assert.deepEqual(db().query("SELECT count(*) n FROM evaluation_datasets").get(), { n: 1 });
  await request(root + "/capabilities", 409);
  db().exec("DROP TRIGGER reject_clear");
  await request("/api/clear", 200, post({}));
  await request(root + "/" + content.id, 410);
  assert.equal((await capabilities()).enabled, true);
  console.log("admission, attribution, recovery and clear passed");
}
try { await exercise(); } finally {
  endpoint.closeAllConnections();
  await Promise.all([daemon.close(), new Promise<void>(resolve => endpoint.close(() => resolve()))]);
}
