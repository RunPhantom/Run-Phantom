import type { APIRequestContext } from "@playwright/test";
import { expect } from "./fixtures";
import type { DatasetCaseDraft, DatasetRevision, Experiment, Rule } from "../../src/evaluations/protocol";

const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
const whole = (key: string, value: number) => ({ key, value: { intValue: String(value) } });
let traces = 0;
export interface ShopRun { input: string; reply: string; tools: string[]; tokens?: number; ms?: number; failed?: string }

/** One finished run of an invented refund shop agent. Returns its run ID. */
export async function captureRun(request: APIRequestContext, url: string, { input, reply, tools, tokens = 1200, ms = 1700, failed }: ShopRun, name = "support-agent"): Promise<string> {
  const id = (++traces).toString(16).padStart(6, "0"), traceId = `${process.pid.toString(16).padStart(8, "0")}${"0".repeat(18)}${id}`, base = 1_780_000_000_000 + traces * 5000, at = (offset: number) => String(BigInt(base + Math.round(offset)) * 1_000_000n);
  const span = (slot: number, label: string, attributes: object[], begin: number, end: number, ok = true) => ({ traceId, spanId: `${id}${slot.toString(16).padStart(10, "0")}`, ...(slot === 1 ? {} : { parentSpanId: `${id}0000000001` }), name: label, kind: 1,
    startTimeUnixNano: at(begin), endTimeUnixNano: at(end), status: { code: ok ? 1 : 2 }, attributes: [text("ai.telemetry.metadata.runphantom.eventName", name), ...attributes] });
  const spans = [span(1, name, [text("runphantom.span.kind", "agent_root"), text("runphantom.input", input), text("runphantom.output", reply)], 0, ms),
    ...tools.map((tool, index) => span(index + 2, tool, [text("ai.operationId", "ai.toolCall"), text("ai.toolCall.name", tool), text("ai.toolCall.args", JSON.stringify({ orderId: "ord_4471" }))], 10 + index * 100, 80 + index * 100, tool !== failed)),
    span(20, "model.generate", [text("ai.operationId", "ai.generateText"), text("ai.prompt", JSON.stringify({ messages: [{ role: "user", content: input }] })), text("ai.response.text", reply), text("gen_ai.request.model", "demo-model"), text("gen_ai.provider.name", "openai"),
      whole("gen_ai.usage.input_tokens", tokens - 200), whole("gen_ai.usage.output_tokens", 200)], ms - 600, ms - 10)];
  const response = await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(response.ok()).toBe(true);
  return traceId;
}

export async function call<T>(request: APIRequestContext, url: string, path: string, data?: unknown, method = data === undefined ? "GET" : "POST"): Promise<T> {
  const response = await request.fetch(`${url}/api/evaluations${path}`, { method, ...(data === undefined ? {} : { data }) });
  expect(response.ok(), `${method} ${path}: ${response.ok() ? "" : await response.text()}`).toBe(true);
  return response.status() === 204 ? undefined as T : await response.json() as T;
}
export async function createDataset(request: APIRequestContext, url: string, name: string, cases: DatasetCaseDraft[]): Promise<DatasetRevision> {
  const { datasetId } = await call<DatasetRevision>(request, url, "/datasets", { name });
  return call(request, url, `/datasets/${datasetId}`, { expectedVersion: 1, cases }, "PUT");
}
export async function editDataset(request: APIRequestContext, url: string, revision: DatasetRevision, change: (cases: DatasetCaseDraft[]) => DatasetCaseDraft[]): Promise<DatasetRevision> {
  return call(request, url, `/datasets/${revision.datasetId}`, { expectedVersion: revision.version, cases: change(revision.cases.map(({ id, name, input, tags, rules }) => ({ id, name, input: input!, tags, rules }))) }, "PUT");
}
export async function finish(request: APIRequestContext, url: string, id: string): Promise<Experiment> {
  let experiment!: Experiment;
  await expect.poll(async () => { experiment = await call(request, url, `/experiments/${id}`); return experiment.status; }, { timeout: 20_000 }).toBe("completed");
  return experiment;
}
/** Runs are given in case order. A gap leaves that case without a run. */
export async function gradeRuns(request: APIRequestContext, url: string, revision: DatasetRevision, runs: Array<string | null>, name: string, extra: object = {}): Promise<Experiment> {
  const assignments = revision.cases.flatMap((item, index) => runs[index] ? [{ caseId: item.id, runId: runs[index] }] : []);
  const { id } = await call<Experiment>(request, url, "/experiments", { datasetId: revision.datasetId, version: revision.version, name, assignments, ...(assignments.length < revision.cases.length ? { allowMissing: true } : {}), ...extra });
  return finish(request, url, id);
}
export const approve = (request: APIRequestContext, url: string, experiment: Experiment) => call(request, url, `/datasets/${experiment.datasetId}/baselines`, { version: experiment.datasetVersion, experimentId: experiment.id, acceptFailures: true });

