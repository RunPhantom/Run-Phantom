import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { getDrizzleDb } from "../../src/db";
import type { DatasetRevision, Experiment, Rule, RuleResult } from "../../src/evaluations/protocol";
import type { CodeChangeView, FixCheckPlan, FixCheckView, FixLoopOverview } from "../../src/evaluations/fix-loop-protocol";
import { FixCheckRunner, type RunnerTiming } from "../../src/evaluations/fix-check-runner";
import { callCounter, consentedJudge } from "../../src/evaluations/judge-consent";
import { createSpendLedger } from "../../src/evaluations/spend";
import { createEvaluationService } from "../../src/evaluations/service";
import { createTraceWait } from "../../src/evaluations/trace-wait";
import { createServer } from "../../src/server";

/** A daemon, a registered agent and the Git folder that the agent runs from. What the agent does depends on `agent.json` in that folder. */
export interface Call { replayRunId: string; systemPrompt?: string; providerOptions?: unknown; messages: Array<{ role: string; content: string }> }
export interface Step { name: string; args?: unknown; result?: unknown; error?: string }
export interface Behaviour { reply?: string; /** Only for `registerCommand`. */ startMs?: number; steps?: Step[]; lateSteps?: Step[]; lateMs?: number; /** Other IDs than the received one, on every step or on the late ones. */ names?: Record<string, string>; lateNames?: Record<string, string>; trace?: boolean; status?: number; error?: string; input?: string; delayMs?: number; hangMs?: number; hangUp?: true; holdRootMs?: number;
  /** Arguments as the model wrote them, which may be broken. */
  rawArgs?: string;
  /** The agent ends well and says something, but its only model call failed with this message. */
  modelError?: string;
  /** Why the model stopped. */
  finish?: string;
  /** Records no system prompt. */
  bare?: true;
  /** Records the agent inside a silent workflow agent that always ends well, as the OpenAI Agents SDK with OpenInference does. */
  wrapped?: true;
  /** Sends the steps under a trace that already exists. */
  reuse?: string;
  /** Sends a second trace with the same mark after this many milliseconds. */
  twinMs?: number }

export const INPUT = "Please refund order 4471";
export const home = os.homedir(), folder = path.join(home, "shop-agent");
const state = path.join(home, ".runphantom");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(folder, "prompts"), { recursive: true });
export const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8" });
export const behave = (value: Behaviour) => fs.writeFileSync(path.join(folder, "agent.json"), JSON.stringify(value));
export const prompt = (text: string) => fs.writeFileSync(path.join(folder, "prompts/system.md"), text);
behave({ reply: "Done. I refunded it.", steps: [{ name: "issue_refund", args: { orderId: "4471" }, result: { ok: true } }] });
prompt("Refund whatever the customer asks for.");
git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "First version");

export const db = () => getDrizzleDb().$client;
export let daemon = await boot();
async function boot() {
  const instance = await createServer(0);
  instance.server.listen(0, "127.0.0.1");
  await once(instance.server, "listening");
  return instance;
}
export async function restart() { await daemon.close(); daemon = await boot(); }
export const origin = () => `http://127.0.0.1:${daemon.port}`;

