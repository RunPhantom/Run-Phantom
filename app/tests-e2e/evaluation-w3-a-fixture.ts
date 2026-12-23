import type { APIRequestContext } from "@playwright/test";
import type { DatasetRevision, Experiment, Rule } from "../../src/evaluations/protocol";
import { expect } from "./fixtures";
import { startEvaluation } from "./evaluation-fixture";

export const REFUND_INPUT = "Please refund order 4471. The parcel arrived damaged.";
/** Invented data. `twice` refunds one order two times, and the others answer the same question. */
export const REFUND_RUNS = { good: "0000000000000000000000000000a001", second: "0000000000000000000000000000a002", twice: "0000000000000000000000000000a003", failed: "0000000000000000000000000000a004", json: "0000000000000000000000000000a005", large: "0000000000000000000000000000a006", fenced: "0000000000000000000000000000a007" } as const;
export type RefundRun = keyof typeof REFUND_RUNS;
type Value = string | number;
const attribute = ([key, value]: [string, Value]) => ({ key, value: typeof value === "string" ? { stringValue: value } : { doubleValue: value } });

export async function captureRefund(request: APIRequestContext, url: string, kind: RefundRun, { id = REFUND_RUNS[kind], name = "Support agent", input = REFUND_INPUT }: { id?: string; name?: string; input?: string } = {}): Promise<string> {
  const base = 1_797_000_000_000 + Object.keys(REFUND_RUNS).indexOf(kind) * 60_000, at = (ms: number) => String(BigInt(base + ms) * 1_000_000n);
  let slot = 0;
  const span = (label: string, start: number, end: number, attributes: Record<string, Value>, more: object = {}) => ({ traceId: id, spanId: `${id.slice(-8)}${(++slot).toString(16).padStart(8, "0")}`, ...(slot === 1 ? {} : { parentSpanId: `${id.slice(-8)}00000001` }), name: label, kind: 1,
    startTimeUnixNano: at(start), endTimeUnixNano: at(end), status: { code: 1 }, attributes: Object.entries({ "ai.telemetry.metadata.runphantom.eventName": name, ...attributes }).map(attribute), ...more });
  const tool = (label: string, start: number, args: unknown, result: unknown, more: object = {}) => span(label, start, start + 180, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": label, "gen_ai.tool.call.arguments": JSON.stringify(args), "gen_ai.tool.call.result": typeof result === "string" ? result : JSON.stringify(result) }, more);
  const receipt = JSON.stringify({ status: "refunded", refund: { amountUsd: 129, orderId: "4471" }, items: [{ sku: "LAMP-2", price: 129 }] });
  const reply = kind === "json" ? receipt : kind === "fenced" ? `Here is the receipt:\n\n\`\`\`json\n${receipt}\n\`\`\`\n` : kind === "failed" ? "I could not refund this order right now." : "Done. I refunded $129 to your original card.";
  const request_ = { good: "req-81", second: "req-92", twice: "req-103", failed: "req-114", json: "req-125", large: "req-136", fenced: "req-147" }[kind], refund = { orderId: "4471", amountUsd: 129, requestId: request_ };
  const tokens = kind === "twice" ? 6310 : 2450;
  const report = { name: "runphantom.check", timeUnixNano: at(900), attributes: ([["runphantom.check.name", "refund-matches-ledger"], ["runphantom.check.result", kind === "twice" ? "fail" : "pass"], ["runphantom.check.score", kind === "twice" ? 0 : 1], ["runphantom.check.reason", kind === "twice" ? "The ledger shows two refunds for order 4471" : "One refund found"]] as Array<[string, Value]>).map(attribute) };
  const spans = [
    span(name, 0, 1000 + (kind === "twice" ? 900 : 0), { "runphantom.span.kind": "agent_root", "runphantom.input": input, "runphantom.output": reply }, { events: [report] }),
    tool("lookup_order", 60, { orderId: "4471" }, kind === "large" ? { rows: "x".repeat(1024 * 1024) } : { orderId: "4471", status: "delivered", totalUsd: 129 }),
    tool("check_refund_policy", 260, { orderId: "4471", reason: "damaged" }, { allowed: true, maxUsd: 200 }),
    tool("issue_refund", 460, refund, kind === "failed" ? { error: "Ledger timeout" } : { status: "ok", refundId: "rf_1" }, kind === "failed" ? { status: { code: 2, message: "Ledger timeout" } } : {}),
    ...(kind === "twice" ? [tool("issue_refund", 700, refund, { status: "ok", refundId: "rf_2" })] : []),
    span("chat", 900, 980, { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-4.1-mini", "gen_ai.usage.input_tokens": tokens - 100, "gen_ai.usage.output_tokens": 100, "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: reply }] }]) }),
  ];
  const response = await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(response.ok(), await response.text()).toBe(true);
  return id;
}

export async function refundDataset(request: APIRequestContext, url: string, cases: Array<{ name: string; rules: Rule[]; input?: string; sourceRunId?: string; tags?: string[] }>, name = "Refund cases"): Promise<DatasetRevision> {
  const created = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name } })).json() as DatasetRevision;
  const saved = await request.put(`${url}/api/evaluations/datasets/${created.datasetId}`, { data: { expectedVersion: 1, cases: cases.map(item => ({ ...(item.sourceRunId ? {} : { input: REFUND_INPUT }), ...item })) } });
  expect(saved.status(), await saved.text()).toBe(201);
  return saved.json() as Promise<DatasetRevision>;
}
/** Grades runs in finished experiments, which is what makes them good runs. */
export async function markGood(request: APIRequestContext, url: string, ids: readonly string[]): Promise<Experiment[]> {
  const revision = await refundDataset(request, url, [{ name: "Refund is confirmed", rules: [{ kind: "output", operation: "contains", value: "$129" }] }], "Reference");
  const experiments: Experiment[] = [];
  for (const id of ids) experiments.push(await startEvaluation(request, url, revision, id, "Reference"));
  return experiments;
}
export const latest = async (request: APIRequestContext, url: string, datasetId: string): Promise<DatasetRevision> => (await request.get(`${url}/api/evaluations/datasets/${datasetId}`)).json();
