import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import type { ScenarioRevision, ScenarioV2 } from "../../src/evaluations/protocol";
import { expect } from "./fixtures";

export interface AgentTurn { replayRunId: string; conversationId: string; userMessage: string; messages: Array<{ role: string; content: string }>; conversationTurn: { index: number } }
export interface AgentReply { reply: string; tools?: string[]; failed?: string[]; conversationId?: string }
/** `null` answers without a trace. A string that starts with "hang" never answers. */
export type AgentBehavior = (turn: AgentTurn) => AgentReply | null | "hang";

/** Exports one finished trace, as an instrumented agent does before it answers. */
export async function exportTurn(daemon: string, turn: AgentTurn, { reply, tools = [], failed = [], conversationId = turn.conversationId }: AgentReply): Promise<string> {
  const traceId = randomBytes(16).toString("hex"), root = randomBytes(8).toString("hex"), time = String(BigInt(Date.now()) * 1_000_000n);
  const attributes = (values: Record<string, string>) => Object.entries({ "runphantom.event.id": turn.replayRunId, "runphantom.conversation.id": conversationId, "ai.telemetry.metadata.runphantom.eventName": "Support agent", ...values }).map(([key, stringValue]) => ({ key, value: { stringValue } }));
  const span = (name: string, values: Record<string, string>, error = false, parentSpanId?: string) => ({ traceId, spanId: parentSpanId ? randomBytes(8).toString("hex") : root, parentSpanId, name, startTimeUnixNano: time, endTimeUnixNano: time, status: { code: error ? 2 : 1 }, attributes: attributes(values) });
  const spans = [span("Support agent", { "runphantom.span.kind": "agent_root", "runphantom.input": turn.userMessage, "runphantom.output": reply }),
    span("chat", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Let me check." }] }]) }, false, root),
    ...[...tools, ...failed].map(name => span(name, { "ai.operationId": "ai.toolCall", "ai.toolCall.name": name, "ai.toolCall.args": '{"orderId":"4471"}' }, failed.includes(name), root))];
  const response = await fetch(`${daemon}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
  expect(response.ok).toBe(true);
  return traceId;
}

/** A free local agent that the owner registered and allowed, on a real port. */
export async function withAgent(profile: string, daemon: string, behavior: AgentBehavior, work: (calls: AgentTurn[]) => Promise<void>): Promise<void> {
  const calls: AgentTurn[] = [], errors: unknown[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      let raw = ""; for await (const chunk of request) raw += String(chunk);
      const turn = JSON.parse(raw) as AgentTurn; calls.push(turn);
      const answer = behavior(turn);
      if (answer === "hang") return;
      if (answer) await exportTurn(daemon, turn, answer);
      response.writeHead(200, { "Content-Type": "application/json" }).end('{"status":"completed"}');
    })().catch(error => { errors.push(error); response.writeHead(500).end(); });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/chat`, directory = path.join(profile, ".runphantom");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory, "agents.json"), JSON.stringify({ "support-agent": { url } }), { mode: 0o600 });
    await writeFile(path.join(directory, "dataset-execution-policy.json"), JSON.stringify({ version: 1, enabled: true, endpoints: [{ endpointName: "support-agent", url, revision: "r1", enabled: true, costAccount: "support",
      costMode: "free_local", maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 4 }] }), { mode: 0o600 });
    await work(calls);
    expect(errors).toEqual([]);
  } finally { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
}

export const refund: ScenarioV2 = { format: "runphantom-scenario/v2", name: "Refund needs a confirmation", turns: [
  { user: "Can I return order 4471?", rules: [{ kind: "tools", operation: "exact", names: ["lookup_order"] }, { kind: "errors", max: 0 }] },
  { user: "How much would I get back?", rules: [{ kind: "output", operation: "contains", value: "$129" }, { kind: "budget", metric: "toolCalls", max: 0 }, { kind: "errors", max: 0 }] },
  { user: "Yes, please refund it.", rules: [{ kind: "tools", operation: "exact", names: ["issue_refund"] }, { kind: "errors", max: 0 }] },
] };
export const correct = [{ reply: "Order 4471 can be returned.", tools: ["lookup_order"] }, { reply: "You would get $129 back. Shall I refund it?" }, { reply: "Done. $129 is on its way to your card.", tools: ["issue_refund"] }];

export async function saveConversation(request: APIRequestContext, daemon: string, scenario: ScenarioV2 = refund): Promise<ScenarioRevision> {
  const response = await request.post(`${daemon}/api/evaluations/scenarios`, { data: scenario });
  expect(response.status()).toBe(201);
  return response.json() as Promise<ScenarioRevision>;
}
export async function fits(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll<HTMLElement>(".evaluation-page, .evaluation-workspace")].every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
}
