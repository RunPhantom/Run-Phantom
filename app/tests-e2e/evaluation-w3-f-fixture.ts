import type { APIRequestContext } from "@playwright/test";
import type { StandingCheck, StandingCheckDraft } from "../../src/evaluations/standing-protocol";
import { expect } from "./fixtures";

type Attributes = Record<string, string | boolean>;
export interface LiveRun { id: string; agent?: string; input?: string; output?: string | null; at?: number; failing?: { tool: string; message: string; type?: string }; refunds?: number; unfinished?: boolean }
export const liveRunId = (id: string) => Buffer.from(id).toString("hex").padStart(32, "0").slice(-32);

/** An invented refund shop. `at` is when the run started. */
export async function captureLive(request: APIRequestContext, url: string, runs: readonly LiveRun[]): Promise<void> {
  const resourceSpans = runs.map(({ id, agent = "support-agent", input = "Refund order 4471, please.", output = "Your refund is on its way.", at = Date.now() - 2_000, failing, refunds = 1, unfinished }) => {
    const traceId = liveRunId(id), span = (slot: number, name: string, from: number, to: number, attributes: Attributes, error?: string) => ({ traceId, spanId: slot.toString(16).padStart(16, "0"), ...(slot > 1 ? { parentSpanId: "0000000000000001" } : {}), name, kind: 1,
      startTimeUnixNano: String(BigInt(Math.round(at + from)) * 1_000_000n), endTimeUnixNano: String(BigInt(Math.round(at + to)) * 1_000_000n), status: error === undefined ? { code: 1 } : { code: 2, message: error },
      attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: typeof value === "boolean" ? { boolValue: value } : { stringValue: value } })) });
    const tool = (slot: number, name: string, error?: string, type?: string) => span(slot, name, slot * 20, slot * 20 + 15, { "ai.operationId": "ai.toolCall", "ai.toolCall.name": name, "ai.toolCall.args": '{"orderId":"4471"}', ...(type ? { "error.type": type } : {}) }, error);
    return { scopeSpans: [{ spans: [
      ...(unfinished ? [] : [span(1, input, 0, 900, { "runphantom.span.kind": "agent_root", "gen_ai.agent.name": agent, "runphantom.event.name": input, "runphantom.input": input, ...(output === null ? {} : { "runphantom.output": output }) })]),
      tool(2, "lookup_order"), ...Array.from({ length: refunds }, (_, index) => tool(3 + index, "issue_refund")), ...(failing ? [tool(20, failing.tool, failing.message, failing.type)] : []),
    ] }] };
  });
  for (let index = 0; index < resourceSpans.length; index += 50) {
    const response = await request.post(`${url}/v1/traces`, { data: { resourceSpans: resourceSpans.slice(index, index + 50) } });
    expect(response.ok(), await response.text()).toBe(true);
  }
}
export async function createLiveCheck(request: APIRequestContext, url: string, draft: Partial<StandingCheckDraft> & Pick<StandingCheckDraft, "rules">): Promise<StandingCheck> {
  const response = await request.post(`${url}/api/evaluations/standing-checks`, { data: { name: "No step fails", agent: null, enabled: true, ...draft } });
  expect(response.status()).toBe(201);
  return response.json() as Promise<StandingCheck>;
}
export async function settled(request: APIRequestContext, url: string, id: string, waiting = 0): Promise<void> {
  await expect.poll(async () => ((await (await request.get(`${url}/api/evaluations/standing-checks/${id}/trend?days=30`)).json()) as { waiting: number }).waiting, { timeout: 30_000 }).toBe(waiting);
}
