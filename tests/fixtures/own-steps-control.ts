import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { newCallId } from "../../src/call-id";
import { createServer } from "../../src/server";

const daemon = await createServer(0); daemon.server.listen(0, "127.0.0.1"); await once(daemon.server, "listening");
const base = `http://127.0.0.1:${daemon.port}`, hex = (bytes: number) => randomBytes(bytes).toString("hex");
type Attributes = Record<string, string>;
interface Step { traceId: string; spanId: string; parentSpanId?: string; name: string; status: { code: number }; startTimeUnixNano: string; endTimeUnixNano: string; attributes: unknown[] }
function step(traceId: string, name: string, attributes: Attributes, parentSpanId?: string): Step {
  const time = String(BigInt(Date.now()) * 1_000_000n);
  return { traceId, spanId: hex(8), ...(parentSpanId ? { parentSpanId } : {}), name, status: { code: 1 }, startTimeUnixNano: time, endTimeUnixNano: time, attributes: Object.entries(attributes).map(([key, stringValue]) => ({ key, value: { stringValue } })) };
}
async function send(spans: Step[]): Promise<void> {
  const response = await fetch(`${base}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
  assert.equal(response.status, 200, await response.text());
}
const refund = (traceId: string, attributes: Attributes = {}, parent?: string) => step(traceId, "refund", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "refund", ...attributes }, parent);
interface Call { replayRunId: string; userMessage: string }
/** A finished trace of one call, named only on its first step, with more steps in the same batch. */
async function answer(call: Call, more: (traceId: string, root: string) => Step[] = () => [], named: Attributes = { "runphantom.replay.run_id": call.replayRunId }): Promise<void> {
  const traceId = hex(16), root = step(traceId, "Agent", { ...named, "runphantom.span.kind": "agent_root", "runphantom.input": call.userMessage, "runphantom.output": "ok" });
  await send([root, step(traceId, "chat", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "ok" }] }]) }, root.spanId), ...more(traceId, root.spanId)]);
}
let behave: (call: Call) => Promise<void> = answer;
const agent = http.createServer((req, res) => { void (async () => {
  let raw = ""; for await (const chunk of req) raw += String(chunk);
  await behave(JSON.parse(raw) as Call); res.end('{"status":"completed"}');
})().catch(error => { console.error(error); res.writeHead(500).end(); }); });
agent.listen(0, "127.0.0.1"); await once(agent, "listening");
const url = `http://127.0.0.1:${(agent.address() as { port: number }).port}/chat`, state = path.join(os.homedir(), ".runphantom");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(state, "agents.json"), JSON.stringify({ local: { url } }), { mode: 0o600 });
fs.writeFileSync(path.join(state, "dataset-execution-policy.json"), JSON.stringify({ version: 1, enabled: true, endpoints: [{ endpointName: "local", url, revision: "r1", enabled: true, costAccount: "local",
  costMode: "free_local", maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1 }] }), { mode: 0o600 });

const noTools = { kind: "budget", metric: "toolCalls", max: 0 }, needsRefund = { kind: "tools", operation: "exact", names: ["refund"] }, noErrors = { kind: "errors", max: 0 };
async function run(name: string, rules: object[], agentDoes: typeof behave, code: number, says: string): Promise<void> {
  behave = agentDoes;
  const file = path.join(os.homedir(), `${hex(4)}.json`);
  fs.writeFileSync(file, JSON.stringify({ format: "runphantom-evaluations/v2", key: hex(4), name, cases: rules.map((rule, index) => ({ key: `c${index}`, name: `Case ${index + 1}`, input: `Q${index + 1}`, rules: [rule] })) }));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "../../src/index.ts"), "eval", "run", file, "--apply", "--agent", "local", "--allow-side-effects", "--url", base], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += String(chunk); });
  const [status] = await once(child, "close");
  assert.equal(status, code, `${name}: ${output}`); assert(output.includes(says), `${name}: ${output}`);
}
/** Both calls run at once, so the second waits until the first is known. */
function pair(second: (call: Call, first: string) => Promise<void>, firstAnswer: typeof behave = answer): typeof behave {
  let first = "";
  return async call => { if (call.userMessage === "Q1") { first = call.replayRunId; await firstAnswer(call); } else { while (!first) await Bun.sleep(5); await second(call, first); } };
}
const byEvent = (call: Call) => ({ "runphantom.event.id": call.replayRunId }), twice = "More than one trace claims this call";
const scenes: Record<string, () => Promise<void>> = {
  healthy: async () => {
    await run("Own steps", [noTools, needsRefund], pair(call => answer(call, (traceId, root) => [refund(traceId, {}, root)])), 0, "All 2 cases passed");
    // A dataset is graded after its last call, so the first one has to be remembered until then.
    await run("Beside a trace with many event IDs", [noTools, needsRefund], pair(async call => {
      const traceId = hex(16); await send(Array.from({ length: 1_100 }, (_, index) => step(traceId, "other", { "runphantom.replay.run_id": `job-${index}`, "runphantom.event.id": randomUUID() })));
      await answer(call, (id, root) => [refund(id, {}, root)]);
    }), 0, "All 2 cases passed");
    // The first step also names the received call.
    const earlier = newCallId();
    await run("An event ID that the agent kept from an earlier call", [needsRefund], call => answer(call, (traceId, root) => [refund(traceId, {}, root)], { "runphantom.replay.run_id": call.replayRunId, "runphantom.event.id": earlier }), 0, "passed  Case 1");
    await run("Event IDs of the agent's own", [needsRefund], call => answer(call, (traceId, root) => [refund(traceId, { "runphantom.event.id": "job-7" }, root)]), 0, "passed  Case 1");
  },
  replay: () => run("A step of the other case", [noTools, needsRefund], pair((call, first) => answer(call, (traceId, root) => [refund(traceId, { "runphantom.replay.run_id": first }, root)])), 1, twice),
  event: () => run("The same by event ID", [noTools, needsRefund], pair((call, first) => answer(call, (traceId, root) => [refund(traceId, { "runphantom.event.id": first }, root)], byEvent(call)), call => answer(call, undefined, byEvent(call))), 1, twice),
  unknown: () => run("A step of an unknown call", [needsRefund], call => answer(call, (traceId, root) => [refund(traceId, { "runphantom.replay.run_id": "someone-else" }, root)]), 1, "name another call"),
  second: async () => {
    for (const key of ["runphantom.event.id", "runphantom.replay.run_id"]) await run(`A second trace by ${key}`, [noTools], async call => {
      await answer(call); const traceId = hex(16), worker = step(traceId, "worker", { [key]: "job-7" });
      await send([worker, refund(traceId, { [key]: call.replayRunId }, worker.spanId)]);
    }, 1, twice);
  },
  copies: () => run("A step that is sent again as failed", [noErrors], call => answer(call, (traceId, root) => { const first = refund(traceId, {}, root); return [first, { ...first, status: { code: 2 } }]; }), 1, "1 step failed"),
};
try { await scenes[process.argv[2]](); console.log("own steps checked"); }
finally { agent.closeAllConnections(); await Promise.all([daemon.close(), new Promise<void>(resolve => { agent.close(() => resolve()); })]); }
