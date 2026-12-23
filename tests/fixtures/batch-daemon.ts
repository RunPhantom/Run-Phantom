import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server";
import { getDrizzleDb } from "../../src/db";
import type { ExecutionCapabilities } from "../../src/evaluations/execution-protocol";
import type { DatasetFileV2, DatasetRevision, ExecutionBatch, Experiment, Rule } from "../../src/evaluations/protocol";

/** A real daemon and a real local agent, for tests that run in their own process with a private home directory. */
export type Dispatch = { replayRunId: string; executionId: string; caseId: string; userMessage: string };
export type Reply = (body: Dispatch, count: number) => unknown;
export const BATCHES = "/api/evaluations/executions/batches";
const state = path.join(os.homedir(), ".runphantom");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
export const db = () => getDrizzleDb().$client;

async function boot() {
  const instance = await createServer(0);
  instance.server.listen(0, "127.0.0.1"); await once(instance.server, "listening");
  return instance;
}
let daemon = await boot();
export const origin = () => `http://127.0.0.1:${daemon.port}`;
export async function restart() { await daemon.close(); daemon = await boot(); }

export const calls: Array<Dispatch & { agent: string }> = [];
export const agent: { reply: Reply } = { reply: () => {} };
const server = http.createServer((req, res) => {
  void (async () => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Dispatch;
    calls.push({ ...body, agent: req.url!.slice(1) });
    await agent.reply({ ...body, ...({ agent: req.url!.slice(1) }) }, calls.length);
    if (!res.destroyed) res.end('{"status":"completed"}');
  })().catch(error => { console.error(error); res.writeHead(500).end(); });
});
server.listen(0, "127.0.0.1"); await once(server, "listening");
const agentUrl = (name: string) => `http://127.0.0.1:${(server.address() as { port: number }).port}/${name}`;
export function policy(names = ["local", "old"], enabled = true, revision = "r1") {
  fs.writeFileSync(path.join(state, "agents.json"), JSON.stringify(Object.fromEntries(names.map(name => [name, { url: agentUrl(name) }]))), { mode: 0o600 });
  fs.writeFileSync(path.join(state, "dataset-execution-policy.json"), JSON.stringify({ version: 1, enabled, endpoints: names.map(endpointName => ({ endpointName, url: agentUrl(endpointName), revision, enabled: true,
    costAccount: "a", costMode: "free_local", maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1 })) }), { mode: 0o600 });
}
policy();
export async function stop() { server.closeAllConnections(); await Promise.all([daemon.close(), new Promise<void>(resolve => server.close(() => resolve()))]); }

export async function api<T>(route: string, status = 200, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(origin() + route, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${route} ${response.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const hex = (length: number) => randomUUID().replaceAll("-", "").slice(0, length);
export interface Trace { id: string; root: string; event: string }
export const newTrace = (body: Dispatch): Trace => ({ id: hex(32), root: hex(16), event: body.replayRunId });
const times = new Map<string, string>();
/** A step that is sent again keeps its time, as a real exporter does. */
interface Step { name: string; spanId: string; attributes: Record<string, string>; parentSpanId?: string }
async function sendAll(trace: Trace, steps: readonly Step[]) {
  const spans = steps.map(({ name, spanId, attributes, parentSpanId }) => {
    const time = times.get(trace.id + spanId) ?? String(BigInt(Date.now()) * 1_000_000n), values = { "runphantom.event.id": trace.event, ...attributes };
    times.set(trace.id + spanId, time);
    return { traceId: trace.id, spanId, parentSpanId, name, kind: 1, status: { code: 1 }, startTimeUnixNano: time, endTimeUnixNano: time, attributes: Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } })) };
  });
  await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans }] }] });
}
export const send = (trace: Trace, name: string, spanId: string, attributes: Record<string, string>, parentSpanId?: string) => sendAll(trace, [{ name, spanId, attributes, parentSpanId }]);
/** The finished root step, which carries what the agent was asked and what it answered. The model step beside it shows that no other tool was asked for. */
export const sendRoot = (trace: Trace, input: string, output = "ok") => sendAll(trace, [
  { name: "chat", spanId: trace.root.replace(/.$/, last => last === "0" ? "1" : "0"), parentSpanId: trace.root, attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: output }] }]) } },
  { name: "Agent", spanId: trace.root, attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": input, "runphantom.output": output } },
]);
export const sendTool = (trace: Trace, tool: string) => send(trace, tool, hex(16), { "ai.operationId": "ai.toolCall", "ai.toolCall.name": tool, "ai.toolCall.args": "{}", "ai.toolCall.result": "{}" }, trace.root);
export const answer = (output: string | ((body: Dispatch, count: number) => string) = "ok"): Reply => (body, count) => sendRoot(newTrace(body), body.userMessage, typeof output === "string" ? output : output(body, count));

export const isOk: Rule = { kind: "output", operation: "equals", value: "ok" };
export const file = (count: number, changes: Partial<DatasetFileV2["cases"][number]> = {}, more: Partial<DatasetFileV2> = {}): DatasetFileV2 => ({ format: "runphantom-evaluations/v2", key: `controlled-${hex(6)}`, name: "Controlled",
  cases: Array.from({ length: count }, (_, index) => ({ key: `case-${index + 1}`, name: `Case ${index + 1}`, input: `Order ${index + 1}`, rules: [isOk], ...changes })), ...more });
export const importDataset = (value: DatasetFileV2) => api<DatasetRevision>("/api/evaluations/datasets/import", 201, value);
export async function request({ datasetId, version, hash }: DatasetRevision, changes = {}, endpointName = "local") {
  const { endpoints } = await api<ExecutionCapabilities>("/api/evaluations/executions/capabilities");
  return { datasetId, version, datasetHash: hash, endpointName, policyDigest: endpoints.find(item => item.name === endpointName)!.policyDigest, operationKey: randomUUID(), runsPerCase: 1, concurrency: 2,
    callTimeoutMs: 10_000, traceWaitMs: 0, allowSideEffects: true, ...changes };
}
export const batch = (id: string) => api<ExecutionBatch>(`${BATCHES}/${id}`);
export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 40_000): Promise<T> {
  for (const deadline = Date.now() + ms; ;) { const value = await read(); if (done(value)) return value; assert.ok(Date.now() < deadline, `Timed out: ${JSON.stringify(value).slice(0, 600)}`); await Bun.sleep(20); }
}
export const finished = (id: string, ms?: number) => until(() => batch(id), value => value.status !== "running", ms);
export async function run(revision: DatasetRevision, changes = {}, ms?: number) { return finished((await api<ExecutionBatch>(BATCHES, 202, await request(revision, changes))).id, ms); }
export const experiment = (id: string) => api<Experiment>(`/api/evaluations/experiments/${id}`);

export async function play(scenarios: Record<string, () => Promise<void>>) {
  const name = Bun.argv[2];
  try { await scenarios[name](); console.log("passed " + name); } finally { await stop(); }
}
