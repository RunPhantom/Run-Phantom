import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server";
import { getDrizzleDb } from "../../src/db";
import type { ConversationRecord } from "../../src/evaluations/conversation-protocol";
import type { ExecutionCapabilities } from "../../src/evaluations/execution-protocol";
import type { ScenarioRevision } from "../../src/evaluations/protocol";

async function start() { const instance = await createServer(0); instance.server.listen(0, "127.0.0.1"); await once(instance.server, "listening"); return instance; }
let daemon = await start();
const root = "/api/evaluations/conversations", json = { "content-type": "application/json" };
const post = (body: unknown, headers = {}) => ({ method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
async function request<T>(route: string, status = 200, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${route}`, init), text = await response.text();
  assert.equal(response.status, status, `${route} ${response.status} ${text.slice(0, 300)}`);
  for (const value of [os.homedir(), "private-account", "private-answer", "job_token", "evidence"]) assert(!text.includes(value), `${route} shows ${value}`);
  return (text ? JSON.parse(text) : undefined) as T;
}
async function until(id: string, done: (run: ConversationRecord) => boolean, ms = 10_000): Promise<ConversationRecord> {
  for (let i = 0; i < ms / 10; i++) { const run = await request<ConversationRecord>(`${root}/${id}`); if (done(run)) return run; await Bun.sleep(10); }
  throw new Error("The conversation did not converge");
}
interface Turn { replayRunId: string; conversationId: string; userMessage: string; conversationTurn: { index: number; maximumCostMicrousd: number } }
const calls: Turn[] = [];
let holdTurn = -1, resource: unknown[] = [];
type Names = Record<string, string | number | bigint>;
/** How exporters name a turn: the attributes of the agent's step, and those of its model call. */
const plain = (turn: Turn): [Names, Names] => [{ "runphantom.replay.run_id": turn.replayRunId, "runphantom.conversation.id": turn.conversationId }, {}];
const exporters: Record<string, (turn: Turn) => [Names, Names]> = {
  "the Vercel AI SDK": turn => { const names = { "ai.telemetry.metadata.runphantom.eventId": turn.replayRunId, "ai.telemetry.metadata.runphantom.convoId": turn.conversationId }; return [names, names]; },
  "Traceloop": turn => { const names = { "traceloop.association.properties.event_id": turn.replayRunId, "traceloop.association.properties.convo_id": turn.conversationId }; return [names, names]; },
  "OpenInference with a session of its own": turn => [{ ...plain(turn)[0], "session.id": "thread-1" }, { "session.id": "thread-1" }],
  "GenAI with a thread of its own": turn => [plain(turn)[0], { "gen_ai.conversation.id": "thread-1" }],
  "GenAI with one session per request": turn => [plain(turn)[0], { "gen_ai.conversation.id": turn.replayRunId }],
  "an agent with numbers as event IDs": turn => [{ ...plain(turn)[0], "runphantom.event.id": 3_000_000_000 + turn.conversationTurn.index }, { "runphantom.event.id": 3_000_000_000 + turn.conversationTurn.index }],
  "an agent with numbers of 64 bits as event IDs": turn => { const names = { "runphantom.event.id": 7_204_000_000_000_000_123n + BigInt(turn.conversationTurn.index) }; return [{ ...plain(turn)[0], ...names }, names]; },
  "an agent with event IDs of its own": turn => {
    const names = { "ai.telemetry.metadata.runphantom.eventId": `own-${turn.replayRunId}`, "ai.telemetry.metadata.runphantom.convoId": turn.conversationId, "ai.telemetry.metadata.runphantom.properties": JSON.stringify({ replayRunId: turn.replayRunId }) };
    return [names, names];
  },
};
let nameTurn: (turn: Turn) => [Names, Names] = plain;
const agent = http.createServer((req, res) => { void (async () => {
  let raw = ""; for await (const chunk of req) raw += String(chunk);
  const turn = JSON.parse(raw) as Turn; calls.push(turn);
  if (turn.conversationTurn.index === holdTurn) return;
  const time = String(BigInt(Date.now()) * 1_000_000n);
  const [agentNames, modelNames] = nameTurn(turn), traceId = randomBytes(16).toString("hex"), parentSpanId = randomBytes(8).toString("hex");
  const step = (names: Names, fields: object) => ({ traceId, spanId: randomBytes(8).toString("hex"), startTimeUnixNano: time, endTimeUnixNano: time, status: { code: 1 }, ...fields, attributes: Object.entries(names).map(([key, value]) => ({ key, value: typeof value === "string" ? { stringValue: value } : { intValue: String(value) } })) });
  await request("/v1/traces", 200, post({ resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ spans: [
    step({ ...agentNames, "runphantom.span.kind": "agent_root", "runphantom.input": turn.userMessage, "runphantom.output": "ok" }, { name: "Agent", spanId: parentSpanId }),
    step({ ...modelNames, "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "ok" }] }]) }, { name: "chat", parentSpanId }),
  ] }] }] }));
  res.end('{"status":"completed","reply":"private-answer"}');
})().catch(error => { console.error(error); res.writeHead(500).end(); }); });
agent.listen(0, "127.0.0.1"); await once(agent, "listening");
const url = `http://127.0.0.1:${(agent.address() as { port: number }).port}/chat`, state = path.join(os.homedir(), ".runphantom");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(state, "agents.json"), JSON.stringify({ local: { url } }), { mode: 0o600 });
fs.writeFileSync(path.join(state, "dataset-execution-policy.json"), JSON.stringify({ version: 1, enabled: true, endpoints: [{ endpointName: "local", url, revision: "r1", enabled: true, costAccount: "private-account",
  costMode: "free_local", maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1 }] }), { mode: 0o600 });

async function exercise() {
  const rules = [{ kind: "output", operation: "equals", value: "ok" }], script = { format: "runphantom-scenario/v2", name: "Hello", turns: [{ user: "One", rules }, { user: "Two", rules }] };
  const revision = await request<ScenarioRevision>("/api/evaluations/scenarios", 201, post(script));
  const { endpoints: [{ policyDigest }] } = await request<ExecutionCapabilities>("/api/evaluations/executions/capabilities");
  const draft = () => ({ scenarioId: revision.scenarioId, version: 1, hash: revision.hash, endpointName: "local", policyDigest, operationKey: randomUUID(), traceWaitMs: 5000, allowSideEffects: true });

  for (const headers of [{ origin: "https://attacker.example" }, { "sec-fetch-site": "cross-site" }]) await request(root, 403, post(draft(), headers));
  await request(root, 415, { method: "POST", body: "{}" });
  await request(root, 400, post({ ...draft(), url: "http://127.0.0.1:1" }));
  await request(`${root}?scenarioId=a&kind=played`, 400); await request(`${root}?limit=5`, 400); await request(`${root}/nothing`, 404);
  await request("/api/evaluations/scenarios/nothing", 404); await request(`/api/evaluations/scenarios/${revision.scenarioId}?version=01`, 400);
  assert.equal(calls.length, 0);

  const first = draft(), started = await request<ConversationRecord>(root, 202, post(first));
  assert.equal((await request<ConversationRecord>(root, 202, post(first))).id, started.id);
  const passed = await until(started.id, run => run.status === "completed");
  assert.equal(passed.verdict, "pass", JSON.stringify(passed.turns)); assert.equal(calls.length, 2);
  assert.equal(calls[0].conversationTurn.maximumCostMicrousd, 0);

  // Another agent claims a turn on the live route and its run is deleted, while nobody has the result open.
  const claim = randomBytes(16).toString("hex");
  await request("/v1/live", 200, post({ traceId: claim, type: "text", content: "x", metadata: { eventId: passed.turns[0].turnId } }));
  await request(`/api/runs/${claim}`, 200, { method: "DELETE" });
  assert.equal((await request<ConversationRecord>(`${root}/${started.id}`)).verdict, "inconclusive");

  // The same claim on a run that is renamed and stays, and an import that would bring back the steps that were checked.
  const playOnce = async () => until((await request<ConversationRecord>(root, 202, post(draft()))).id, run => run.status === "completed");
  const second = await playOnce(), live = randomBytes(16).toString("hex"); assert.equal(second.verdict, "pass");
  for (const eventId of [second.turns[0].turnId, "other"]) { await request("/v1/live", 200, post({ traceId: live, type: "text", content: "x", metadata: { eventId } })); await Bun.sleep(20); }
  await request(`/api/runs/${second.turns[0].runId}`, 200, { method: "DELETE" });
  assert.equal((await request<ConversationRecord>(`${root}/${second.id}`)).verdict, "inconclusive");
  const third = await playOnce(), checked = third.turns[0].runId, exported = await (await fetch(`http://127.0.0.1:${daemon.port}/api/runs/${checked}/export`)).json() as unknown; assert.equal(third.verdict, "pass");
  await request("/v1/traces", 200, post({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: checked, spanId: "ef".repeat(8), name: "late", startTimeUnixNano: "1", endTimeUnixNano: "2", status: { code: 1 }, attributes: [] }] }] }] }));
  await request("/api/import-run", 200, post(exported));
  assert.equal((await request<ConversationRecord>(`${root}/${third.id}`)).verdict, "inconclusive");
  calls.length = 2;

  // A daemon that dies during a turn never sends that turn again and never reports a result.
  holdTurn = 1;
  const held = await request<ConversationRecord>(root, 202, post(draft()));
  await until(held.id, run => run.turns[1].sideEffects === "may_have_occurred" && calls.length === 4);
  await daemon.close(); daemon = await start();
  const interrupted = await request<ConversationRecord>(`${root}/${held.id}`);
  assert.equal(interrupted.status, "interrupted"); assert.equal(interrupted.verdict, null); assert.equal(interrupted.turns[1].status, "inconclusive");
  assert.equal(calls.length, 4);

  // A clear in the middle leaves no content, and the old request stays used.
  const late = draft(), cleared = await request<ConversationRecord>(root, 202, post(late));
  await until(cleared.id, () => calls.length === 6);
  await request("/api/clear", 200, post({}));
  await request(`${root}/${cleared.id}`, 410); await request(root, 410, post(late));
  assert.deepEqual(await request("/api/evaluations/scenarios"), []); assert.deepEqual(await request(root), { items: [], hasMore: false, unreadable: 0 });
  assert.deepEqual(getDrizzleDb().$client.query("SELECT (SELECT count(*) FROM conversation_content) content,(SELECT count(*) FROM conversation_receipts WHERE status<>'deleted') receipts").get(), { content: 0, receipts: 0 });
  assert.equal(calls.length, 6);
  holdTurn = -1;
  const again = await request<ScenarioRevision>("/api/evaluations/scenarios", 201, post(script));
  const last = await request<ConversationRecord>(root, 202, post({ ...draft(), scenarioId: again.scenarioId, hash: again.hash }));
  assert.equal((await until(last.id, run => run.status === "completed")).verdict, "pass");
  console.log("guard, restart, clear and reuse passed");
}
async function exerciseExporters() {
  // Some set this in OTEL_RESOURCE_ATTRIBUTES, so every step of the process has it unless the step says otherwise.
  resource = [{ key: "runphantom.event.id", value: { stringValue: "process-1" } }];
  const named = Object.entries(exporters), rules = [{ kind: "output", operation: "equals", value: "ok" }, { kind: "budget", metric: "toolCalls", max: 0 }];
  nameTurn = turn => named[turn.conversationTurn.index][1](turn);
  const { scenarioId, version, hash } = await request<ScenarioRevision>("/api/evaluations/scenarios", 201, post({ format: "runphantom-scenario/v2", name: "Exporters", turns: named.map(([user]) => ({ user, rules })) }));
  const { endpoints: [{ policyDigest }] } = await request<ExecutionCapabilities>("/api/evaluations/executions/capabilities");
  const { id } = await request<ConversationRecord>(root, 202, post({ scenarioId, version, hash, endpointName: "local", policyDigest, operationKey: randomUUID(), traceWaitMs: 5000, allowSideEffects: true }));
  const run = await until(id, item => item.status === "completed", 30_000);
  assert.deepEqual(run.turns.map(turn => [turn.user, turn.status, turn.reason]), named.map(([user]) => [user, "pass", ""]));
  console.log("every exporter passed");
}
try { await (process.argv[2] === "exporters" ? exerciseExporters() : exercise()); } finally { agent.closeAllConnections(); await Promise.all([daemon.close(), new Promise<void>(resolve => { agent.close(() => resolve()); })]); }