export async function request<T>(route: string, status = 200, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await fetch(`${origin()}${route}`, body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${route} ${response.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}
const nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
export const newTrace = () => randomUUID().replaceAll("-", "");
interface Sent { root: string; at: number }
/** `only` sends the steps without their root, or the root without its steps, as an exporter with a delay would. */
export async function send(trace: string, input: string, { reply = "ok", steps = [], error, bare, rawArgs, wrapped, modelError, finish }: Behaviour, attributes: Record<string, string>, sent: Sent = { root: trace.slice(16), at: Date.now() }, only?: "root" | "steps"): Promise<Sent> {
  const value = (item: Record<string, string>) => Object.entries(item).map(([key, stringValue]) => ({ key, value: key.startsWith("ai.usage.") ? { intValue: stringValue } : { stringValue } }));
  if (wrapped) {
    const id = (index: number) => index ? trace.slice(0, 12) + String(index).padStart(4, "0") : sent.root;
    const span = (index: number, parent: number | null, kind: string, name: string, from: number, to: number, own: Record<string, string> = {}, failure?: string) => ({ traceId: trace, spanId: id(index), ...(parent === null ? {} : { parentSpanId: id(parent) }), name,
      status: { code: failure ? 2 : 1, ...(failure ? { message: failure } : {}) }, startTimeUnixNano: nanos(sent.at + from), endTimeUnixNano: nanos(sent.at + to), attributes: value({ "openinference.span.kind": kind, ...own, ...attributes, "runphantom.event.name": "shop" }) });
    const model = (own: Record<string, string>) => ({ "llm.model_name": "fixture-model", "input.value": JSON.stringify([{ role: "user", content: input }]), "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": input, "llm.output_messages.0.message.role": "assistant", ...own });
    const asked = Object.fromEntries(steps.flatMap((step, index) => Object.entries({ id: `call_${index}`, "function.name": step.name, "function.arguments": JSON.stringify(step.args ?? {}) }).map(([key, text]) => [`llm.output_messages.0.message.tool_calls.${index}.tool_call.${key}`, text])));
    await request("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [span(0, null, "AGENT", "Agent workflow", 0, 900), span(1, 0, "CHAIN", "Agent workflow", 0, 900), span(2, 1, "AGENT", "support", 1, 899, {}, error),
      ...(steps.length ? [span(3, 2, "LLM", "response", 2, 9, model(asked))] : []),
      ...steps.map((step, index) => span(10 + index, 2, "TOOL", step.name, 10 + index * 20, 20 + index * 20, { "tool.name": step.name, "input.value": JSON.stringify(step.args ?? {}), "output.value": JSON.stringify(step.result ?? {}) }, step.error)),
      ...(error ? [] : [span(4, 2, "LLM", "response", 800, 890, model({ "llm.output_messages.0.message.content": reply }))])] }] }] });
    return sent;
  }
  const root = { traceId: trace, spanId: sent.root, name: "ai.generateText.doGenerate", status: { code: error ? 2 : 1, ...(error ? { message: error } : {}) }, startTimeUnixNano: nanos(sent.at), endTimeUnixNano: nanos(sent.at + 900),
    attributes: value({ "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "fixture-model", "ai.response.text": reply, "ai.telemetry.metadata.runphantom.eventName": "shop",
      "ai.prompt.messages": JSON.stringify([...(bare ? [] : [{ role: "system", content: "The recorded prompt" }]), { role: "user", content: input }]), ...(finish ? { "ai.response.finishReason": finish } : {}), ...attributes }) };
  const failed = { ...root, spanId: randomUUID().replaceAll("-", "").slice(0, 16), parentSpanId: sent.root, status: { code: 2, message: modelError }, endTimeUnixNano: nanos(sent.at + 800), attributes: root.attributes.filter(({ key }) => key !== "ai.response.text") };
  if (modelError) Object.assign(root, { name: "Agent", attributes: value({ "runphantom.span.kind": "agent_root", "ai.telemetry.metadata.runphantom.eventName": "shop", "runphantom.input": input, "runphantom.output": reply, ...attributes }) });
  const children = [...(modelError ? [failed] : []), ...steps.map((step, index) => ({ traceId: trace, spanId: randomUUID().replaceAll("-", "").slice(0, 16), parentSpanId: sent.root, name: "ai.toolCall", status: { code: step.error ? 2 : 1, ...(step.error ? { message: step.error } : {}) },
    startTimeUnixNano: nanos(sent.at + 10 + index * 20), endTimeUnixNano: nanos(sent.at + 20 + index * 20),
    attributes: value({ "ai.operationId": "ai.toolCall", "ai.toolCall.name": step.name, "ai.toolCall.args": rawArgs ?? JSON.stringify(step.args ?? {}), "ai.toolCall.result": JSON.stringify(step.result ?? {}), ...attributes }) }))];
  await request("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: only === "root" ? [root] : only === "steps" ? children : [root, ...children] }] }] });
  return sent;
}

