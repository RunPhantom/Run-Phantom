import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotRun } from "../src/evaluations/snapshot";
import { evaluateRule } from "../src/evaluations/rules";
import { parseRule, parseDatasetExport } from "../src/evaluations/validation";
import { parseOtlpRequest } from "../src/parse";
import type { SnapshotSpan } from "../src/evaluations/protocol";
import { closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import { insertExperiment } from "../src/evaluations/store";
import { createEvaluationReport } from "../src/evaluations/report";
import { EVALUATION_TOOLS, callEvaluationTool } from "../src/mcp/evaluation-tools";
import { buildRule, emptyRule } from "../app/src/components/evaluations/RuleEditor";

const run = { id: "argument-run", name: "Tool argument fixture" };
const root: SnapshotSpan = { id: "root", run_id: run.id, parent_span_id: null, name: "agent", span_type: "AGENT_ROOT",
  status: "OK", input_payload: "Refund this order", output_payload: "Refund requested", start_time_ms: 1, end_time_ms: 100, attributes: "{}" };
const call = (id: string, input: string | null, changes: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  ...root, id, parent_span_id: root.id, name: "refund", span_type: "TOOL_CALL", input_payload: input,
  output_payload: "{}", start_time_ms: 10, end_time_ms: 20, ...changes,
});
/** Without a recorded model call, no check can tell that a tool did not run. */
const reply: SnapshotSpan = { ...root, id: "reply", parent_span_id: root.id, name: "chat", span_type: "LLM_GENERATION", input_payload: null, output_payload: null,
  start_time_ms: 30, end_time_ms: 40, attributes: JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Refund requested"}]}]' }) };
const args = (match: "any" | "all" = "all", changes: Record<string, unknown> = {}) => parseRule({
  kind: "toolArgument", name: "refund", path: "customer.id", equals: "customer-1", match, ...changes,
});

test("captured JSON-path numbers cannot pass after rounding while JSON syntax remains valid", () => {
  for (const [token, rounded] of [["9007199254740993", 9007199254740992], ["1e-400", 0], ["1e400", null], ["0.123456789012345678901", 0.12345678901234568]] as const) {
    const output = `{"id":${token}}`;
    const snapshot = snapshotRun(run, [{ ...root, output_payload: output }]);
    expect(evaluateRule({ kind: "jsonPath", path: "id", equals: rounded }, snapshot).status).toBe("inconclusive");
    const syntax = evaluateRule({ kind: "json" }, snapshot); expect(syntax.status).toBe("pass"); expect(syntax.actual).toBe(output);
  }
  for (const token of ["0.1", "1.00", "1e3"]) {
    const snapshot = snapshotRun(run, [{ ...root, output_payload: `{"id":${token}}` }]);
    expect(evaluateRule({ kind: "jsonPath", path: "id", equals: Number(token) }, snapshot).status).toBe("pass");
  }
});
const check = (calls: SnapshotSpan[], match: "any" | "all" = "all") => evaluateRule(args(match), snapshotRun(run, [root, reply, ...calls]));
const good = '{"customer":{"id":"customer-1"},"amount":10}';
const bad = '{"customer":{"id":"other-customer"},"amount":10}';

test("discarded duplicate values cannot hide secrets in frozen input or syntax-only evidence", () => {
  for (const key of ["password", "pass\\u0077ord"]) {
    const payload = '{"entry":{"' + key + '":"hidden-credential"},"entry":{"id":"visible"}}';
    const snapshot = snapshotRun(run, [{ ...root, input_payload: payload, output_payload: payload }]);
    expect(snapshot.input).toBeNull();
    expect(snapshot.redacted).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("hidden-credential");
    expect(evaluateRule({ kind: "json" }, snapshot).status).toBe("inconclusive");
  }
});

test("duplicate output keys cannot prove a JSON path even when syntax is valid", () => {
  for (const key of ["id", "\\u0069d"]) {
    const output = '{"customer":{"id":"other","' + key + '":"customer-1"}}';
    const snapshot = snapshotRun(run, [{ ...root, output_payload: output }]);
    expect(evaluateRule({ kind: "jsonPath", path: "customer.id", equals: "customer-1" }, snapshot))
      .toMatchObject({ status: "inconclusive", score: null, evaluatorVersion: "jsonpath:1" });
    expect(evaluateRule({ kind: "json" }, snapshot)).toMatchObject({ status: "pass", actual: output, evaluatorVersion: "code:2" });
    for (const kind of ["jsonPath", "toolArgument"] as const) {
      expect(() => buildRule({ ...emptyRule(), kind, name: "refund", expected: output })).toThrow(/duplicate keys/i);
    }
  }
  const siblings = snapshotRun(run, [{ ...root, output_payload: '[{"id":"other"},{"id":"customer-1"}]' }]);
  expect(evaluateRule({ kind: "jsonPath", path: "1.id", equals: "customer-1" }, siblings).status).toBe("pass");
});

describe("deterministic tool argument expectations", () => {
  test("right tool with wrong arguments fails while existing name checks retain their behavior", () => {
    const snapshot = snapshotRun(run, [root, reply, call("wrong", bad)]);
    expect(evaluateRule({ kind: "tools", operation: "required", names: ["refund"] }, snapshot)).toMatchObject({ status: "pass", evaluatorVersion: "trajectory:2" });
    expect(evaluateRule(args(), snapshot)).toMatchObject({ status: "fail", evaluatorVersion: "toolargs:3", spanIds: ["wrong"] });
    expect(check([call("correct", good)])).toMatchObject({ status: "pass", evaluatorVersion: "toolargs:3", spanIds: ["correct"] });
  });
  test("any/all truth tables retain decisive evidence and never pass an empty call set", () => {
    for (const match of ["any", "all"] as const) expect(check([], match).status).toBe("fail");
    const unknown = call("unknown", null);
    expect(check([call("good", good), call("bad", bad)], "any").status).toBe("pass");
    expect(check([call("good", good), call("bad", bad)], "all").status).toBe("fail");
    expect(check([call("good", good), unknown], "any").status).toBe("pass");
    expect(check([call("good", good), unknown], "all").status).toBe("inconclusive");
    expect(check([call("bad", bad), unknown], "any").status).toBe("inconclusive");
    expect(check([call("bad", bad), unknown], "all").status).toBe("fail");
    expect(check([unknown], "all").status).toBe("inconclusive");
  });
  test("unknown identities cannot prove absence or certify every call, but preserve a known witness", () => {
    const unknown = call("unknown-name", good, { attributes: null, unavailable: { input: false, output: false, attributes: true } });
    expect(check([unknown]).status).toBe("inconclusive");
    expect(check([call("good", good), unknown], "any").status).toBe("pass");
    expect(check([call("good", good), unknown], "all").status).toBe("inconclusive");
    expect(check([call("bad", bad), unknown], "all").status).toBe("fail");
  });
  test("missing, malformed, withheld, redacted and oversized evidence is inconclusive", () => {
    for (const input of [null, "", "not JSON", "[TRUNCATED]", "[REDACTED]", '{"password":"secret","customer":{"id":"customer-1"}}', JSON.stringify({ text: "x".repeat(20_000) })]) {
      expect(check([call("unknown", input)]).status).toBe("inconclusive");
    }
    expect(check([call("withheld", good, { unavailable: { input: true, output: false, attributes: false }, attributes: JSON.stringify({ "ai.toolCall.name": "refund", "ai.toolCall.args": good }) })]).status).toBe("inconclusive");
  });
  test("captures actual adapter input without inventing an empty argument object", () => {
    const snapshot = snapshotRun(run, [root, reply, call("sdk", null, { attributes: JSON.stringify({ "ai.toolCall.name": "refund", "ai.toolCall.args": good }) })]);
    expect(snapshot.tools[0].arguments).toMatchObject({ status: "available", source: "adapterInput", value: JSON.parse(good) });
    expect(evaluateRule(args(), snapshot).status).toBe("pass");
    const empty = snapshotRun(run, [root, reply, call("empty", null, { attributes: '{"ai.toolCall.name":"refund"}' })]);
    expect(evaluateRule(args("all", { path: "", equals: {} }), empty).status).toBe("inconclusive");
    expect(evaluateRule(args("all", { path: "", equals: {} }), snapshotRun(run, [root, reply, call("empty-object", "{}")])).status).toBe("pass");
  });
  test("lossy numeric and bounded serialization never become known JSON values after persistence", () => {
    for (const input of ['{"customer":{"id":1e400}}', '{"customer":{"id":-1e400}}', '{"customer":{"id":' + JSON.stringify(Array.from({ length: 101 }, () => 1)) + '}}']) {
      const snapshot = JSON.parse(JSON.stringify(snapshotRun(run, [root, reply, call("lossy", input)])));
      expect(snapshot.tools[0].arguments.status).toBe("truncated");
      expect(evaluateRule(args("all", { equals: null }), snapshot).status).toBe("inconclusive");
    }
  });
  test("captured rounded or underflowing numeric literals cannot pass their rounded expectation", () => {
    for (const token of ["9007199254740993", "-9007199254740993", "1e-400", "-1e-400", "0.100000000000000005", "3e-324", "1.7976931348623158e308"]) {
      const snapshot = snapshotRun(run, [root, reply, call("rounded", `{"customer":{"id":${token}}}`)]);
      expect(snapshot.tools[0].arguments?.status).toBe("truncated");
      expect(evaluateRule(args("all", { equals: Number(token) }), JSON.parse(JSON.stringify(snapshot))).status).toBe("inconclusive");
    }
    for (const token of ["0.1", "1.00", "1e3", "1e+03", "0.0100e+1", "-0", "0e99999", "5e-324", "-5e-324", "1.7976931348623157e308", "9007199254740992", '"1e400"', JSON.stringify('escaped "1e400" and \\1e400')]) {
      const snapshot = snapshotRun(run, [root, reply, call("exact", `{"customer":{"id":${token}}}`)]);
      expect(evaluateRule(args("all", { equals: JSON.parse(token) }), JSON.parse(JSON.stringify(snapshot))).status).toBe("pass");
    }
  });
  test("editor expectations reject numeric loss before request serialization", () => {
    for (const kind of ["toolArgument", "jsonPath"] as const) {
      for (const expected of ["1e400", '{"amount":1e400}', "[9007199254740993]", "1e-400", "0.100000000000000005"]) {
        expect(() => JSON.stringify(buildRule({ ...emptyRule(), kind, name: "refund", expected }))).toThrow();
      }
      for (const expected of ["0.1", "1.00", "1e3", '{"amount":0.1,"text":"1e400"}']) {
        const saved = parseRule(JSON.parse(JSON.stringify(buildRule({ ...emptyRule(), kind, name: "refund", expected }))));
        expect(saved).toMatchObject({ kind, equals: JSON.parse(expected) });
      }
    }
    for (const equals of [Infinity, -Infinity, NaN, { amount: Infinity }, [NaN]]) expect(() => args("all", { equals })).toThrow();
  });
  test("MCP rejects nonfinite expectations before forwarding update or import", async () => {
    const originalFetch = globalThis.fetch;
    let forwarded = false;
    globalThis.fetch = (async () => { forwarded = true; return Response.json({ ok: true }); }) as typeof fetch;
    try {
      for (const equals of [Infinity, { amount: -Infinity }, [NaN]]) {
        const cases = [{ name: "Refund", input: "Refund", rules: [{ kind: "toolArgument", name: "refund", path: "", equals, match: "all" }] }];
        for (const payload of [{ action: "update", datasetId: "fixture", expectedVersion: 1, cases }, { action: "import", data: { format: "runphantom-evaluations/v1", name: "Arguments", cases } }]) {
          const error = await callEvaluationTool("eval_dataset", payload, "http://127.0.0.1:1").then(() => null, error => error);
          expect(error).toMatchObject({ code: -32602 });
        }
      }
      expect(forwarded).toBe(false);
    } finally { globalThis.fetch = originalFetch; }
  });
  test("OpenInference redaction markers cannot certify arguments or task input", () => {
    for (const input of ['"__REDACTED__"', '{"customer":{"id":"__REDACTED__"}}']) {
      const snapshot = snapshotRun(run, [root, reply, call("redacted", null, { attributes: JSON.stringify({ "openinference.span.kind": "TOOL", "tool.name": "refund", "input.value": input }) })]);
      expect(snapshot.tools[0].arguments?.status).toBe("redacted");
      expect(evaluateRule(args(), snapshot).status).toBe("inconclusive");
    }
    expect(snapshotRun(run, [{ ...root, input_payload: "__REDACTED__" }]).input).toBeNull();
  });
  test("checks complete failed calls but withholds every verdict for incomplete global traces", () => {
    const snapshot = snapshotRun(run, [root, reply, call("failed", good, { status: "ERROR" })]);
    expect(evaluateRule(args(), snapshot).status).toBe("pass");
    expect(evaluateRule({ kind: "errors", max: 0 }, snapshot).status).toBe("fail");
    expect(check([call("good", good), call("pending", bad, { end_time_ms: null })], "any").status).toBe("inconclusive");
    expect(check([call("bad", bad), call("pending", good, { end_time_ms: null })], "all").status).toBe("inconclusive");
  });
  test("uses structural JSON equality and safe own-property paths", () => {
    const snapshot = snapshotRun(run, [root, reply, call("json", '{"items":[{"n":1,"ok":true}],"empty":null}')]);
    expect(evaluateRule(args("all", { path: "items.0", equals: { ok: true, n: 1 } }), snapshot).status).toBe("pass");
    expect(evaluateRule(args("all", { path: "items.0.n", equals: "1" }), snapshot).status).toBe("fail");
    expect(evaluateRule(args("all", { path: "missing", equals: null }), snapshot).status).toBe("fail");
    expect(evaluateRule(args("all", { path: "empty", equals: null }), snapshot).status).toBe("pass");
    for (const unsafe of ["__proto__.x", "constructor", "prototype.x", "password", "x..y"]) expect(() => args("all", { path: unsafe })).toThrow();
    for (const changes of [{ match: "some" }, { name: "" }, { name: "[REDACTED]" }, { equals: undefined }, { extra: true }]) expect(() => args("all", changes)).toThrow();
  });
  test("old frozen snapshots remain unavailable and never obtain evidence from later mutations", () => {
    const snapshot = snapshotRun(run, [root, reply, call("old", good)]);
    delete snapshot.tools[0].arguments;
    const frozen = JSON.stringify(snapshot);
    const later = snapshotRun(run, [root, reply, call("old", bad)]);
    expect(evaluateRule(args(), later).status).toBe("fail");
    expect(evaluateRule(args(), JSON.parse(frozen)).status).toBe("inconclusive");
  });
  test("bounds argument evidence without dropping existing tool identities", () => {
    const snapshot = snapshotRun(run, [root, reply, ...Array.from({ length: 40 }, (_, i) => call(`tool-${i}`, JSON.stringify({ customer: { id: "customer-1" }, padding: "x".repeat(3000) })))]);
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(64 * 1024);
    expect(snapshot.tools).toHaveLength(40);
    expect(snapshot.toolsComplete).toBe(true);
    expect(evaluateRule({ kind: "tools", operation: "required", names: ["refund"] }, snapshot).status).toBe("pass");
    expect(evaluateRule(args("any"), snapshot).status).toBe("pass");
    expect(evaluateRule(args("all"), snapshot).status).toBe("inconclusive");
    expect(JSON.stringify(snapshotRun(run, [root, reply, call("secret", '{"password":"never-export-this-value"}')]))).not.toContain("never-export-this-value");
  });
  test("optional argument metadata gives way to existing tool identity evidence at the snapshot limit", () => {
    const name = `refund-${"x".repeat(118)}`;
    const snapshot = snapshotRun(run, [root, reply, ...Array.from({ length: 200 }, (_, i) => call(`tool-${i}-${"x".repeat(70)}`, null, { name }))]);
    expect(snapshot.tools).toHaveLength(200);
    expect(snapshot.toolsComplete).toBe(true);
    expect(evaluateRule({ kind: "tools", operation: "required", names: [name] }, snapshot).status).toBe("pass");
    expect(evaluateRule(args("all", { name }), snapshot).status).toBe("inconclusive");
  });
  test("portable definitions and the MCP schema expose explicit matching semantics", () => {
    const rule = args("any");
    const portable = parseDatasetExport({ format: "runphantom-evaluations/v1", name: "Arguments", cases: [{ name: "Refund", input: "Refund", rules: [rule] }] });
    expect(portable.cases[0].rules).toEqual([rule]);
    expect(() => parseDatasetExport({ format: "runphantom-evaluations/v1", name: "Arguments", cases: [{ name: "Refund", input: "Refund", rules: [{ kind: "output", operation: "contains", expected: "30 days" }] }] }))
      .toThrow('output rule has an unsupported field "expected". It can have kind, operation, value');
    // In two parts, because no file here may hold text that looks like a key.
    for (const secret of ["AKIA" + "IOSFODNN7EXAMPLE", "sk_" + "live_4eC39HqLyjWDarjtT1"]) {
      let message = "";
      try { parseDatasetExport({ format: "runphantom-evaluations/v1", name: "Arguments", cases: [{ name: "Refund", input: "Refund", rules: [], [secret]: 1 }] }); } catch (error) { message = (error as Error).message; }
      expect(message).toContain("has an unsupported field. It can have");
      expect(message).not.toContain(secret);
    }
    const schema = EVALUATION_TOOLS.find(tool => tool.name === "eval_dataset")!.inputSchema;
    const definitions = (schema.properties!.cases as { items: { properties: { rules: { items: { oneOf: unknown[] } } } } }).items.properties.rules.items.oneOf;
    expect(definitions).toContainEqual(expect.objectContaining({ required: ["kind", "name", "path", "equals", "match"], properties: expect.objectContaining({ kind: { const: "toolArgument" }, match: expect.objectContaining({ enum: ["any", "all"] }) }) }));
  });
  test("OpenInference evaluation snapshots retain the actual response model and unknown usage", () => {
    const generation: SnapshotSpan = { ...root, id: "generation", parent_span_id: root.id, span_type: "LLM_GENERATION", model: "stored-request-model", provider: "stored-provider", input_tokens: null, output_tokens: null,
      attributes: JSON.stringify({ "openinference.span.kind": "LLM", "llm.response.model_name": "actual-response", "llm.model_name": "requested-model", "llm.provider": "actual-provider" }) };
    const snapshot = snapshotRun(run, [root, generation]);
    expect(snapshot.models).toContainEqual(expect.objectContaining({ model: "actual-response", provider: "actual-provider", inputTokens: null, outputTokens: null, costUsd: null }));
    expect(snapshot.metrics).toMatchObject({ inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null });
  });
});

describe("frozen tool argument experiments", () => {
  let directory: string, previousDb: string | undefined, service: EvaluationService | undefined;
  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), "rp-tool-arguments-")); previousDb = process.env.RUNPHANTOM_DB_PATH;
    closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evaluations.db"); getDrizzleDb();
  });
  afterEach(() => { service?.close(); service = undefined; });
  afterAll(() => {
    closeDb(); if (previousDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previousDb;
    rmSync(directory, { recursive: true, force: true });
  });
  test("pending and input-mismatched checks retain the new evaluator version", async () => {
    service = createEvaluationService();
    const db = getDrizzleDb().$client;
    db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('mismatch','mismatch',1,10)").run();
    db.query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES('mismatch','root','agent','AGENT_ROOT','OK','Different task','Done',1,10,'{}')").run();
    const created = service.createDataset({ name: "Argument checks" });
    const revision = service.updateDataset(created.datasetId, { expectedVersion: 1, cases: [{ name: "Refund", input: "Refund this order", rules: [args()] }] });
    const started = service.start({ datasetId: revision.datasetId, name: "Different input", assignments: [{ caseId: revision.cases[0].id, runId: "mismatch" }] });
    expect(started.results[0].checks[0].evaluatorVersion).toBe("toolargs:3");
    let result = started;
    for (let i = 0; i < 100 && result.status !== "completed"; i++) { await new Promise(resolve => setTimeout(resolve, 5)); result = service.getExperiment(started.id); }
    expect(result.status).toBe("completed");
    expect(result.results[0]).toMatchObject({ inputMatch: "mismatch", status: "inconclusive" });
    expect(result.results[0].checks[0].evaluatorVersion).toBe("toolargs:3");
    const old = structuredClone(result);
    old.id = "legacy-arguments";
    old.results[0].checks[0].evaluatorVersion = "toolargs:1";
    insertExperiment(old, "historical");
    expect(() => service!.compare(old.id, result.id)).toThrow("evaluator versions");
    expect(createEvaluationReport(service.getExperiment(old.id)).cases[0].checks[0].evaluatorVersion).toBe("toolargs:1");
    expect(service.getExperiment(old.id)).toEqual(old);
  });
});

