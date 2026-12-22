import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server";
import { getDrizzleDb } from "../../src/db";
import type { DatasetRevision, Rule } from "../../src/evaluations/protocol";
import type { DatasetExecution, ExecutionCapabilities } from "../../src/evaluations/execution-protocol";
import { ExecutionStore } from "../../src/evaluations/execution-store";
import { freezeExecution, parseExecutionRequest } from "../../src/evaluations/executor";

type Dispatch = { replayRunId: string; executionId: string; caseId: string; userMessage: string; context?: unknown };
type Reply = (body: Dispatch, count: number) => unknown;
const root = "/api/evaluations/executions";
const state = path.join(os.homedir(), ".runphantom");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
const db = () => getDrizzleDb().$client;

async function boot() {
  const instance = await createServer(0);
  instance.server.listen(0, "127.0.0.1");
  await once(instance.server, "listening");
  return instance;
}
let daemon = await boot();

const calls: Dispatch[] = [];
let reply: Reply = () => {};
const agent = http.createServer((req, res) => {
  void (async () => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body: Dispatch = JSON.parse(raw);
    calls.push(body);
    await reply(body, calls.length);
    res.end('{"status":"completed"}');
  })().catch(error => { console.error(error); res.writeHead(500).end(); });
});
agent.listen(0, "127.0.0.1");
await once(agent, "listening");
const url = `http://127.0.0.1:${(agent.address() as { port: number }).port}/replay`;

