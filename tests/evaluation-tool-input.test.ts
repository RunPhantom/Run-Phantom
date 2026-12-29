import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb, runInTransaction } from "../src/db";
import { toolInputCheck } from "../src/evaluations/checks/tool-input";
import { loadSnapshot } from "../src/evaluations/loader";
import { evaluateRule } from "../src/evaluations/rules";
import { parseOtlpRequest } from "../src/parse";
import { runWith, toolCall } from "./helpers/evaluation-w3-a";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";

let directory: string, previous: string | undefined;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-tool-input-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db"); skipDiskFlushes(getDrizzleDb().$client);
});
beforeEach(() => { clearAll(); });
afterAll(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });

const schema = { type: "object", properties: { orderId: { type: "string" }, amount: { type: "number" } }, required: ["orderId", "amount"], additionalProperties: false };
const fn = (body: unknown) => ({ type: "function", name: "issue_refund", ...body as object });
const AI = "ai.prompt.tools", GEN = "gen_ai.tool.definitions";
/** How each library writes the tools of a model call. */
const DECLARATIONS: Array<[string, Record<string, string | string[]>]> = [
  ["OpenTelemetry", { [GEN]: JSON.stringify([fn({ parameters: schema })]) }],
  ["OpenAI chat", { [GEN]: JSON.stringify([{ type: "function", function: { name: "issue_refund", parameters: schema } }]) }],
  ["Anthropic", { [GEN]: JSON.stringify([{ name: "issue_refund", input_schema: schema }]) }],
  ["Gemini", { [GEN]: JSON.stringify([{ functionDeclarations: [{ name: "issue_refund", parametersJsonSchema: schema }] }]) }],
  ["AI SDK", { [AI]: [JSON.stringify(fn({ inputSchema: schema }))] }],
  ["AI SDK with a wrapped schema", { [AI]: [JSON.stringify(fn({ parameters: { jsonSchema: schema } }))] }],
  ["OpenInference", { "llm.tools.0.tool.json_schema": JSON.stringify({ type: "function", function: { name: "issue_refund", parameters: schema } }) }],
  ["OpenLLMetry", { "llm.request.functions.0.name": "issue_refund", "llm.request.functions.0.parameters": JSON.stringify(schema) }],
];
const capture = (declared: Record<string, string | string[]>, input: unknown) => {
  const sql = getDrizzleDb().$client, run = "a".repeat(32), parsed = parseOtlpRequest(refundTrace(declared, input));
  runInTransaction(() => {
    sql.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,10)").run(run, run);
    for (const step of parsed) sql.query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(run, step.spanId, step.parentSpanId ?? null, step.name, step.spanType, step.status ?? null, step.inputPayload ?? null, step.outputPayload ?? null, step.startTimeMs, step.endTimeMs, JSON.stringify(step.attributes));
  });
  return loadSnapshot("a".repeat(32));
};
const wire = (value: string | string[]) => Array.isArray(value) ? { arrayValue: { values: value.map(stringValue => ({ stringValue })) } } : { stringValue: value };
const span = (id: number, name: string, from: number, attributes: Record<string, string | string[]>) => ({ traceId: "a".repeat(32), spanId: String(id).padStart(16, "0"), ...(id > 1 ? { parentSpanId: "1".padStart(16, "0") } : {}), name, status: { code: 1 },
  startTimeUnixNano: String(from * 1_000_000), endTimeUnixNano: String((id === 1 ? 100 : from + 5) * 1_000_000), attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: wire(value) })) });
const refundTrace = (declared: Record<string, string | string[]>, input: unknown) => ({ resourceSpans: [{ scopeSpans: [{ spans: [
  span(1, "agent", 1, { "runphantom.span.kind": "agent_root", "runphantom.input": "Refund A1", "runphantom.output": "Done." }),
  span(2, "chat", 2, { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "issue_refund", arguments: input }] }]), ...declared }),
  span(3, "execute_tool issue_refund", 10, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.arguments": JSON.stringify(input), "gen_ai.tool.call.result": "ok" }),
  span(4, "chat", 20, { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Done." }] }]), ...declared }),
] }] }] });

test.each(DECLARATIONS)("reads the declaration of %s", (_library, declared) => {
  const good = evaluateRule({ kind: "toolInput" }, capture(declared, { orderId: "A1", amount: 12 }));
  expect(good).toMatchObject({ status: "pass", reason: "The call fits its declared input.", evaluatorVersion: "toolinput:1", source: "code" });
  clearAll();
  expect(evaluateRule({ kind: "toolInput", tool: "issue_refund" }, capture(declared, { orderId: 7, reason: "late" }))).toMatchObject({ status: "fail",
    reason: "issue_refund call 1 does not fit its declared input: orderId is a number, but it has to be text; reason is not a declared field; amount is missing.", spanIds: [String(3).padStart(16, "0")] });
});

test("without a declaration the run cannot pass, and the reason says what to capture", () => {
  const snapshot = capture({}, { orderId: "A1", amount: 12 });
  expect(snapshot.tools[0]).not.toHaveProperty("declared");
  expect(evaluateRule({ kind: "toolInput" }, snapshot)).toMatchObject({ status: "inconclusive", reason: "The input that issue_refund declares was not recorded. Capture the tool definitions of your model calls, then run this case once more." });
  expect(evaluateRule({ kind: "toolInput", tool: "lookup" }, snapshot)).toMatchObject({ status: "pass", reason: "lookup was never called." });
});

test("a certain mistake counts although other calls are unknown, and nothing else does", () => {
  const good = toolCall("lookup", {}, { declared: { fits: "yes" } }), bad = toolCall("refund", {}, { declared: { fits: "no", problems: ["amount is missing"] } }), open = toolCall("refund", {}, { declared: { fits: "unknown", reason: "Its arguments were redacted." } });
  const missing = { toolsComplete: false };
  const judge = (snapshot: ReturnType<typeof runWith>, tool?: string) => toolInputCheck.evaluate({ kind: "toolInput", ...(tool ? { tool } : {}) }, snapshot);
  expect(judge(runWith([good, bad, open, bad]))).toMatchObject({ status: "fail", reason: "refund call 1 does not fit its declared input: amount is missing. 1 other call does not fit either." });
  expect(judge(runWith([good, bad], missing)).status).toBe("fail");
  expect(judge(runWith([good], missing)).status).toBe("inconclusive");
  expect(judge(runWith([good, open]))).toMatchObject({ status: "inconclusive", reason: "refund call 1 could not be compared. Its arguments were redacted." });
  expect(judge(runWith([good, open]), "lookup")).toMatchObject({ status: "pass" });
  expect(judge(runWith([]))).toMatchObject({ status: "pass", reason: "No tool was called." });
});

test("the rule takes a tool and nothing else", () => {
  expect(toolInputCheck.parse({ kind: "toolInput" })).toEqual({ kind: "toolInput" });
  expect(toolInputCheck.parse({ kind: "toolInput", tool: "refund" })).toEqual({ kind: "toolInput", tool: "refund" });
  for (const extra of [{ tool: "" }, { tool: null }, { max: 1 }]) expect(() => toolInputCheck.parse({ kind: "toolInput", ...extra })).toThrow();
});