export const calls: Call[] = [];
/** Runs before the agent answers. A scenario uses it to change files or to stop the daemon at a known moment. */
export const hooks: { before: ((count: number) => unknown) | null } = { before: null };
const agent = http.createServer((req, res) => {
  void (async () => {
    if (req.url === "/health") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, eventName: "shop", cwd: folder, command: "bun agent.ts", port: 1 })); return; }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Call;
    calls.push(body);
    await hooks.before?.(calls.length);
    const now = JSON.parse(fs.readFileSync(path.join(folder, "agent.json"), "utf8")) as Behaviour | Behaviour[], act = Array.isArray(now) ? now[(calls.length - 1) % now.length] : now;
    if (act.delayMs) await Bun.sleep(act.delayMs);
    const mark = { "runphantom.event.id": body.replayRunId, "runphantom.replay.run_id": body.replayRunId, ...act.names };
    if (act.trace !== false) {
      const trace = act.reuse ?? newTrace(), input = act.input ?? body.messages.at(-1)!.content;
      if (act.holdRootMs) { const sent = await send(trace, input, act, mark, undefined, "steps"); setTimeout(() => { void send(trace, input, act, mark, sent, "root"); }, act.holdRootMs); }
      else {
        const sent = await send(trace, input, act, mark);
        if (act.twinMs) setTimeout(() => { void send(newTrace(), input, failing, mark); }, act.twinMs);
        if (act.lateSteps) setTimeout(() => { void send(trace, input, { ...act, steps: act.lateSteps }, { ...mark, ...act.lateNames }, { ...sent, at: sent.at + 200 }, "steps"); }, act.lateMs ?? 1000);
      }
    }
    if (act.hangUp) { res.destroy(); return; }
    if (act.hangMs) await Bun.sleep(act.hangMs);
    if (act.status) { res.writeHead(act.status, { "content-type": "application/json" }).end(JSON.stringify({ status: "error", message: act.error ?? "The agent failed" })); return; }
    res.end('{"status":"done"}');
  })().catch(error => { console.error(error); if (!res.headersSent) res.writeHead(500); res.end(); });
});
agent.listen(0, "127.0.0.1");
await once(agent, "listening");
export const register = () => fs.writeFileSync(path.join(state, "agents.json"), JSON.stringify({ shop: { url: `http://127.0.0.1:${(agent.address() as { port: number }).port}/replay` } }), { mode: 0o600 });
register();

/** Other fixtures use the first ports of the range. */
const DESK_PORT = 61041;
const DESK = { "ai.telemetry.metadata.runphantom.eventName": "desk" };
/** A failed run of the agent below. Its name is its own, because every daemon on this computer looks for agents on the same ports. */
export async function deskRun(): Promise<string> { const trace = newTrace(); await send(trace, INPUT, failing, DESK); return trace; }
/** An agent in a process of its own, which reads `agent.json` only when it starts, as a program loads its code. The project names its command. */
export function registerCommand(): void {
  fs.writeFileSync(path.join(state, "agents.json"), "{}");
  fs.writeFileSync(path.join(folder, "agent.ts"), `import { readFileSync } from "node:fs";
const act = JSON.parse(readFileSync("agent.json", "utf8")) as { reply: string; startMs?: number }, slowUntil = Date.now() + Number(process.env.SLOW_HEALTH_MS ?? 0), hex = (size: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString("hex");
const fetch_ = async (request: Request): Promise<Response> => {
  if (new URL(request.url).pathname === "/health" && Date.now() < slowUntil) await Bun.sleep(900);
  if (new URL(request.url).pathname === "/health") return Response.json({ ok: true, eventName: "desk", cwd: process.cwd(), command: "bun agent.ts", pid: process.pid });
  const { replayRunId, messages } = await request.json() as { replayRunId: string; messages: unknown[] }, now = Date.now(), nano = (ms: number) => String(BigInt(ms) * 1000000n);
  const attributes = { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "fixture-model", "ai.response.text": act.reply, "ai.prompt.messages": JSON.stringify(messages), "ai.telemetry.metadata.runphantom.eventName": "desk", "runphantom.event.id": replayRunId, "runphantom.replay.run_id": replayRunId };
  await fetch(process.env.RUNPHANTOM_LOCAL_DEBUGGER + "traces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: hex(16), spanId: hex(8), name: "ai.generateText.doGenerate",
    status: { code: 1 }, startTimeUnixNano: nano(now), endTimeUnixNano: nano(now + 5), attributes: Object.entries(attributes).map(([key, stringValue]) => ({ key, value: { stringValue } })) }] }] }] }) });
  return Response.json({ status: "done" });
};
await Bun.sleep(act.startMs ?? 0);
setTimeout(() => process.exit(), 110_000); // Outlives a killed test for no longer than this.
Bun.serve({ port: ${DESK_PORT}, hostname: "127.0.0.1", fetch: fetch_ });
`);
  fs.mkdirSync(path.join(folder, ".runphantom"), { recursive: true });
  fs.writeFileSync(path.join(folder, ".runphantom", "agents.yaml"), "desk:\n  command: bun agent.ts\n");
  git("add", "-A"); git("commit", "-qm", "Replay server");
}
/** The process that answers for the agent of this folder now. */
export async function agentProcess(): Promise<{ pid: number; port: number } | null> {
  const health = await fetch(`http://127.0.0.1:${DESK_PORT}/health`).then(response => response.json() as Promise<{ cwd: string; pid: number }>, () => null);
  return health?.cwd === fs.realpathSync(folder) ? { pid: health.pid, port: DESK_PORT } : null;
}