describe("attempt limits and complete tool paths", () => {
  const policy = { kind: "toolCount", name: "refund", groupBy: "customer.id", max: 1 } as const;
  const one = call("one", '{"customer":{"id":"private-id-1"}}');
  const two = call("two", '{"customer":{"id":"private-id-1"}}', { start_time_ms: 21, end_time_ms: 30, status: "ERROR" });
  const other = call("other", '{"customer":{"id":"private-id-2"}}');
  const missing = call("missing", null);
  const lookup = call("lookup", null, { name: "lookup", start_time_ms: 3, end_time_ms: 7 });
  const capture = (...spans: SnapshotSpan[]) => snapshotRun(run, [root, reply, ...spans]);
  test("ambiguously named calls cannot certify absence, allowed tools or a matching argument", () => {
    for (const change of [
      { name: "" }, { name: "   " }, { name: "refund " }, { name: "re\nfund" }, { name: "re\0fund" },
      { attributes: '{"ai.toolCall.name":"refund","ai.toolCall.name":"lookup"}' },
      { attributes: '{"ai.toolCall.name":"refund","ai.toolCall.\\u006eame":"lookup"}' },
      { attributes: '{"ai.toolCall.name":"lookup","ai.toolCall.name":"refund"}' },
      { attributes: '{"ai.toolCall.name":""}' }, { attributes: '{"ai.toolCall.name":" "}' },
      { attributes: '{"ai.toolCall.name":"lookup","tool.name":"refund"}' },
      { attributes: '{"openinference.span.kind":"TOOL","tool.name":""}' },
      { attributes: '{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":false}' },
      { name: "execute_tool refund", attributes: '{"gen_ai.operation.name":"execute_tool"}' },
      { name: "ai.toolCall", attributes: '{"ai.operationId":"ai.toolCall"}' },
      { name: "ToolRunner", attributes: '{"openinference.span.kind":"TOOL"}' },
    ]) {
      const snapshot = capture(call("ambiguous", good, change));
      expect(snapshot.toolsComplete).toBe(false);
      expect(snapshot.tools[0].arguments).toMatchObject({ status: "withheld", value: null });
      expect(evaluateRule({ ...policy, groupBy: "", max: 0 }, snapshot).status).toBe("inconclusive");
      expect(evaluateRule(args("any"), snapshot).status).toBe("inconclusive");
      for (const operation of ["allowed", "required", "forbidden", "exact", "unordered", "sequence"] as const) {
        expect(evaluateRule({ kind: "tools", operation, names: ["lookup"] }, snapshot))
          .toMatchObject({ status: "inconclusive", score: null, evaluatorVersion: "trajectory:2" });
      }
      expect(evaluateRule({ kind: "budget", metric: "toolCalls", max: 0 }, snapshot).status).toBe("fail");
    }
    const adapter = capture(call("sdk", good, { name: "tool call", attributes: '{"ai.toolCall.name":"refund"}' }));
    expect(evaluateRule({ ...policy, max: 0 }, adapter).status).toBe("fail");
  });
  test("an ingested span label never stands in for a tool name its convention left out", () => {
    const ingest = (name: string, attributes: Record<string, string>) => {
      const [span] = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{
        traceId: "1".repeat(32), spanId: "2".repeat(16), name, startTimeUnixNano: "10000000", endTimeUnixNano: "20000000", status: { code: 1 },
        attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })),
      }] }] }] });
      return capture(call("otlp", span.inputPayload ?? null, { name: span.name, span_type: span.spanType, attributes: JSON.stringify(span.attributes) }));
    };
    const absent = [parseRule({ kind: "tools", operation: "forbidden", names: ["refund"] }), parseRule({ ...policy, groupBy: "", max: 0 })];
    const verdicts = (snapshot: ReturnType<typeof capture>) => absent.map(rule => evaluateRule(rule, snapshot).status);
    const genAi = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.call.id": "call-1", "gen_ai.tool.call.arguments": good };
    const aiSdk = { "ai.operationId": "ai.toolCall", "ai.toolCall.args": good };
    const openInference = { "openinference.span.kind": "TOOL", "input.value": good };
    for (const [label, attributes, key] of [
      ["execute_tool refund", genAi, "gen_ai.tool.name"], ["ai.toolCall", aiSdk, "ai.toolCall.name"], ["ToolRunner", openInference, "tool.name"],
    ] as const) {
      const unnamed = ingest(label, attributes);
      expect(unnamed).toMatchObject({ toolsComplete: false, tools: [{ name: "Unavailable" }], metrics: { toolCalls: 1 } });
      expect(unnamed.warnings.join()).toContain("tool name is missing");
      expect(verdicts(unnamed)).toEqual(["inconclusive", "inconclusive"]);
      const named = ingest(label, { ...attributes, [key]: "refund" });
      expect(named).toMatchObject({ toolsComplete: true, tools: [{ name: "refund" }] });
      expect(verdicts(named)).toEqual(["fail", "fail"]);
    }
    // These sources document the span label itself as the tool name.
    for (const [label, attributes] of [
      ["refund", { "runphantom.span.kind": "tool_call" }], ["refund.tool", { "traceloop.span.kind": "tool" }],
      ["wrapper", { "traceloop.span.kind": "tool", "traceloop.entity.name": "refund", "gen_ai.operation.name": "execute_tool" }],
    ] as const) {
      expect(ingest(label, attributes)).toMatchObject({ toolsComplete: true, tools: [{ name: "refund" }] });
    }
  });
  test("every tool policy rejects names that cannot identify a captured tool", () => {
    for (const name of ["", "  ", " refund", "refund ", "re\nfund", "re\0fund", "re\tfund", "é".repeat(65)]) {
      expect(() => parseRule({ ...policy, name })).toThrow();
      expect(() => args("all", { name })).toThrow();
      expect(() => parseRule({ kind: "tools", operation: "forbidden", names: [name] })).toThrow();
    }
    expect(parseRule({ ...policy, name: "issue refund" })).toMatchObject({ name: "issue refund" });
    // A saved revision may predate validation and still be selected for a new experiment.
    expect(evaluateRule({ ...policy, name: "refund ", max: 0 }, capture(one)).status).toBe("inconclusive");
    expect(evaluateRule({ kind: "tools", operation: "forbidden", names: ["refund "] }, capture(one)).status).toBe("inconclusive");
  });
  test("ambiguous duplicate keys never establish a per-customer limit", () => {
    for (const key of ["id", "\\u0069d"]) {
      const snapshot = capture(one, call("ambiguous", `{"customer":{"id":"private-id-1","${key}":"other"}}`));
      expect(evaluateRule(policy, snapshot).status).toBe("inconclusive");
      expect(evaluateRule({ ...policy, groupBy: "" }, snapshot).status).toBe("fail");
    }
  });
  test("groups by stable string key and retains only span IDs and counts as evidence", () => {
    const observed = evaluateRule(policy, capture(one, two, missing));
    expect(observed).toMatchObject({ status: "fail", spanIds: ["one", "two"], actual: { observedMax: 2, missingKeys: 1 }, evaluatorVersion: "toolcount:3" });
    expect(JSON.stringify(observed)).not.toContain("private-id-1");
    expect(evaluateRule(policy, capture(one, other, lookup)).status).toBe("pass");
    expect(evaluateRule(policy, capture(lookup)).status).toBe("pass");
    expect(evaluateRule({ ...policy, groupBy: "" }, capture(one, other)).status).toBe("fail");
    expect(evaluateRule({ ...policy, groupBy: "", max: 0 }, capture(missing)).status).toBe("fail");
  });
  test("groups by a number like by its text", () => {
    const by = (...ids: string[]) => evaluateRule(policy, capture(...ids.map((id, index) => call(`c${index}`, `{"customer":{"id":${id}},"amount":${index}}`)))).status;
    expect([by("4471"), by("4471", "4472"), by("4471", "4471"), by("4471", '"4471"'), by("0", "0.5"), by("4471", "12345678901234567890")]).toEqual(["pass", "pass", "fail", "fail", "pass", "inconclusive"]);
    expect(evaluateRule({ ...policy, groupBy: "" }, capture(one)).evaluatorVersion).toBe("toolcount:2");
  });
  test("partial identities, missing keys, values without a text and redactions cannot prove a pass", () => {
    for (const input of [null, "{}", '{"customer":{"id":null}}', '{"customer":{"id":true}}', '{"customer":{"id":[7]}}', '{"customer":{"id":"[REDACTED]"}}', '{"customer":{"id":""}}']) {
      expect(evaluateRule(policy, capture(one, call("unknown", input))).status).toBe("inconclusive");
    }
    const sample = capture(one);
    const legacy = { ...sample, tools: [{ ...sample.tools[0], name: "" }] };
    expect(evaluateRule({ ...policy, max: 0 }, legacy).status).toBe("inconclusive");
    expect(evaluateRule({ kind: "tools", operation: "forbidden", names: ["refund"] }, legacy).status).toBe("inconclusive");
    expect(evaluateRule(policy, { ...sample, toolsComplete: false }).status).toBe("inconclusive");
    expect(evaluateRule(policy, { ...sample, complete: false }).status).toBe("inconclusive");
  });
  test("refuses unsafe or unbounded configuration and round-trips editor drafts", () => {
    for (const change of [{ groupBy: "__proto__.id" }, { groupBy: "credentials.apiKey" }, { groupBy: "a..b" }, { max: 0.1 }, { max: -1 }, { max: 201 }, { other: 1 }]) {
      expect(() => parseRule({ ...policy, ...change })).toThrow();
    }
    expect(parseRule(buildRule({ ...emptyRule(), kind: policy.kind, name: policy.name, path: policy.groupBy, max: String(policy.max) }))).toEqual(policy);
    expect(JSON.stringify(EVALUATION_TOOLS)).toContain('"toolCount"');
  });
  test("checks exact, unordered and allowed tools independently of argument availability", () => {
    const check = (operation: string, names: string[], ...spans: SnapshotSpan[]) =>
      evaluateRule(parseRule({ kind: "tools", operation, names }), capture(...spans));
    expect(check("exact", ["lookup", "refund"], one, lookup)).toMatchObject({ status: "pass", evaluatorVersion: "trajectory:2" });
    expect(check("exact", ["refund", "lookup"], one, lookup).status).toBe("fail");
    expect(check("exact", ["refund", "refund"], one, other).status).toBe("inconclusive");
    expect(check("unordered", ["refund", "lookup"], lookup, one).status).toBe("pass");
    expect(check("unordered", ["refund", "refund"], lookup, one).status).toBe("fail");
    expect(check("unordered", ["refund", "refund"], one, other).status).toBe("pass");
    expect(check("allowed", ["refund"], one, two).status).toBe("pass");
    expect(check("allowed", ["refund"], one, lookup).status).toBe("fail");
    expect(check("sequence", ["refund"], one, lookup).evaluatorVersion).toBe("trajectory:2");
  });
});
