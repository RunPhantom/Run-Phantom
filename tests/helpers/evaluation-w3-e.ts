import { randomBytes, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getDrizzleDb, insertSpan, upsertRun } from "../../src/db";
import type { ConversationAgent, TurnRequest } from "../../src/evaluations/conversation-agent";
import type { ConversationRequest, ConversationRun, Rule, ScenarioRevision, ScenarioV2 } from "../../src/evaluations/protocol";
import type { ConversationRuntime } from "../../src/evaluations/conversation-runtime";
import { createTraceWait } from "../../src/evaluations/trace-wait";
import { EvaluationError } from "../../src/evaluations/validation";

export const contains = (value: string): Rule => ({ kind: "output", operation: "contains", value });
export const onlyTools = (...names: string[]): Rule => ({ kind: "tools", operation: "exact", names });
export const noTools: Rule = { kind: "budget", metric: "toolCalls", max: 0 };
export const noErrors: Rule = { kind: "errors", max: 0 };
export const talk = (turns: ScenarioV2["turns"], name = "Refund"): ScenarioV2 => ({ format: "runphantom-scenario/v2", name, turns });

export interface Reply {
  reply?: string | null; tools?: Array<string | { name: string; error?: boolean; args?: string }>;
  /** What the trace says it was asked, and in which conversation, when that is not the truth. */
  input?: string; conversationId?: string | null; eventId?: string; traceId?: string; startedAt?: number;
  /** False for an exporter that records only the agent. Nothing then shows that a tool did not run. */
  modelCall?: boolean;
  /** What a first model call wrote before it asked for the tools. */
  before?: string;
  /** The model call failed, and the agent answered all the same. */
  modelFails?: true;
}
/** Records a finished trace of one turn, as an instrumented agent would. */
export function capture(turn: TurnRequest, { before, reply = "Done.", tools = [], input = turn.messages.at(-1)!.content, conversationId = turn.conversationId, eventId = turn.turnId, traceId = randomBytes(16).toString("hex"), startedAt = Date.now(), modelCall = reply !== null, modelFails }: Reply = {}): string {
  upsertRun({ id: traceId, event_id: eventId, name: "Agent", ...(conversationId === null ? {} : { convo_id: conversationId }), started_at: startedAt, last_updated_at: startedAt });
  const span = (fields: Partial<Parameters<typeof insertSpan>[0]>) => insertSpan({ id: randomBytes(8).toString("hex"), run_id: traceId, name: "step", status: "OK",
    start_time_ms: startedAt, end_time_ms: startedAt, duration_ms: 0, attributes: "{}", ...fields } as Parameters<typeof insertSpan>[0]);
  const root = randomBytes(8).toString("hex");
  span({ id: root, name: "Agent", span_type: "AGENT_ROOT", input_payload: input, ...(reply === null ? {} : { output_payload: reply }) });
  if (modelCall) span({ name: "chat", span_type: "LLM_GENERATION", parent_span_id: root, ...(modelFails ? { status: "ERROR" } : {}), attributes: JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Let me check." }] }]) }) });
  if (before !== undefined) span({ name: "chat", span_type: "LLM_GENERATION", parent_span_id: root, attributes: JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant",
    parts: [{ type: "text", content: before }, ...tools.map(tool => ({ type: "tool_call", name: typeof tool === "string" ? tool : tool.name, arguments: {} }))] }]) }) });
  tools.forEach(tool => addTool(traceId, root, tool, startedAt));
  return traceId;
}
export function addTool(traceId: string, root: string | undefined, tool: string | { name: string; error?: boolean; args?: string }, at = Date.now()): void {
  const { name, error = false, args = "{}" } = typeof tool === "string" ? { name: tool } : tool;
  insertSpan({ id: randomBytes(8).toString("hex"), run_id: traceId, parent_span_id: root, name, span_type: "TOOL_CALL", status: error ? "ERROR" : "OK", input_payload: args, output_payload: "{}",
    start_time_ms: at, end_time_ms: at, duration_ms: 0, attributes: JSON.stringify({ "ai.operationId": "ai.toolCall", "ai.toolCall.name": name }) } as Parameters<typeof insertSpan>[0]);
  // Every way of capturing steps also writes their run.
  getDrizzleDb().$client.query("UPDATE runs SET last_updated_at=last_updated_at WHERE id=?").run(traceId);
}

export type Behavior = (turn: TurnRequest, signal: AbortSignal) => Reply | null | Promise<Reply | null>;
/** Null means that the agent answered but no trace was captured. */
export function fakeAgent(behavior: Behavior) {
  const calls: TurnRequest[] = [], state = { refusal: null as string | null, answer: "answered" as "answered" | "failed" | "unreadable" };
  const agent: ConversationAgent = { policyDigest: "b".repeat(64), refusal: () => state.refusal, async send(turn, signal) {
    calls.push(structuredClone(turn));
    const reply = await behavior(turn, signal);
    if (reply) capture(turn, reply);
    return state.answer;
  } };
  return { agent, calls, state };
}
export function authority() {
  let generation: symbol | null = Symbol();
  const capture = () => { if (!generation) throw new EvaluationError("Clearing", 409); return generation; };
  return { capture, assertCurrent(value: symbol) { if (value !== capture()) throw new EvaluationError("Workspace changed", 409); }, fence() { generation = null; }, open() { generation = Symbol(); } };
}
export const requestFor = (revision: ScenarioRevision, changes: Partial<ConversationRequest> = {}): ConversationRequest =>
  ({ scenarioId: revision.scenarioId, version: revision.version, hash: revision.hash, endpointName: "agent", policyDigest: "b".repeat(64), operationKey: randomUUID(), allowSideEffects: true, ...changes });
export async function finished(runtime: ConversationRuntime, id: string, ms = 5000): Promise<ConversationRun> {
  const deadline = Date.now() + ms;
  for (;;) {
    const run = runtime.get(id);
    if (run.status !== "running" && run.status !== "queued") return run;
    if (Date.now() > deadline) throw new Error(`Still ${run.status} after ${ms} ms`);
    await Bun.sleep(5);
  }
}
export const rows = (db: Database, sql: string) => db.query(sql).all();
/** The daemon looks five times a second. Looking more often changes nothing but the time a test takes. */
export const quickTraceWait = (database: () => Database) => createTraceWait(database, { now: () => performance.now(), sleep: ms => Bun.sleep(Math.min(ms, 5)) });