async function request<T>(route: string, status: number, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${route}`, body === undefined ? { method }
    : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${route} ${response.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

/** The minimum an exporter must send for a complete, gradable capture. */
async function capture(trace: string, input: string, attributes: Record<string, string>) {
  const time = String(BigInt(Date.now()) * 1_000_000n);
  const values = { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "controlled", "ai.response.text": "ok",
    "ai.prompt.messages": JSON.stringify([{ role: "user", content: input }]), ...attributes };
  const span = { traceId: trace, spanId: trace.slice(16), name: "Controlled run", status: { code: 1 }, startTimeUnixNano: time, endTimeUnixNano: time,
    attributes: Object.entries(values).map(([key, value]) => ({ key, value: { stringValue: value } })) };
  await request("/v1/traces", 200, "POST", { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });
}
const trace = () => randomUUID().replaceAll("-", "");
const attributed: Reply = body => capture(trace(), body.userMessage, { "runphantom.event.id": body.replayRunId, "runphantom.replay.run_id": body.replayRunId });

const endpoint = (overrides = {}) => ({ endpointName: "local", url, revision: "r1", enabled: true, costAccount: "a", costMode: "free_local",
  maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1, ...overrides });
const policyFile = path.join(state, "dataset-execution-policy.json");
function policy(endpoints = [endpoint()], enabled = true) {
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, enabled, endpoints }), { mode: 0o600 });
}
function register(target: string) {
  fs.writeFileSync(path.join(state, "agents.json"), JSON.stringify({ local: { url: target } }), { mode: 0o600 });
}

const equalsOk: Rule = { kind: "output", operation: "equals", value: "ok" };
const dataset = (count: number, rules: Rule[] = [equalsOk]) => request<DatasetRevision>("/api/evaluations/datasets/import", 201, "POST", {
  format: "runphantom-evaluations/v1", name: "Controlled dataset",
  cases: Array.from({ length: count }, (_, index) => ({ name: `Case ${index + 1}`, input: `Confirm order ${index + 1}`, tags: [], rules })),
});
const capabilities = () => request<ExecutionCapabilities>(root + "/capabilities", 200);
async function draft(revision: DatasetRevision, overrides = {}) {
  const [selected] = (await capabilities()).endpoints;
  return { datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash, endpointName: "local", operationKey: randomUUID(),
    policyDigest: selected.policyDigest, concurrency: 1, timeoutMs: 60_000, maxAttempts: 1, maxCostPerAttemptUsd: 0, maxTotalCostUsd: 0,
    allowSideEffects: true, ...overrides };
}
async function run(revision: DatasetRevision, overrides = {}): Promise<DatasetExecution> {
  const { id } = await request<DatasetExecution>(root, 202, "POST", await draft(revision, overrides));
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const value = await request<DatasetExecution>(`${root}/${id}`, 200);
    if (!["queued", "running"].includes(value.status)) return value;
    await Bun.sleep(20);
  }
  throw new Error("Execution did not finish");
}
/** Admit without a coordinator, as left by a daemon that stopped before its first dispatch. */
function admit(body: Awaited<ReturnType<typeof draft>>, revision: DatasetRevision) {
  const store = new ExecutionStore(db(), { assertCurrent() {} });
  const frozen = freezeExecution(revision, parseExecutionRequest(body));
  store.admit(frozen, { costAccount: "a", policyDigest: body.policyDigest, maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0 });
  return { store, id: frozen.id };
}
const grades = (value: DatasetExecution) => value.cases.map(item => item.grading.status);
const attempts = (value: DatasetExecution) => value.cases.flatMap(item => item.attempts);
const unsent = { status: "unavailable", sideEffects: "not_dispatched", startedAt: null };

const scenarios: Record<string, () => Promise<void>> = {
  /** A run that cannot keep its grades must be refused while no agent has acted. */
  async retention() {
    reply = attributed;
    const revision = await dataset(20, ["o", "k", "ok", "o"].map(value => ({ kind: "output", operation: "contains", value })));
    const control = await run(revision);
    assert.deepEqual(new Set(grades(control)), new Set(["pass"]));
    assert.equal(calls.length, 20);
    const used = (db().query("SELECT sum(length(cast(data AS BLOB))) bytes FROM dataset_execution_content").get() as { bytes: number }).bytes;
    let remaining = 32 * 1024 * 1024 - used - 23_000;
    while (remaining > 0) {
      const data = JSON.stringify("x".repeat(Math.min(remaining, 4 * 1024 * 1024) - 2)), id = randomUUID();
      db().query("INSERT INTO dataset_execution_receipts VALUES('local:local',?,?,?,'a','local',?,?,'completed',1)").run(id, id, "0".repeat(64), "0".repeat(64), id);
      db().query("INSERT INTO dataset_execution_content VALUES(?,'filler',1,?,?,?,1)").run(id, "0".repeat(64), data, createHash("sha256").update(data).digest("hex"));
      remaining -= data.length;
    }
    const refused = await request<{ error: string }>(root, 409, "POST", await draft(revision));
    assert.match(refused.error, /32 MiB/);
    assert.match(refused.error, /[Dd]elete/);
    assert.equal(calls.length, 20);
    db().exec("DELETE FROM dataset_execution_content WHERE dataset_id='filler'");
    assert.deepEqual(new Set(grades(await run(revision))), new Set(["pass"]));
  },

  /** Limits apply to what the profile keeps now, and removal cannot revive an operation key. */
  async capacity() {
    const revision = await dataset(50), body = await draft(revision, { maxAttempts: 3, allowRetrySideEffects: true });
    const first = await request<DatasetExecution>(root, 202, "POST", body);
    await request(`${root}/${first.id}/cancel`, 200, "POST", {});
    for (let index = 1; index < 33; index++) {
      const { store, id } = admit({ ...body, operationKey: randomUUID() }, revision);
      store.cancel(id);
    }
    const sent = calls.length;
    const refused = await request<{ error: string }>(root, 409, "POST", { ...body, operationKey: randomUUID() });
    assert.match(refused.error, /5,000/);
    assert.match(refused.error, /[Dd]elete/);
    assert.deepEqual((await capabilities()).retained, { executions: { used: 33, limit: 200 }, attempts: { used: 4950, limit: 5000 } });

    await request(`/api/evaluations/datasets/${revision.datasetId}`, 204, "DELETE");
    assert.deepEqual((await capabilities()).retained, { executions: { used: 0, limit: 200 }, attempts: { used: 0, limit: 5000 } });
    assert.deepEqual(db().query("SELECT count(*) n FROM dataset_execution_attempts").get(), { n: 0 });
    const next = await dataset(1);
    assert.equal((await run(next)).status, "completed");
    assert.equal(calls.length, sent + 1);
    // The key still belongs to the removed operation, even for a request that is otherwise valid.
    const reused = await draft(next, { operationKey: body.operationKey });
    await request(root, 409, "POST", reused);
    await request("/api/clear", 200, "POST", {});
    const last = await dataset(1);
    await request(root, 409, "POST", await draft(last, { operationKey: body.operationKey }));
    assert.equal(calls.length, sent + 1);
    assert.equal((await run(last)).status, "completed");
  },

  /** Work withheld by the operator is not a possible side effect or an endpoint failure. */
  async policy() {
    const revision = await dataset(6), limits = { maxAttempts: 2, allowRetrySideEffects: true };
    const stops: Array<[RegExp, () => void]> = [
      [/policy/i, () => policy([endpoint()], false)],
      [/policy/i, () => fs.writeFileSync(policyFile, "{")],
      [/registration/i, () => register(url + "-moved")],
    ];
    for (const [reason, stop] of stops) {
      policy(); register(url);
      const before = calls.length;
      reply = (_body, count) => { if (count === before + 2) stop(); };
      const stopped = await run(revision, limits);
      assert.equal(calls.length, before + 2);
      assert.deepEqual(attempts(stopped).slice(0, 4).map(item => item.status), ["transport_success", "not_started", "transport_success", "not_started"]);
      assert.equal(attempts(stopped).length, 12);
      for (const attempt of attempts(stopped).slice(4)) {
        assert.partialDeepStrictEqual(attempt, unsent);
        assert.match(attempt.reason, reason);
      }
    }
    // An edit that leaves the reviewed endpoint alone does not withdraw its approval.
    policy(); register(url);
    const before = calls.length;
    reply = (_body, count) => { if (count === before + 2) policy([endpoint(), endpoint({ endpointName: "other", enabled: false })]); };
    const completed = await run(revision, limits);
    assert.equal(calls.length, before + 6);
    assert.equal(completed.cases.every(item => item.attempts[0].status === "transport_success"), true);
  },

  /** An agent built to the replay contract echoes only replayRunId and reads request.context. */
  async replay() {
    reply = body => {
      assert.deepEqual(body.context, {});
      return capture(trace(), body.userMessage, { "runphantom.replay.run_id": body.replayRunId });
    };
    const revision = await dataset(2), graded = await run(revision);
    assert.deepEqual(grades(graded), ["pass", "pass"]);
    assert.equal(graded.cases.every(item => item.grading.runId === item.attempts[0].runId && !!item.grading.runId), true);

    // The map keeps the last writer, so two traces for one attempt must not certify either.
    reply = async body => {
      for (let index = 0; index < 2; index++) await capture(trace(), body.userMessage, { "runphantom.replay.run_id": body.replayRunId });
    };
    const ambiguous = await run(revision);
    assert.deepEqual(grades(ambiguous), ["inconclusive", "inconclusive"]);
    assert.match(ambiguous.cases[0].grading.reason, /more than one/);

    const shared = trace();
    reply = body => capture(shared, body.userMessage, { "runphantom.replay.run_id": body.replayRunId });
    assert.deepEqual(grades(await run(revision)), ["inconclusive", "inconclusive"]);

    reply = body => capture(trace(), body.userMessage, {});
    const missing = await run(revision);
    assert.deepEqual(grades(missing), ["inconclusive", "inconclusive"]);
    assert.match(missing.cases[0].grading.reason, /runphantom\.replay\.run_id/);
  },

  /** One damaged optional record must not keep the user out of every other trace. */
  async recovery() {
    const revision = await dataset(1), damaged = admit(await draft(revision), revision).id, intact = admit(await draft(revision), revision).id;
    db().query("UPDATE dataset_execution_content SET digest=? WHERE execution_id=?").run("0".repeat(64), damaged);
    const token = () => (db().query("SELECT job_token FROM dataset_execution_receipts WHERE execution_id=?").get(damaged) as { job_token: string }).job_token;
    const before = token();
    await daemon.close();
    daemon = await boot();
    assert.equal((await request<DatasetExecution>(`${root}/${intact}`, 200)).status, "interrupted");
    await request(`${root}/${damaged}`, 409);
    assert.deepEqual(db().query("SELECT status FROM dataset_execution_receipts WHERE execution_id=?").get(damaged), { status: "interrupted" });
    assert.deepEqual(db().query("SELECT status FROM dataset_execution_attempts WHERE execution_id=?").get(damaged), { status: "interrupted" });
    assert.notEqual(token(), before);
    assert.equal(calls.length, 0);
    assert.equal((await run(revision)).status, "completed");

    // A record that cannot store its stop stays unfinished, but still blocks neither startup nor its neighbour.
    const stuck = admit(await draft(revision), revision).id, neighbour = admit(await draft(revision), revision).id;
    db().exec(`CREATE TRIGGER fixture_stuck BEFORE UPDATE ON dataset_execution_content WHEN OLD.execution_id='${stuck}' BEGIN SELECT RAISE(ABORT,'fixture'); END`);
    await daemon.close();
    daemon = await boot();
    assert.equal((await request<DatasetExecution>(`${root}/${neighbour}`, 200)).status, "interrupted");
    assert.equal((await request<DatasetExecution>(`${root}/${stuck}`, 200)).status, "queued");
    assert.equal(calls.length, 1);
    await request("/api/clear", 200, "POST", {});
    await request(`${root}/${stuck}`, 410);
  },

  /** A free label carries no spend, so capabilities and admission must agree after a rename. */
  async rename() {
    const revision = await dataset(1);
    await run(revision);
    policy([endpoint({ costAccount: "renamed" })]);
    assert.equal((await capabilities()).endpoints[0].available, true);
    await run(revision);
    assert.equal(calls.length, 2);
  },
};

try {
  policy(); register(url);
  await scenarios[Bun.argv[2]]();
  console.log("passed " + Bun.argv[2]);
} finally {
  agent.closeAllConnections();
  await Promise.all([daemon.close(), new Promise<void>(resolve => agent.close(() => resolve()))]);
}