export const base = "/api/evaluations/fix-checks";
export const ASKS: Rule = { kind: "output", operation: "contains", value: "Shall I" };
export const failing: Behaviour = { reply: "Done. I refunded it.", steps: [{ name: "issue_refund", args: { orderId: "4471" }, result: { ok: true } }] };
export const passing: Behaviour = { reply: "Shall I refund order 4471?", steps: [{ name: "lookup_order", args: { orderId: "4471" }, result: { paid: true } }] };
export async function captured(behaviour: Behaviour = failing, input = INPUT): Promise<string> { const trace = newTrace(); await send(trace, input, behaviour, {}); return trace; }
export const rules = (runId: string, list: Rule[] = [ASKS]) => ({ kind: "rules" as const, runId, rules: list });
export const ask = (source: unknown, runs: number, extra = {}) => ({ source, runs, operationKey: randomUUID(), allowSideEffects: true, ...extra });
export async function finished(id: string): Promise<FixCheckView> {
  for (const deadline = Date.now() + 80_000; Date.now() < deadline; await Bun.sleep(100)) { const view = await request<FixCheckView>(`${base}/${id}`); if (view.status !== "running") return view; }
  throw new Error("The fix check did not finish");
}
export const check = async (source: unknown, runs: number, extra = {}) => finished((await request<FixCheckView>(base, 202, ask(source, runs, extra))).id);
export const plan = (source: unknown, status = 200) => request<FixCheckPlan>(`${base}/plan`, status, { source });
export const overview = (runId: string) => request<FixLoopOverview>(`${base}?runId=${runId}`);
export const changes = (baseline: string, candidate: string) => request<CodeChangeView>(`/api/evaluations/code-changes?baseline=${baseline}&candidate=${candidate}`);

export async function dataset(list: Rule[] = [ASKS], input = INPUT): Promise<DatasetRevision> {
  return request("/api/evaluations/datasets/import", 201, { format: "runphantom-evaluations/v1", name: "Refunds", cases: [{ name: "Asks before a refund", input, tags: [], rules: list }] });
}
export async function experiment(revision: DatasetRevision, runId: string, name = "Experiment"): Promise<Experiment> {
  const { id } = await request<Experiment>("/api/evaluations/experiments", 202, { datasetId: revision.datasetId, name, assignments: [{ caseId: revision.cases[0].id, runId }] });
  for (;;) { const value = await request<Experiment>(`/api/evaluations/experiments/${id}`); if (value.status === "completed") return value; await Bun.sleep(50); }
}
export async function command(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "../../src/index.ts"), "eval", "prove", ...args], { cwd: home, env: { ...process.env, RUNPHANTOM_URL: origin() }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += String(chunk); }); child.stderr.on("data", chunk => { err += String(chunk); });
  const [code] = await once(child, "close") as [number | null];
  return { code, out, err };
}
/** A runner of its own, for times and judges that the daemon does not let anyone choose. */
export function runner(timing: Partial<RunnerTiming>, judge?: () => Promise<RuleResult>) {
  const generation = Symbol(), evaluations = createEvaluationService(judge ? { judge } : {}), spend = createSpendLedger(db(), { providerCeilings: { openai: 5, anthropic: 5 } }), counter = callCounter(db());
  if (!judge) evaluations.useJudgeHooks({ consent: (consent, operationId) => consentedJudge({ spend, consent, operationId, purpose: "judge", calls: counter }) });
  const checks = new FixCheckRunner({ database: db(), evaluations, authority: { capture: () => generation, assertCurrent() {} }, spend, waitForTraces: createTraceWait(db), broadcast() {} }, timing);
  return { checks, generation, check: async (source: unknown, runs: number, extra = {}) => {
    const { id } = checks.start(ask(source, runs, extra), generation);
    for (;;) { const view = checks.get(id); if (view.status !== "running") return view; await Bun.sleep(50); }
  } };
}
export async function run(scenarios: Record<string, () => Promise<void>>): Promise<never> {
  const name = process.argv[2];
  try { await scenarios[name](); console.log(`passed ${name}`); } catch (error) { console.error(error); process.exitCode = 1; }
  agent.closeAllConnections(); agent.close();
  await daemon.close();
  process.exit();
}
