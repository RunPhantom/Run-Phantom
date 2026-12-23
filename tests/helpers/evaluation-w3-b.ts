import type { AgentContext, RubricRule, Snapshot } from "../../src/evaluations/protocol";

export const INPUT = "Please refund order ord_4471.";
export const REPLY = "Done. I refunded $129 for ord_4471.";
export const PROMPT = "You are a refund agent. Always check the refund policy before you issue a refund.";
export const rule = (changes: Partial<RubricRule> = {}): RubricRule => ({ kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Refund rules", threshold: 1,
  evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "policy", text: "The refund policy was checked before the refund." }, { id: "once", text: "The order was refunded at most once." }], ...changes });
export const context = (values: string[] = [PROMPT]): AgentContext => ({ systemPrompt: values.length ? { status: "available", values } : { status: "missing", values }, messages: { status: "available", earlier: [], later: [] } });
export function tool(spanId: string, name: string, at: number, args: unknown, result: unknown): Snapshot["tools"][number] {
  return { spanId, name, startedAt: at, endedAt: at + 5, error: false, arguments: { status: "available", source: "inputPayload", value: args }, result: { status: "available", source: "outputPayload", format: "json", value: result } };
}
/** A finished run with two tool steps. `runId` also names its steps, so that two runs never share a step. */
export function snapshot(runId = "run", changes: Partial<Snapshot> = {}): Snapshot {
  const tools = changes.tools ?? [tool(`${runId}-lookup`, "lookup_order", 10, { orderId: "ord_4471" }, { status: "paid", amountUsd: 129 }), tool(`${runId}-refund`, "issue_refund", 20, { orderId: "ord_4471", amountUsd: 129 }, { ok: true })];
  return { version: 1, runId, runName: "Refund agent", capturedAt: 1, complete: true, warnings: [], input: INPUT, output: { value: REPLY, spanId: `${runId}-root`, source: "agentRoot", complete: true },
    tools, toolsComplete: true, toolInventory: "reconciled", agentCalls: "recorded", models: [], redacted: false, truncated: false, context: context(),
    metrics: { inputTokens: 1, outputTokens: 1, totalTokens: 2, durationMs: 30, costUsd: null, toolCalls: tools.length, errorSpans: 0 }, ...changes };
}
export type Met = "yes" | "no" | "unknown";
export const answers = (...met: Met[]) => met.map((value, index) => ({ id: `R${index + 1}`, note: `Note ${index + 1}`, step: 0, met: value }));
export const openai = (requirements: unknown, usage: object | null = { prompt_tokens: 1000, completion_tokens: 100 }) => Response.json({ model: "gpt-6-luna", ...(usage ? { usage } : {}),
  choices: [{ message: { role: "assistant", content: JSON.stringify({ requirements }) }, finish_reason: "stop" }] });
export const anthropic = (requirements: unknown) => Response.json({ type: "message", role: "assistant", model: "claude-sonnet-4-6", stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100 },
  content: [{ type: "text", text: JSON.stringify({ requirements }) }] });
export interface Sent { url: string; body: any; raw: string }
export function provider(reply: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch = (async (url: unknown, init: RequestInit) => { const raw = String(init.body), call = { url: String(url), raw, body: JSON.parse(raw) }; sent.push(call); return reply(call); }) as typeof globalThis.fetch;
  return { sent, fetch };
}
