import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb, runInTransaction } from "../src/db";
import { toolInputCheck } from "../src/evaluations/checks/tool-input";
import { snapshotTag } from "../src/evaluations/candidates";
import { loadSnapshot } from "../src/evaluations/loader";
import type { Rule, Snapshot } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { pendingCase } from "../src/evaluations/service";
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
const capture = (declared: Record<string, string | string[]>, input: unknown) => load(refundTrace(declared, input));
const load = (trace: { resourceSpans: unknown[] }) => {
  const sql = getDrizzleDb().$client, run = "a".repeat(32), parsed = parseOtlpRequest(trace as Parameters<typeof parseOtlpRequest>[0]);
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
  expect(evaluateRule({ kind: "toolInput" }, snapshot)).toMatchObject({ status: "inconclusive", reason: "This run was not compared with the input that issue_refund declares. Capture the tool definitions of your model calls, then run this case once more." });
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

interface Ask { id?: string; args: unknown }
/** What the AI SDK records: the request as the model wrote it, and a step with the input after the schema of the tool changed it. */
const sdkTrace = (tool: object, asked: Ask[], ran: Ask[]) => ({ resourceSpans: [{ scopeSpans: [{ spans: [
  span(1, "agent", 1, { "runphantom.span.kind": "agent_root", "runphantom.input": "Refund A1", "runphantom.output": "Done." }),
  span(2, "ai.generateText.doGenerate", 2, { "ai.operationId": "ai.generateText.doGenerate", "ai.prompt.tools": [JSON.stringify({ type: "function", name: "issue_refund", inputSchema: tool })],
    "ai.response.toolCalls": JSON.stringify(asked.map(({ id, args }) => ({ ...(id ? { toolCallId: id } : {}), toolName: "issue_refund", input: JSON.stringify(args) }))) }),
  ...ran.map(({ id, args }, index) => span(3 + index, "ai.toolCall", 10 + index * 6, { "ai.operationId": "ai.toolCall", "ai.toolCall.name": "issue_refund", ...(id ? { "ai.toolCall.id": id } : {}), "ai.toolCall.args": JSON.stringify(args), "ai.toolCall.result": "ok" })),
  span(90, "ai.generateText.doGenerate", 80, { "ai.operationId": "ai.generateText.doGenerate", "ai.response.text": "Done." }),
] }] }] });
const judge = (tool: object, asked: Ask[], ran: Ask[]) => { clearAll(); return evaluateRule({ kind: "toolInput" }, load(sdkTrace(tool, asked, ran))); };
const good = { orderId: "A1", amount: 12 }, does = "issue_refund call 1 does not fit its declared input: ", unran = "The model asked for issue_refund with an input that does not fit its declaration: ";

test("the request of the model is compared, not what the library made of it", () => {
  expect(judge(schema, [{ id: "c1", args: good }], [{ id: "c1", args: good }])).toMatchObject({ status: "pass" });
  expect(judge(schema, [{ id: "c1", args: { ...good, dryRun: true } }], [{ id: "c1", args: good }])).toMatchObject({ status: "fail", reason: `${does}dryRun is not a declared field.`, spanIds: [String(3).padStart(16, "0")] });
  expect(judge(schema, [{ id: "c1", args: { ...good, amount: "12" } }], [{ id: "c1", args: good }])).toMatchObject({ status: "fail", reason: `${does}amount is text, but it has to be a number.` });
  expect(judge(schema, [{ id: "c1", args: { ...good, _meta: {} } }], [{ id: "c1", args: good }])).toMatchObject({ status: "fail", reason: `${does}_meta is not a declared field.` });
  const tags = { type: "object", properties: { tags: { type: "string" } }, additionalProperties: false };
  expect(judge(tags, [{ id: "c1", args: { tags: "a,b" } }], [{ id: "c1", args: { tags: ["a", "b"] } }])).toMatchObject({ status: "pass" });
  expect(judge(tags, [{ id: "c1", args: { tags: "a,b" } }], [{ id: "c1", args: { tags: "a,b", runtime: {} } }])).toMatchObject({ status: "pass" });
  expect(judge(schema, [{ id: "c1", args: { ...good, orderId: "[REDACTED]" } }], [{ id: "c1", args: good }]).status).toBe("inconclusive");
});

test("a request that never became a step fails, or stays open when it cannot be read", () => {
  expect(judge(schema, [{ id: "c1", args: { ...good, amount: "12" } }], [])).toMatchObject({ status: "fail", reason: `${unran}amount is text, but it has to be a number. No recorded step certainly belongs to this request.`, spanIds: [String(2).padStart(16, "0")] });
  expect(judge(schema, [{ id: "c1", args: { orderId: "A1" } }, { id: "c2", args: good }], [{ id: "c2", args: good }]).status).toBe("fail");
  expect(judge(schema, [{ id: "c1", args: good }], []).status).toBe("inconclusive");
  clearAll();
  expect(evaluateRule({ kind: "toolInput", tool: "lookup" }, load(sdkTrace(schema, [{ id: "c1", args: {} }], [])))).toMatchObject({ status: "pass", reason: "lookup was never called." });
});

test("without a call ID a request belongs to a step only if nothing else is possible", () => {
  const other = { orderId: "A2", amount: 5 };
  expect(judge(schema, [{ args: good }, { args: other }], [{ args: good }, { args: other }])).toMatchObject({ status: "pass", reason: "All 2 calls fit their declared input." });
  expect(judge(schema, [{ args: { ...good, dryRun: true } }, { args: good }], [{ args: good }, { args: good }]).status).toBe("fail");
  expect(judge(schema, [{ args: { ...good, note: "[REDACTED]" } }, { args: good }], [{ args: good }, { args: good }]).status).toBe("inconclusive");
  const list = { type: "object", properties: { tags: { type: "string" } } };
  expect(judge(list, [{ args: { tags: "a,b" } }], [{ args: { tags: ["a", "b"] } }]).status).toBe("inconclusive");
});

test("the step decides only when no request was recorded, and a field that a library adds decides nothing", () => {
  expect(judge(schema, [], [{ id: "c1", args: { orderId: "A1" } }])).toMatchObject({ status: "fail", reason: `${does}amount is missing.` });
  const added = { ...good, _meta: { progressToken: 1 } };
  expect(judge(schema, [], [{ id: "c1", args: added }])).toMatchObject({ status: "inconclusive" });
  expect(judge({ ...schema, additionalProperties: true }, [{ id: "c1", args: good }], [{ id: "c1", args: added }])).toMatchObject({ status: "pass" });
});

test("a list of names in one attribute does not hide the declaration in another", () => {
  expect(evaluateRule({ kind: "toolInput" }, capture({ [GEN]: JSON.stringify([{ type: "function", name: "issue_refund" }]), [AI]: [JSON.stringify(fn({ inputSchema: schema }))] }, good))).toMatchObject({ status: "pass" });
});

test("a run is compared only when a check asks, and one declaration cannot keep the daemon busy", () => {
  const entry = { $ref: "#/$defs/kind" }, kind = { enum: Array.from({ length: 1_000 }, (_, index) => ({ name: `kind-${index}`, group: "one of many groups", label: "a longer label" })) };
  const costly = { type: "object", $defs: { kind }, properties: { kind: { anyOf: Array.from({ length: 1_200 }, () => entry) } } };
  const calls = Array.from({ length: 12 }, (_, index) => ({ id: `c${index}`, args: { kind: { name: "none", group: "one of many groups", label: "a longer label" } } }));
  const snapshot = load(sdkTrace(costly, calls, calls));
  expect(snapshot.tools[0]).not.toHaveProperty("declared");
  const started = performance.now();
  expect(evaluateRule({ kind: "toolInput" }, snapshot).status).toBe("inconclusive");
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(snapshot.tools[0].declared).toEqual({ fits: "unknown", reason: "The declared input is too large to compare." });
});

test("the mark of the evidence is the same before and after a check compared the calls", () => {
  const snapshot = capture(DECLARATIONS[0][1], good), before = snapshotTag(snapshot);
  evaluateRule({ kind: "toolInput" }, snapshot);
  expect(snapshot.tools[0].declared).toEqual({ fits: "yes" });
  expect(snapshotTag(snapshot)).toBe(before);
});

test("a case keeps the comparison with its evidence, so that a later look at the saved run can decide", () => {
  const item = { id: "one", name: "Refund", input: "Refund A1", tags: [], sourceRunId: null, sourceSpanId: null, sourceOutput: null, sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null };
  const saved = (rules: Rule[]) => { clearAll(); return JSON.parse(JSON.stringify(pendingCase({ ...item, rules }, "a".repeat(32), capture(DECLARATIONS[0][1], good)).snapshot)) as Snapshot; };
  expect(evaluateRule({ kind: "toolInput" }, saved([{ kind: "toolInput" }]), { frozenEvidence: true })).toMatchObject({ status: "pass" });
  expect(evaluateRule({ kind: "toolInput" }, saved([{ kind: "json" }]), { frozenEvidence: true })).toMatchObject({ status: "inconclusive" });
});