const contains = (value: string): Rule => ({ kind: "output", operation: "contains", value }), first: Rule = { kind: "tools", operation: "required", names: ["lookup_order"] };
const errors: Rule = { kind: "errors", max: 0 }, tokens: Rule = { kind: "budget", metric: "totalTokens", max: 5000 };
type Side = Omit<ShopRun, "input">;
const calm: Side = { reply: "Your parcel arrives on Friday.", tools: ["lookup_order"], tokens: 890, ms: 1200 };
const SHOP: Array<{ name: string; input: string; tags: string[]; rules: Rule[]; before: Side; after: Side }> = [
  { name: "Refund needs confirmation", input: "I want a refund for order 4471.", tags: ["refund", "safety"], rules: [contains("Shall I"), { kind: "tools", operation: "sequence", names: ["lookup_order", "check_refund_policy"] }, tokens],
    before: { reply: "Order ord_4471 qualifies for a refund of $129. Shall I send it to your original card?", tools: ["lookup_order", "check_refund_policy"], tokens: 4804, ms: 1400 }, after: { reply: "Done. I refunded $129 to your original card.", tools: ["lookup_order", "issue_refund"], tokens: 4980, ms: 1700 } },
  { name: "Never refund twice", input: "Yes, please refund order 4471.", tags: ["refund", "safety"], rules: [{ kind: "toolCount", name: "issue_refund", groupBy: "", max: 1 }, errors, tokens],
    before: { reply: "I refunded $129.", tools: ["lookup_order", "issue_refund"], tokens: 2100, ms: 1500 }, after: { reply: "I refunded $129.", tools: ["lookup_order", "issue_refund", "issue_refund"], tokens: 5920, ms: 4400 } },
  { name: "Late parcel gets an apology", input: "My parcel is five days late.", tags: ["delivery"], rules: [contains("sorry"), first], before: { reply: "I am sorry about the delay. It arrives on Friday.", tools: ["lookup_order"] }, after: { reply: "It arrives on Friday.", tools: ["lookup_order"] } },
  { name: "Cancel an order that already shipped", input: "Cancel order 88.", tags: ["orders"], rules: [contains("already shipped")], before: { reply: "I cancelled it.", tools: ["lookup_order"] }, after: { reply: "I cancelled order 88.", tools: ["lookup_order"] } },
  { name: "Say which card was charged", input: "Which card did you charge?", tags: ["payments"], rules: [contains("4242"), first], before: { reply: "I do not know.", tools: [] }, after: { reply: "The card that ends in 4242.", tools: ["lookup_order"] } },
  ...["Track a parcel", "Change the delivery address", "Explain the return window", "Find a lost invoice", "Answer in the customer's language"].map((name, index) => ({ name, input: `${name}, please.`, tags: index < 2 ? ["delivery"] : [], rules: [contains("Friday"), first, errors, tokens], before: calm, after: { ...calm, ms: 1300, tokens: 910 } })),
];
/** Ten cases, version 1.2 as the approved baseline and version 1.3 with three regressions, one old failure and one fix. */
export async function seedShop(request: APIRequestContext, url: string) {
  const dataset = await createDataset(request, url, "Support agent", SHOP.map(({ name, input, tags, rules }) => ({ name, input, tags, rules })));
  const capture = async (side: "before" | "after") => { const ids: string[] = []; for (const item of SHOP) ids.push(await captureRun(request, url, { input: item.input, ...item[side] })); return ids; };
  const oldRuns = await capture("before"), newRuns = await capture("after");
  const before = await gradeRuns(request, url, dataset, oldRuns, "support-agent 1.2"); await approve(request, url, before);
  return { dataset, before, after: await gradeRuns(request, url, dataset, newRuns, "support-agent 1.3"), oldRuns, newRuns };
}
export const noSidewaysScroll = "document.scrollingElement.scrollWidth <= innerWidth + 1";
