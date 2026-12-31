import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { clearAll, closeDb, getDrizzleDb, runInTransaction } from "../src/db";
import { snapshotTag } from "../src/evaluations/candidates";
import { createAExtension } from "../src/evaluations/extensions/a";
import type { ExtensionContext } from "../src/evaluations/extensions/types";
import { judgeEvidence, judgePrompt, requirementsRequest, scoreRequest } from "../src/evaluations/judge-request";
import { loadSnapshot } from "../src/evaluations/loader";
import { EVALUATION_LIMITS as L, type Experiment, type Rule, type RuleResult, type Snapshot } from "../src/evaluations/protocol";
import { evaluationReportJUnit } from "../src/evaluations/report";
import { releaseReport } from "../src/evaluations/release-report";
import { createEvaluationRouter } from "../src/evaluations/router";
import { evaluateRule } from "../src/evaluations/rules";
import { addLongResults, addSnapshotExtras, fitSnapshotExtras, withoutLongResults, type CapturedSpan } from "../src/evaluations/snapshot-extras";
import { pendingCase } from "../src/evaluations/service";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import { EVALUATION_TOOLS } from "../src/mcp/evaluation-tools";
import { parseOtlpRequest } from "../src/parse";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";

/** Everything here goes through the parser, the database and the loader, because that is where evidence gets lost. */
let directory: string, previous: string | undefined, service: EvaluationService, server: Server, base: string;
const sql = () => getDrizzleDb().$client;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-w3-a-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evaluations.db"); skipDiskFlushes(getDrizzleDb().$client);
});
beforeEach(async () => {
  clearAll(); service = createEvaluationService();
  const lane = createAExtension({} as ExtensionContext), app = express();
  app.use(express.json({ limit: "2mb" })); app.use("/api/evaluations", createEvaluationRouter(service, undefined, { mount: router => lane.mount?.(router) }));
  server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/evaluations`;
});
afterEach(async () => { service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
afterAll(() => {
  closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
  rmSync(directory, { recursive: true, force: true });
});

type Value = string | number | boolean;
interface Event { name: string; attributes: Array<[string, Value]>; droppedAttributesCount?: number }
interface Step { id: string; parent?: string | null; attributes: Record<string, Value>; start?: number; end?: number; code?: number; events?: Event[]; droppedEventsCount?: number; droppedAttributesCount?: number }
const wire = (value: Value) => typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
const listed = (attributes: Array<[string, Value]>) => attributes.map(([key, value]) => ({ key, value: wire(value) }));
function capture(runId: string, steps: Step[], times: { startedAt?: number } = {}) {
  const parsed = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: steps.map(({ id, parent = "root", attributes, start = 1, end = 100, code = 1, events, droppedEventsCount, droppedAttributesCount }) => ({
    traceId: runId, spanId: id, parentSpanId: id === "root" ? undefined : parent, name: id, status: { code }, startTimeUnixNano: String(start * 1_000_000), endTimeUnixNano: String(end * 1_000_000),
    attributes: listed(Object.entries(attributes)), ...(droppedEventsCount === undefined ? {} : { droppedEventsCount }), ...(droppedAttributesCount === undefined ? {} : { droppedAttributesCount }),
    ...(events ? { events: events.map(event => ({ ...event, timeUnixNano: "1", attributes: listed(event.attributes) })) } : {}) })) }] }] });
  // One transaction for each batch, as in the daemon. A commit for every span flushed the disk 4,000 times in one test.
  runInTransaction(() => { sql().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,?,10)").run(runId, runId, times.startedAt ?? 1);
  for (const span of parsed) sql().query(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes,otlp_evidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(runId, span.spanId, span.parentSpanId ?? null, span.name, span.spanType, span.status ?? null, span.inputPayload ?? null, span.outputPayload ?? null, span.startTimeMs, span.endTimeMs, JSON.stringify(span.attributes), JSON.stringify(span.otlpEvidence)); });
}
const INPUT = "Refund order 4471", REPLY = "I refunded $129.";
const agent = (more: Partial<Step> = {}): Step => ({ id: "root", attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": REPLY }, ...more });
/** A model step always says something. Without its reply nobody can know which tools it asked for. */
const SAID = { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"One moment."}]}]' };
const model = (id: string, attributes: Record<string, Value> = SAID, more: Partial<Step> = {}): Step => ({ id, start: 2, end: 9, ...more, attributes: { "gen_ai.operation.name": "chat", ...attributes } });
const refund = (id: string, args: unknown, result: unknown, more: Partial<Step> = {}): Step => ({ id, start: 10, end: 20, ...more, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund",
  "gen_ai.tool.call.arguments": typeof args === "string" ? args : JSON.stringify(args), ...(result === undefined ? {} : { "gen_ai.tool.call.result": typeof result === "string" ? result : JSON.stringify(result) }) } });
const report = (fields: Record<string, Value>): Event => ({ name: "runphantom.check", attributes: Object.entries(fields).map(([key, value]) => [`runphantom.check.${key}`, value]) });
function snapshot(...steps: Step[]): Snapshot { clearAll(); capture("run", steps); return loadSnapshot("run"); }
const grade = (rule: Rule, ...steps: Step[]): RuleResult => evaluateRule(rule, snapshot(...steps));

const never: Rule[] = [
  { kind: "limit", measure: "toolCalls", tool: "issue_refund", max: 0 }, { kind: "limit", measure: "toolCalls", max: 0 }, { kind: "limit", measure: "toolTimeTotalMs", max: 5 }, { kind: "limit", measure: "toolTimeSlowestMs", max: 5 },
  { kind: "calls", order: "any", extra: "forbid", calls: [{ name: "lookup" }] }, { kind: "calls", order: "same", extra: "allow", calls: [{ name: "issue_refund" }] },
  ...(["any", "every", "last"] as const).flatMap((calls): Rule[] => [{ kind: "value", from: { in: "toolResult", tool: "issue_refund", path: "", calls }, test: { is: "exists" } }, { kind: "shape", from: { in: "toolArgument", tool: "issue_refund", path: "", calls }, shape: { type: "object", fields: {} } }]),
  { kind: "tools", operation: "forbidden", names: ["issue_refund"] }, { kind: "tools", operation: "allowed", names: ["lookup"] }, { kind: "toolCount", name: "issue_refund", groupBy: "", max: 1 }, { kind: "toolArgument", name: "issue_refund", path: "a", equals: 1, match: "all" }, { kind: "budget", metric: "toolCalls", max: 0 },
];

describe("a tool that the model asked for and no step shows", () => {
  const shapes: Array<[string, Step[]]> = [
    ["a GenAI message", [agent(), model("ask", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "issue_refund", arguments: {} }] }]) })]],
    ["an AI SDK response", [agent(), model("ask", { "ai.operationId": "ai.generateText.doGenerate", "ai.response.toolCalls": JSON.stringify([{ toolCallId: "c1", toolName: "issue_refund", input: "{}" }]) })]],
    ["a finish reason only", [agent(), model("ask", { "gen_ai.response.finish_reasons": "tool_calls" })]],
  ];
  for (const [name, steps] of shapes) test(`${name}: no tool check decides anything`, () => {
    const captured = snapshot(...steps);
    expect(captured.complete).toBe(true);
    for (const rule of never) expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, "inconclusive"]);
  });
  test("a request that only the payload of a reply holds stops every new tool check", () => {
    snapshot(agent(), model("ask", {}));
    sql().query("UPDATE spans SET output_payload=? WHERE id='ask'").run('[{"role":"assistant","tool_calls":[{"id":"c1","type":"function","function":{"name":"issue_refund","arguments":"{}"}}]}]');
    const captured = loadSnapshot("run");
    for (const rule of never) expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, "inconclusive"]);
  });
  describe("one tool has a step and another only a trace of its request", () => {
    /** Limits on every tool that one call already exceeds. */
    const brokenByLookup = new Set(never.filter(rule => rule.kind === "budget" || rule.kind === "limit" && rule.tool === undefined));
    const asked = (text = "") => JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }, { type: "tool_call", id: "c1", name: "lookup", arguments: {} }, { type: "tool_call", id: "c2", name: "issue_refund", arguments: {} }] }]);
    const lookup: Step = { id: "lookup", start: 10, end: 20, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup", "gen_ai.tool.call.arguments": "{}" } };
    const event = (name: string, attributes: Record<string, Value>): Event => ({ name, attributes: Object.entries(attributes) });
    const sources: Array<[string, Step, string?]> = [
      ["a message that the exporter cut", model("ask", { "gen_ai.output.messages": asked().slice(0, 150) })],
      ["a list of calls that the exporter cut", model("ask", { "ai.response.toolCalls": '[{"toolCallId":"c1","toolName":"lookup","input":"{}"},{"toolCallId":"c2","toolName":"issue' })],
      ["attributes too large to load", model("ask", { "gen_ai.output.messages": asked("x".repeat(L.MAX_PAYLOAD_BYTES)) })],
      ["a payload too large to load", model("ask", {}), asked("x".repeat(L.MAX_PAYLOAD_BYTES))],
      ["a cut payload", model("ask", {}), asked().slice(0, 150)],
      ["a payload with JSON in a JSON string", model("ask", {}), JSON.stringify(asked())],
      ["a choice event", model("ask", {}, { events: [event("gen_ai.choice", { finish_reason: "tool_calls", message: '{"tool_calls":[{"id":"c1","function":{"name":"lookup"}},{"id":"c2","function":{"name":"issue_refund"}}]}' })] })],
      ["an event with the details of the call", model("ask", {}, { events: [event("gen_ai.client.inference.operation.details", { "gen_ai.output.messages": asked() })] })],
      ["attributes that were dropped", model("ask", { "gen_ai.prompt.0.content": "hi" }, { droppedAttributesCount: 9 })],
      ["a raw event stream", model("ask", {}), 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c2","function":{"name":"issue_refund"}}]}}]}\n\ndata: [DONE]'],
      ["a message cut to its first character", model("ask", { "gen_ai.output.messages": "[" })],
      ["events that were dropped", model("ask", {}, { droppedEventsCount: 1 })],
    ];
    for (const [name, step, payload] of sources) test(name, () => {
      for (const steps of [[agent(), step, lookup], [agent(), step]]) {
        snapshot(...steps);
        if (payload) sql().query("UPDATE spans SET output_payload=? WHERE id='ask'").run(payload);
        const captured = loadSnapshot("run");
        // The step that is recorded may still break a rule by itself.
        for (const rule of never) expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, steps.length > 2 && brokenByLookup.has(rule) ? "fail" : "inconclusive"]);
      }
    });
    test("one request that is described in several places counts once", () => {
      const once = '[{"role":"assistant","tool_calls":[{"id":"c1","type":"function","function":{"name":"lookup","arguments":"{}"}}]}]';
      const step = model("ask", { "gen_ai.output.messages": once }, { events: [event("gen_ai.choice", { finish_reason: "tool_calls", message: once }), event("gen_ai.client.inference.operation.details", { "gen_ai.output.messages": once })] });
      snapshot(agent(), step, lookup);
      sql().query("UPDATE spans SET output_payload=? WHERE id='ask'").run(once);
      const captured = loadSnapshot("run");
      expect(evaluateRule(never[0], captured).status).toBe("pass");
    });
    test("a long prompt does not hide a short reply, in one attribute or in many", () => {
      const said = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "ok" }] }]), long = "p".repeat(L.MAX_PAYLOAD_BYTES + 5_000);
      const prompts: Array<Record<string, Value>> = [{ "gen_ai.input.messages": long }, Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`gen_ai.prompt.${index}.content`, "p".repeat(800)]))];
      for (const prompt of prompts) {
        expect(evaluateRule(never[0], snapshot(agent(), model("ask", { ...prompt, "gen_ai.output.messages": said }), lookup)).status).toBe("pass");
        expect(evaluateRule(never[0], snapshot(agent(), model("ask", { ...prompt, "gen_ai.output.messages": asked() }), lookup)).status).toBe("inconclusive");
      }
    });
    test("a long step stored before receipts were kept is no less clear than a short one", () => {
      snapshot(agent(), model("ask", { "gen_ai.input.messages": "p".repeat(L.MAX_PAYLOAD_BYTES), "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"ok"}]}]' }), lookup);
      sql().query("UPDATE spans SET otlp_evidence=NULL WHERE id='ask'").run();
      expect(loadSnapshot("run")).toMatchObject({ toolsComplete: true, reportedChecks: { complete: true } });
    });
    test("a long prompt never becomes the input of a case by accident", () => {
      const chat = (tools: string) => snapshot({ ...model("root", { "gen_ai.input.messages": '[{"role":"system","parts":[{"type":"text","content":"You are a bot"}]},{"role":"user","parts":[{"type":"text","content":"Refund 4471"}]}]',
        "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"ok"}]}]', "gen_ai.tool.definitions": tools }) });
      expect(chat("[]").input).toBe("Refund 4471");
      expect(chat(JSON.stringify("x".repeat(L.MAX_PAYLOAD_BYTES))).input).toBeNull();
    });
    test("a reply that starts like JSON or talks about tools is still whole", () => {
      for (const content of ['{"status":"ok"}\n\nAnything else?', '{"a":1}\n{"a":2}', "[[Refunds]] are described here.", "[{placeholder}] is yours to fill.", 'Send {"tool_calls": []} to stop.'])
        expect([content, evaluateRule(never[0], snapshot(agent(), model("ask", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content }] }]) }), lookup)).status]).toEqual([content, "pass"]);
    });
    test("a run without a model step is judged by its own output", () => {
      expect(evaluateRule(never[0], snapshot(agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": asked() } }))).status).toBe("inconclusive");
    });
  });
  test("a run without any request can say that no tool ran", () => {
    const captured = snapshot(agent(), model("ask", { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"No."}]}]' }));
    expect(evaluateRule(never[0], captured).status).toBe("pass");
  });
});

describe("tool results", () => {
  const result = (value: unknown, more: Partial<Step> = {}) => snapshot(agent(), refund("refund", { order: 1 }, value, more)).tools[0].result;
  const status = (check: Rule & { kind: "value" }, ...values: unknown[]) => grade(check, agent(), model("ask"), ...values.map((value, index) => refund(`r${index}`, {}, value, { start: 10 + index * 10, end: 15 + index * 10 }))).status;
  const field = (test: (Rule & { kind: "value" })["test"], path = "status"): Rule & { kind: "value" } => ({ kind: "value", from: { in: "toolResult", tool: "issue_refund", path, calls: "every" }, test });
  test("are read as JSON when they parse and as text otherwise", () => {
    expect(result({ status: "pending" })).toEqual({ status: "available", source: "outputPayload", format: "json", value: { status: "pending" } });
    expect(result("[INFO] refund queued")).toEqual({ status: "available", source: "outputPayload", format: "text", value: "[INFO] refund queued" });
  });
  test("keep the reason they cannot be read", () => {
    expect(result(undefined)?.status).toBe("missing");
    expect(result("x".repeat(L.MAX_TOOL_RESULT_BYTES + 1))?.status).toBe("truncated");
    expect(result('{"total":12345678901234567890}')?.status).toBe("truncated");
    expect(result('{"a":1,"a":2}')?.status).toBe("invalid");
    expect(result('{"status":"pend')?.status).toBe("invalid");
    expect(result('[{"status":"pend')?.status).toBe("invalid");
    expect(result({ api_key: ["sk", "live", "0123456789abcdefghijklmnop"].join("-") })?.status).toBe("redacted");
    expect(result('{"note":"[TRUNCATED]"}')?.status).toBe("redacted");
  });
  test("that were lost never satisfy a check that something is absent", () => {
    for (const lost of [undefined, "x".repeat(5000), '{"status":"pend', '{"note":"[TRUNCATED]"}', { api_key: ["sk", "live", "0123456789abcdefghijklmnop"].join("-") }]) {
      for (const path of ["", "status"]) expect(status(field({ is: "notContains", text: "error" }, path), lost)).toBe("inconclusive");
      expect(status(field({ is: "notContains", text: "error" }), { status: "ok" }, lost)).toBe("inconclusive");
    }
    expect(status(field({ is: "notContains", text: "error" }), { status: "ok" }, { status: "ok" })).toBe("pass");
    expect(status(field({ is: "notContains", text: "error" }))).toBe("fail");
  });
  test("text and numbers stay different", () => {
    expect(status(field({ is: "equals", value: 129 }), { status: "129" })).toBe("fail");
    expect(status(field({ is: "equals", value: 129 }), { status: 129 })).toBe("pass");
  });
  test("over the total keep the first ones and mark the rest", () => {
    const captured = snapshot(agent(), ...Array.from({ length: 6 }, (_, index) => refund(`r${index}`, {}, { text: "y".repeat(14_000) }, { start: 10 + index, end: 11 + index })));
    expect(captured.tools.map(tool => tool.result?.status)).toEqual(["available", "available", "available", "available", "truncated", "truncated"]);
    expect(captured).toMatchObject({ truncated: false, redacted: false });
  });
  test("a judge reads a long result to its end, and nothing of one that is too long", () => {
    const rule: Rule = { kind: "rubric", provider: "openai", model: "gpt-5.4-mini", rubric: "Correct", threshold: 1, requirements: [{ id: "r", text: "The amount is the one on the page." }], evidence: { toolPath: true, toolResults: true } };
    const asked = (result: unknown) => judgeEvidence(rule, snapshot(agent(), model("ask"), refund("page", {}, result), model("answer", SAID, { start: 80, end: 85 })), INPUT);
    const page = (length: number) => `${"word ".repeat(length / 5)}The last line.`;
    for (const long of [page(12_000), { page: page(12_000) }, { error: page(12_000) }, [...Array.from({ length: 400 }, (_, row) => ({ row })), "The last line."]]) {
      const evidence = asked(long);
      expect(evidence.gap).toBeNull();
      expect(JSON.stringify(evidence)).toContain("The last line.");
    }
    for (const over of [page(17_000), { page: page(17_000) }]) {
      const evidence = asked(over); if (evidence.gap !== null) throw new Error(evidence.gap);
      expect(JSON.stringify(evidence.record)).not.toContain("word word"); expect(evidence.missing?.reason).toStartWith("The results of issue_refund");
    }
  });
  test("long tool inputs are left out as before, so they take no room from a short one", () => {
    const refunded: Rule = { kind: "toolArgument", name: "issue_refund", path: "order", equals: 4471, match: "any" };
    const write = (id: string, length: number) => refund(id, { body: "x".repeat(length) }, "ok");
    const run = snapshot(agent(), model("ask"), write("a", 7900), write("b", 7900), write("c", 500), refund("d", { order: 4471 }, {}));
    expect(run.tools.map(tool => tool.arguments?.status)).toEqual(["truncated", "truncated", "available", "available"]);
    expect(evaluateRule(refunded, run).status).toBe("pass");
  });
  test("a secret deep inside a long result still hides the result", () => {
    for (const secret of [{ password: "hunter2" }, { note: `sk-proj-${"x".repeat(50)}` }]) {
      expect(snapshot(agent(), refund("rows", {}, [...Array.from({ length: 400 }, (_, row) => ({ row })), { a: { b: [secret] } }])).tools[0].result).toMatchObject({ status: "redacted", value: null });
    }
  });
  test("a 1 MiB result leaves every unrelated check as it was", () => {
    const steps = (value: unknown) => [agent(), model("think"), refund("refund", { order: 1 }, value)], unrelated: Rule[] = [
      { kind: "errors", max: 0 }, { kind: "output", operation: "contains", value: "$129" }, { kind: "tools", operation: "exact", names: ["issue_refund"] }, { kind: "toolCount", name: "issue_refund", groupBy: "", max: 1 },
      { kind: "toolArgument", name: "issue_refund", path: "order", equals: 1, match: "all" }, { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "issue_refund", args: { match: "exact", value: { order: 1 } } }] },
      { kind: "limit", measure: "toolCalls", max: 1 }, { kind: "limit", measure: "modelCalls", max: 1 }, { kind: "budget", metric: "durationMs", max: 1000 },
    ];
    for (const large of [{ rows: "z".repeat(1024 * 1024) }, "z".repeat(1024 * 1024)]) {
      const captured = snapshot(...steps(large));
      expect(captured).toMatchObject({ truncated: false, redacted: false, toolsComplete: true });
      for (const rule of unrelated) expect([rule.kind, evaluateRule(rule, captured).status]).toEqual([rule.kind, "pass"]);
      expect(evaluateRule(field({ is: "exists" }, ""), captured).status).toBe("inconclusive");
    }
  });
  test("a failure that only a large result reports still counts as a failed step", () => {
    const large = { isError: true, rows: "z".repeat(100_000) };
    expect(grade({ kind: "errors", max: 0 }, agent(), refund("refund", {}, large))).toMatchObject({ status: "fail", reason: "1 step failed: issue_refund. The limit is 0." });
  });
});

describe("model calls", () => {
  const count = (...steps: Step[]) => snapshot(agent(), ...steps).modelCalls;
  test("are counted once, although an SDK wraps each request in a span of its own", () => {
    expect(count()).toBe(0);
    expect(count(model("a"), model("b", {}, { start: 11, end: 19 }))).toBe(2);
    expect(count(model("outer", { "ai.operationId": "ai.generateText" }), model("a", { "ai.operationId": "ai.generateText.doGenerate" }, { parent: "outer" }), model("b", { "ai.operationId": "ai.generateText.doGenerate" }, { parent: "outer" }))).toBe(2);
  });
  test("are unknown when one request may be described twice, or the run did not end", () => {
    expect(count(model("outer"), model("inner", {}, { parent: "outer" }))).toBeNull();
    expect(count(model("a", {}, { end: 0 }))).toBeNull();
    expect(grade({ kind: "limit", measure: "modelCalls", max: 9 }, agent(), model("outer"), model("inner", {}, { parent: "outer" })).status).toBe("inconclusive");
  });
});

describe("checks reported by the user's own code", () => {
  const rule: Rule = { kind: "reported", name: "ledger" };
  const graded = (check: Rule, events: Event[], more: Partial<Step> = {}) => grade(check, agent({ events, ...more }));
  test("pass, fail and stay unknown as reported", () => {
    expect(graded(rule, [report({ name: "ledger", result: "pass", score: 1, version: "3", reason: "Row 249" })])).toMatchObject({ status: "pass", evaluatorVersion: "reported:1", source: "code", actual: { result: "pass", score: 1, version: "3", reason: "Row 249" }, spanIds: ["root"] });
    expect(graded(rule, [report({ name: "ledger", result: "fail" })])).toMatchObject({ status: "fail", reason: "Your check ledger reported a failure." });
    expect(graded(rule, [report({ name: "ledger", result: "inconclusive" })]).status).toBe("inconclusive");
    expect(graded(rule, [report({ name: "other", result: "pass" })])).toMatchObject({ status: "inconclusive", reason: "ledger was not reported in this run." });
  });
  test("reporting again until it passes decides nothing", () => {
    expect(graded(rule, [report({ name: "ledger", result: "fail" }), report({ name: "ledger", result: "pass" })])).toMatchObject({ status: "inconclusive", reason: "ledger was reported 2 times. Report it once in a run." });
    expect(grade(rule, agent({ events: [report({ name: "ledger", result: "pass" })] }), model("m", {}, { events: [report({ name: "ledger", result: "pass" })] })).status).toBe("inconclusive");
  });
  test("a report that may have been lost keeps the check unknown", () => {
    const passing = report({ name: "ledger", result: "pass" });
    expect(graded(rule, [passing], { droppedEventsCount: 1 }).status).toBe("inconclusive");
    expect(graded(rule, [...Array.from({ length: 128 }, (): Event => ({ name: "token", attributes: [] })), passing]).status).toBe("inconclusive");
    expect(graded(rule, [passing, ...Array.from({ length: 128 }, (): Event => ({ name: "token", attributes: [] }))]).status).toBe("inconclusive");
    expect(graded(rule, [passing, report({ result: "fail" })]).status).toBe("inconclusive");
    expect(graded(rule, [passing, { ...report({}), attributes: [["runphantom.check.name", "ledger"], ["runphantom.check.name", "other"], ["runphantom.check.result", "fail"]] }]).status).toBe("inconclusive");
    expect(graded(rule, [passing, ...Array.from({ length: L.MAX_REPORTED_CHECKS }, (_, index) => report({ name: `c${index}`, result: "pass" }))]).status).toBe("inconclusive");
    snapshot(agent({ events: [passing] }), model("m"));
    sql().query("UPDATE spans SET otlp_evidence=? WHERE id='m'").run(`{"runphantom.check"${"x".repeat(20)}`.replace("runphantom", "\"runphantom"));
    expect(evaluateRule(rule, loadSnapshot("run")).status).toBe("inconclusive");
    sql().query("UPDATE spans SET otlp_evidence=? WHERE id='m'").run("x".repeat(L.MAX_PAYLOAD_BYTES + 1));
    expect(evaluateRule(rule, loadSnapshot("run")).status).toBe("inconclusive");
  });
  test("a report with unclear fields is unknown, never a pass", () => {
    for (const fields of [{ result: "passed" }, { result: true }, {}, { result: "pass", score: 2 }, { result: "pass", score: "1" }, { result: "pass", version: 3 }] as Array<Record<string, Value>>) expect(graded(rule, [report({ name: "ledger", ...fields })]).status).toBe("inconclusive");
    expect(graded(rule, [{ ...report({ name: "ledger", result: "pass" }), droppedAttributesCount: 1 }]).status).toBe("inconclusive");
    expect(graded(rule, [{ ...report({ name: "ledger", result: "pass" }), attributes: [["runphantom.check.name", "ledger"], ["runphantom.check.result", "fail"], ["runphantom.check.result", "pass"]] }]).status).toBe("inconclusive");
  });
  test("a minimum score and a checker version are enforced", () => {
    const scored = (minScore: number, score?: number) => graded({ ...rule, minScore } as Rule, [report({ name: "ledger", result: "pass", ...(score === undefined ? {} : { score }) })]).status;
    expect([scored(.8, .8), scored(.8, .79), scored(.8), scored(0)]).toEqual(["pass", "fail", "inconclusive", "inconclusive"]);
    const versioned = (version?: string) => graded({ ...rule, checkerVersion: "3" } as Rule, [report({ name: "ledger", result: "pass", ...(version === undefined ? {} : { version }) })]).status;
    expect([versioned("3"), versioned("2"), versioned()]).toEqual(["pass", "inconclusive", "inconclusive"]);
  });
  test("a run saved before reports were read stays unknown", () => {
    const { reportedChecks: _reports, ...older } = snapshot(agent({ events: [report({ name: "ledger", result: "pass" })] }));
    expect(evaluateRule(rule, older).status).toBe("inconclusive");
  });
});

async function api(pathname: string, body?: unknown) {
  const response = await fetch(base + pathname, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function experiment(rules: Rule[], runId: string, name = "Run"): Promise<Experiment> {
  const { datasetId } = service.createDataset({ name }), revision = service.updateDataset(datasetId, { expectedVersion: 1, cases: [{ name: "Case", input: INPUT, rules }] });
  const { id } = service.start({ datasetId, name, assignments: [{ caseId: revision.cases[0].id, runId }] });
  for (let turn = 0; turn < 400; turn++) { const value = service.getExperiment(id); if (value.status === "completed") return value; await Bun.sleep(5); }
  throw new Error("The experiment did not finish");
}
const kinds: Rule[] = [
  { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "issue_refund", args: { match: "partial", value: { orderId: "4471" }, ignore: ["requestId"] } }] },
  { kind: "value", from: { in: "toolResult", tool: "issue_refund", path: "status", calls: "every" }, test: { is: "equals", value: "ok" } },
  { kind: "shape", from: { in: "toolResult", tool: "issue_refund", path: "", calls: "last" }, shape: { type: "object", fields: { status: { type: "string" } } } },
  { kind: "limit", measure: "toolCalls", tool: "issue_refund", max: 1 }, { kind: "reported", name: "ledger", minScore: .5 },
];

test("preview and experiment give the same results, and a preview stores nothing", async () => {
  capture("twice", [agent({ events: [report({ name: "ledger", result: "pass", score: .4 })] }), model("ask"), refund("a", { orderId: "4471", requestId: "1" }, { status: "ok" }), refund("b", { orderId: "4471", requestId: "2" }, { status: "pending" }, { start: 30, end: 40 })]);
  const rules = [...kinds, { kind: "errors", max: 0 }, { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 }] as Rule[], before = sql().query("SELECT total_changes() n").get();
  const preview = await api("/checks/preview", { runId: "twice", rules });
  expect(preview.status).toBe(200);
  expect(sql().query("SELECT total_changes() n").get()).toEqual(before);
  expect(preview.body).toMatchObject({ runId: "twice", updatedAt: 10 });
  expect(preview.body.checks).toEqual((await experiment(rules, "twice")).results[0].checks);
  expect(preview.body.checks.map((check: RuleResult) => check.status)).toEqual(["fail", "fail", "pass", "fail", "fail", "pass", "fail"]);
  expect(preview.body.checks[0].reason).toBe("issue_refund was called 2 times. Expected 1.");
});
test("a preview refuses a bad request and never asks a model", async () => {
  capture("run", [agent()]);
  const rubric = { kind: "rubric", provider: "openai", model: "judge", rubric: "Polite?", threshold: .5 };
  expect((await api("/checks/preview", { runId: "run", rules: [rubric] })).body.checks[0]).toMatchObject({ status: "inconclusive", source: "code" });
  for (const body of [{ runId: "run", rules: [] }, { runId: "run" }, { runId: "run", rules: Array(9).fill({ kind: "json" }) }, { runId: "run", rules: [{ kind: "limit", measure: "toolCalls" }] }, { runId: "run", rules: [{ kind: "json" }], extra: 1 }, []]) expect((await api("/checks/preview", body)).status).toBe(400);
  expect((await api("/checks/preview", { runId: "gone", rules: [{ kind: "json" }] })).status).toBe(404);
});

describe("good runs", () => {
  const passes: Rule[] = [{ kind: "output", operation: "contains", value: "$129" }], fails: Rule[] = [{ kind: "output", operation: "contains", value: "$1,000" }];
  const good = async (runId = "bad") => (await api(`/good-runs?runId=${runId}`)).body.map((item: { runId: string }) => item.runId);
  test("have the same input and a pass as their newest result", async () => {
    for (const [index, id] of ["bad", "first", "second", "ungraded", "weak", "disputed", "third", "fourth"].entries()) capture(id, [agent()], { startedAt: 100 + index });
    capture("elsewhere", [agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": "Another question", "runphantom.output": REPLY } })]);
    expect(await good()).toEqual([]);
    for (const id of ["bad", "first", "second"]) await experiment(passes, id);
    expect(await good()).toEqual(["second", "first"]);
    await experiment(passes, "weak"); await Bun.sleep(2); await experiment(fails, "weak");
    const disputed = await experiment(passes, "disputed");
    service.addReview(disputed.id, { caseId: disputed.results[0].caseId, rating: "fail" });
    expect(await good()).toEqual(["second", "first"]);
    for (const id of ["third", "fourth"]) await experiment(passes, id);
    expect(await good()).toEqual(["fourth", "third", "second"]);
    for (const [table, column] of [["spans", "run_id"], ["runs", "id"]]) sql().query(`DELETE FROM ${table} WHERE ${column}='fourth'`).run();
    expect(await good()).toEqual(["third", "second", "first"]);
    expect(await good("elsewhere")).toEqual([]);
  });
  test("the query is checked", async () => {
    expect((await api("/good-runs")).status).toBe(400);
    expect((await api("/good-runs?runId=a&runId=b")).status).toBe(400);
    expect((await api("/good-runs?runId=gone")).status).toBe(404);
  });
});

test("a reason never carries captured text into a report", async () => {
  const marker = "MARKER-7f3a";
  capture("leaky", [{ ...agent({ events: [report({ name: "ledger", result: "fail", reason: marker })] }), attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": `{"status":"${marker}"}` } }, model("ask"), refund("a", { orderId: marker, status: marker }, { status: marker }, { code: 2 })]);
  const rules: Rule[] = [...kinds, { kind: "jsonPath", path: "status", equals: "ok" }, { kind: "toolArgument", name: "issue_refund", path: "status", equals: "ok", match: "all" }, { kind: "output", operation: "equals", value: "ok" }];
  const saved = await experiment(rules, "leaky"), json = service.report(saved.id, undefined, true);
  expect(saved.results[0].checks.filter(check => check.status === "fail").length).toBeGreaterThan(5);
  expect(JSON.stringify(saved.results[0].checks)).toContain(marker);
  for (const text of [JSON.stringify(json), evaluationReportJUnit(json), releaseReport(json).markdown]) expect(text).not.toContain(marker);
});

test("a reason that a tool may have run unseen names the tool of the check, not the text of the reply", async () => {
  const marker = "jane-roe";
  capture("stated", [agent(), model("ask", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: `https://acme.test/customers/${marker}/issue_refund` }] }]) })]);
  const saved = await experiment([0, 5, 6, 7, 12, 14, 15].map(index => never[index]), "stated"), json = service.report(saved.id, undefined, true);
  expect(saved.results[0].checks.filter(check => check.reason.includes("states issue_refund,"))).toHaveLength(7);
  for (const text of [JSON.stringify(json), evaluationReportJUnit(json), releaseReport(json).markdown]) expect(text).not.toContain(marker);
});

test("a failure blames only tools that certainly did not run", () => {
  const steps = [agent(), model("ask", { "ai.response.toolCalls": '[{"toolCallId":"c1","toolName":"refund_b","input":"{}"}]' })];
  for (const operation of ["required", "sequence", "exact", "unordered"] as const)
    expect(grade({ kind: "tools", operation, names: ["absent_a", "refund_b"] }, ...steps)).toMatchObject({ status: "fail", reason: "absent_a was never called." });
});

test("a dataset that fitted before tool results were kept still fits", async () => {
  // 50 cases of about 60 KiB each leave almost nothing of the 3 MiB limit.
  const big = Array.from({ length: 13 }, (_, index) => refund(`t${index}`, { orderId: "4471", pad: "a".repeat(1200) }, { status: "ok", pad: "b".repeat(1200) }, { start: 10 + index, end: 11 + index }));
  capture("big", [agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": "r".repeat(16_000) } }), ...big]);
  const full = loadSnapshot("big");
  const { datasetId } = service.createDataset({ name: "Big" }), reads: Rule = { kind: "value", from: { in: "toolResult", tool: "issue_refund", path: "status", calls: "any" }, test: { is: "equals", value: "ok" } };
  const extra = Buffer.byteLength(JSON.stringify(full)), padding = Math.floor((L.MAX_FROZEN_EXPERIMENT - 50 * (extra - 14_000)) / 50) - 900;
  const cases = Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input: INPUT, tags: [], rules: [index === 0 ? reads : { kind: "json" } as Rule, ...Array.from({ length: Math.min(7, Math.floor(padding / 4000)) }, (): Rule => ({ kind: "output", operation: "contains", value: "p".repeat(3900) }))] }));
  const revision = service.updateDataset(datasetId, { expectedVersion: 1, cases });
  const { id } = service.start({ datasetId, name: "Big", assignments: revision.cases.map(item => ({ caseId: item.id, runId: "big" })) });
  const [reader, ...others] = service.getExperiment(id).results;
  expect(others.some(item => item.snapshot.tools.some(tool => tool.result?.status === "shed"))).toBe(true);
  expect(reader.snapshot.tools[0].result?.status).toBe("available");
  for (const { snapshot: { tools, toolInventory } } of others) { expect(toolInventory).toBe("reconciled"); expect(tools[0].arguments?.status).toBe("available"); }
});

test("agents are told about every check that can be saved", () => {
  const schema = JSON.stringify(EVALUATION_TOOLS.find(tool => tool.name === "eval_dataset")!.inputSchema);
  for (const kind of ["calls", "value", "shape", "limit", "reported"]) expect(schema).toContain(`"const":"${kind}"`);
});

test("an input that cannot be kept refuses the save instead of saving a case without it", () => {
  const { datasetId } = service.createDataset({ name: "Inputs" }), rules = [{ kind: "json" }], save = (input: string) => () => service.updateDataset(datasetId, { expectedVersion: 1, cases: [{ name: "Long", input, rules }] });
  expect(save("é".repeat(10_000))).toThrow("longer than 16 KiB");
  expect(save(`Use the key sk-proj-${"x".repeat(50)}`)).toThrow("credential");
  expect(save("é".repeat(8_000))().cases[0].input).toHaveLength(8_000);
});

describe("evidence that looks whole but is not", () => {
  const value = (from: "toolResult" | "toolArgument", test: (Rule & { kind: "value" })["test"], path = ""): Rule => ({ kind: "value", from: { in: from, tool: "issue_refund", path, calls: "every" }, test });
  const clean: (Rule & { kind: "value" })["test"] = { is: "notContains", text: "denied" };
  const status = (rule: Rule, args: unknown, result: unknown) => grade(rule, agent(), model("ask"), refund("r", args, result)).status;
  test("a mask is never a value", () => {
    for (const mask of ["<redacted>", "[REDACTED_EMAIL]", "[FILTERED]", "***", "[REDACTED]"]) {
      for (const test of [clean, { is: "exists" }, { is: "type", type: "string" }] as const) {
        expect([mask, test.is, status(value("toolResult", test), {}, mask)]).toEqual([mask, test.is, "inconclusive"]);
        for (const from of ["toolResult", "toolArgument"] as const) expect([mask, from, test.is, status(value(from, test, "note"), { note: mask }, { note: mask })]).toEqual([mask, from, test.is, "inconclusive"]);
      }
      expect(status(value("toolResult", { is: "exists" }, "refund.id"), {}, { refund: mask })).toBe("inconclusive");
      expect(status({ kind: "shape", from: { in: "toolArgument", tool: "issue_refund", path: "", calls: "every" }, shape: { type: "object", fields: { note: { type: "string" } } } }, { note: mask }, {})).toBe("inconclusive");
      expect(status({ kind: "calls", order: "same", extra: "forbid", calls: [{ name: "issue_refund", args: { match: "exact", value: { note: "x" } } }] }, { note: mask }, {})).toBe("inconclusive");
    }
    const same: Rule = { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "issue_refund", args: { match: "exact", value: { note: "[FILTERED]", id: 1 } } }] };
    expect(status(same, { note: "[FILTERED]", id: 1 }, {})).toBe("inconclusive");
    expect(status({ ...same, calls: [{ name: "issue_refund", args: { match: "exact", value: { note: "[FILTERED]", id: 1 }, ignore: ["note"] } }] }, { note: "[FILTERED]", id: 1 }, {})).toBe("pass");
  });
  test("a field beside a masked one, a hash and stars in prose are read as written", () => {
    expect(status(value("toolResult", { is: "equals", value: "ok" }, "status"), {}, { status: "ok", email: "[REDACTED_EMAIL]" })).toBe("pass");
    expect(status(value("toolResult", { is: "exists" }, "sum"), {}, { sum: "d41d8cd98f00b204e9800998ecf8427e" })).toBe("pass");
    expect(status(value("toolResult", clean), {}, "The refund is ***done***.")).toBe("pass");
  });
  test("a mask inside a reply hides what is not there, not what is", () => {
    const reply = (text: string) => agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": text } });
    const judged = (rule: Rule, text: string) => grade(rule, reply(text), model("ask")).status, masked = "Refund sent to [REDACTED_EMAIL].";
    const both = (operation: "contains" | "notContains", text: string): Rule[] => [{ kind: "output", operation, value: text }, { kind: "value", from: { in: "response" }, test: { is: operation, text } }];
    for (const rule of [...both("contains", "Refund sent"), ...both("notContains", "denied")]) expect(judged(rule, "Refund sent.")).toBe("pass");
    for (const rule of both("contains", "Refund sent")) expect(judged(rule, masked)).toBe("pass");
    for (const rule of both("notContains", "Refund")) expect(judged(rule, masked)).toBe("fail");
    for (const rule of [...both("contains", "jane@"), ...both("notContains", "denied")]) expect(judged(rule, masked)).toBe("inconclusive");
  });
  test("a list that was cut is not plain text", () => {
    for (const cut of ['["order 4471", "den', "[1, 2, 3, 4", "[true, fal", '{"status":"den', "["]) expect([cut, status(value("toolResult", clean), {}, cut)]).toEqual([cut, "inconclusive"]);
    for (const whole of ["[INFO] refund queued", "[1, 2] and more", "{done}"]) expect([whole, status(value("toolResult", clean), {}, whole)]).toEqual([whole, "pass"]);
  });
  test("one call that was traced twice is neither one nor two", () => {
    const traced = (id: string, start: number, end: number, call = "call_abcdef12"): Step => { const step = refund(id, {}, {}, { start, end }); return { ...step, attributes: { ...step.attributes, "gen_ai.tool.call.id": call } }; };
    const asked = model("ask", { "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"tool_call","id":"call_abcdef12","name":"issue_refund","arguments":{}}]}]' });
    const path = (count: number, order: "any" | "same" = "any"): Rule => ({ kind: "calls", order, extra: "forbid", calls: Array.from({ length: count }, () => ({ name: "issue_refund" })) }), limit = (bounds: object): Rule => ({ kind: "limit", measure: "toolCalls", ...bounds });
    const twice = [agent(), asked, traced("a", 10, 20), traced("b", 11, 19)];
    for (const rule of [path(2), path(1), limit({ min: 2 }), limit({ max: 1 }), limit({ tool: "issue_refund", min: 2 })]) expect([rule, grade(rule, ...twice).status]).toEqual([rule, "inconclusive"]);
    expect(grade(limit({ max: 2 }), ...twice).status).toBe("pass");
    expect(grade(limit({ max: 0 }), ...twice).status).toBe("fail");
    // The same request that runs again later is a second call.
    expect(grade(limit({ max: 1 }), agent(), asked, traced("a", 10, 20), traced("b", 30, 40)).status).toBe("fail");
    expect(grade(path(2, "same"), agent(), asked, traced("a", 10, 20), traced("b", 30, 40)).status).toBe("pass");
  });
  test("older checks refuse a mask in what they compare", () => {
    const args: Rule = { kind: "toolArgument", name: "issue_refund", path: "order.id", equals: "1", match: "all" }, count: Rule = { kind: "toolCount", name: "issue_refund", groupBy: "id", max: 1 };
    for (const order of ["[MASKED]", { id: "[MASKED]" }, { id: "****4242" }]) expect([order, status(args, { order }, {})]).toEqual([order, "inconclusive"]);
    expect(status(args, { order: { id: "1" }, email: "[MASKED]" }, {})).toBe("pass");
    expect(grade(count, agent(), model("ask"), refund("a", { id: "[MASKED]" }, {}), refund("b", { id: "[MASKED]" }, {}, { start: 30, end: 40 })).status).toBe("inconclusive");
    const reply = (value: object) => agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": INPUT, "runphantom.output": JSON.stringify(value) } });
    for (const order of ["[MASKED]", { id: "[MASKED]" }]) expect(grade({ kind: "jsonPath", path: "order.id", equals: "1" }, reply({ order }), model("ask")).status).toBe("inconclusive");
    expect(grade({ kind: "jsonPath", path: "id", equals: "1" }, reply({ id: "1", email: "[MASKED]" }), model("ask")).status).toBe("pass");
  });
  test("the marks of common redaction tools are known", () => {
    for (const mark of ["****4242", "**** **** **** 4242", "j***@example.com", "sk-****1234", "XXX-XX-1234", "<EMAIL_ADDRESS>", "<PERSON>", "[EMAIL]", "[PII]", "[REDACTED:email]", "[NAME_1]"])
      expect([mark, status(value("toolResult", { is: "notContains", text: "4111" }), {}, `card or person ${mark} here`)]).toEqual([mark, "inconclusive"]);
    for (const plain of ["**bold** and ***both***", "Your total is **129** today", "| **2024** | ok |", "2**100", "XXX", "a [link](https://a.test)", "<b>EMAIL</b>", "[1] first", "x * 2 ** 3"]) expect([plain, status(value("toolResult", clean), {}, plain)]).toEqual([plain, "pass"]);
  });
  test("a masked reply without room for its mark decides nothing", () => {
    const absent: Rule = { kind: "output", operation: "notContains", value: "zz" }, marked = new Set<boolean>();
    for (let room = 0; room < 40; room++) {
      const full = snapshot(agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": "in", "runphantom.output": "[MASKED] w" } }));
      delete full.output.masked; delete full.earlierText; delete full.toolInventory; full.output.complete = true;
      addSnapshotExtras(full, { complete: true, items: [] }, [], value => ({ value, redacted: false, truncated: false }), Buffer.byteLength(JSON.stringify(full)) + room);
      marked.add(full.output.masked === true);
      expect([room, evaluateRule(absent, full).status]).toEqual([room, "inconclusive"]);
    }
    expect(marked.size).toBe(2);
  });
  test("long runs of digits do not stall the reader", () => {
    const digits = "1234567890".repeat(1_600), started = performance.now();
    snapshot(agent(), ...Array.from({ length: 60 }, (_, index) => model(`m${index}`, { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: digits }] }]) })));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
  test("one ID on two tools is no repeat, and three steps can be two calls", () => {
    const step = (id: string, name: string, start: number): Step => ({ ...refund(id, {}, {}, { start, end: start + 10 }), attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.id": "call_0", "gen_ai.tool.call.arguments": "{}" } });
    const none: Rule = { kind: "limit", measure: "toolCalls", tool: "issue_refund", max: 0 }, two: Rule = { kind: "limit", measure: "toolCalls", min: 2, max: 2 };
    expect(grade(none, agent(), model("ask"), step("a", "lookup", 10), step("b", "issue_refund", 11)).status).toBe("fail");
    expect(grade(two, agent(), model("ask"), ...["a", "b", "c"].map((id, index) => step(id, "issue_refund", 10 + index))).status).toBe("inconclusive");
  });
  test("an order failure names two calls that were made", () => {
    const asked = model("ask", { "ai.response.toolCalls": '[{"toolCallId":"c9","toolName":"b","input":"{}"}]' }), step = (name: string, start: number): Step => ({ ...refund(name, {}, {}, { start, end: start + 5 }), attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.arguments": "{}" } });
    expect(grade({ kind: "tools", operation: "sequence", names: ["a", "b", "c"] }, agent(), asked, step("c", 10), step("a", 20))).toMatchObject({ status: "fail", reason: "c came before a.", redacted: false });
  });
});

describe("a login inside a text", () => {
  const secret = ["Tr0ub4dor", "-synthetic"].join(""), address = ["postgres:", "//bob", `:${secret}`, "@db.example/x"].join("");
  test.each([
    ["JSON written into a text", JSON.stringify({ user: "bob", password: secret })], ["a database address", `Use ${address} now`],
    ["a login after a long page", `${"word ".repeat(2500)}${address}`],
  ])("%s never reaches a judge, and the rest does", (_name, text) => {
    const rule = { kind: "rubric", provider: "openai", model: "gpt-5.4-mini", rubric: "Right", threshold: 1, requirements: [{ id: "a", text: "Right" }], evidence: { toolPath: true, toolResults: true } } as const;
    const run = snapshot({ ...agent(), attributes: { ...agent().attributes, "runphantom.output": `${REPLY} ${text.slice(-200)}` } }, model("ask", { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "fetch", arguments: { note: text.slice(-200) } }] }]) }, { start: 1, end: 2 }),
      { id: "t", start: 3, end: 4, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "fetch", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.arguments": JSON.stringify({ note: text.slice(-200) }), "gen_ai.tool.call.result": JSON.stringify([{ type: "text", text: `Page 7. ${text}` }]) } }, model("last", SAID, { start: 5, end: 9 }));
    const evidence = judgeEvidence(rule, run, INPUT);
    if (evidence.gap !== null) throw new Error(evidence.gap);
    for (const { body, system } of [requirementsRequest(rule, evidence), scoreRequest(rule, INPUT, run.output.value!, [text])]) {
      expect(JSON.stringify(body)).not.toContain(secret); expect(JSON.stringify(body)).toContain("[REDACTED]");
      if (system.includes("R1:")) { expect(system).toContain("hides a value that was really there"); expect(JSON.stringify(body)).toContain("Page 7."); }
    }
    expect(run.output.value).toContain(secret);
  });
  test.each([
    ["a sentence", "Set max_tokens=256, see http://localhost:5947/runs and a:b@c. The password was reset."],
    ["the state of a login", '{"password_reset":"sent","token_type":"bearer","next_page_token":"p2","password_changed":"yes"}'],
    ["code", 'client = OpenAI(api_key=key, password=None); label = n === 1 ? "token" : "tokens"'],
  ])("%s without a login is sent as it is", (_name, text) => {
    const { system, userData } = judgePrompt({ rubric: "x" }, text, text);
    expect(JSON.parse(userData)).toEqual({ referenceInput: text, candidateOutput: text }); expect(system).not.toContain("[REDACTED]");
  });
  test("a token that continues a sign-in is a login, unlike the token of a next page", () => {
    const { userData } = judgePrompt({ rubric: "x" }, "q", '{"continuation_token":"AQABAAEAAAD-DLA3VO7QrddgJg7Wevr","next_page_token":"p2"}');
    expect(userData).not.toContain("AQABAAEA"); expect(userData).toContain("p2");
  });
  test("a score is asked for with a note about the hidden login", () => {
    const { system, userData } = judgePrompt({ rubric: "x" }, "q", `Use ${address}`);
    expect(userData).toContain("postgres://[REDACTED]@db.example/x"); expect(system).toContain("no fault of the agent");
  });
});

describe("an experiment at its limit", () => {
  type Cases = Parameters<typeof fitSnapshotExtras>[0];
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const total = (cases: Cases) => bytes(cases.map(item => ({ case: item.case, snapshot: item.snapshot })));
  const call = (id: string, name: string, result: string, at: number, input?: string): Step => ({ id, start: at, end: at + 1, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.result": result, ...(input ? { "gen_ai.tool.call.arguments": input } : {}) } });
  const readsLookup = { kind: "value", from: { in: "toolResult", tool: "lookup", call: 1, path: "status" }, test: { is: "equals", value: "ok" } };
  /** Built as the service builds the cases of an experiment. */
  const many = (count: number, rules: unknown[], ...steps: Step[]) => {
    clearAll(); capture("run", steps);
    return Array.from({ length: count }, (_, index) => pendingCase({ id: `c${index}`, name: "C", input: null, rules } as unknown as Parameters<typeof pendingCase>[0], "run", loadSnapshot("run"))) as unknown as Cases;
  };
  const states = (cases: Cases, name: string) => cases.flatMap(item => item.snapshot.tools.filter(tool => tool.name === name).map(tool => tool.result?.status));
  const long = (words: number) => `${"word ".repeat(words)}end`, lookup = call("a", "lookup", '{"status":"ok"}', 2), text = (length: number, seed = "x") => `${seed} `.repeat(length / 2);
  /** What every run was limited to before results could be longer. */
  const before = (cases: Cases) => cases.reduce((sum, item) => sum + L.MAX_SNAPSHOT + bytes(item.case) + 40, 0);
  const said = (id: string, content: string, more: Record<string, unknown> = {}): Step => ({ id, start: 1, end: 2, attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content }] }]), ...more } });
  const talk = (length: number) => ({ "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: text(length) }] }, { role: "user", parts: [{ type: "text", content: INPUT }] }]) });

  test.each([["long pages", 4, 3000], ["many results of the old size", 15, 780]])("%s never cost another case its short result", (_name, pages, words) => {
    const cases = many(20, [readsLookup], agent(), lookup, ...Array.from({ length: pages }, (_, index) => call(`p${index}`, "page", long(words), 10 + index)));
    const limit = Math.round(total(cases) * 0.7); fitSnapshotExtras(cases, limit);
    expect(total(cases)).toBeLessThanOrEqual(limit);
    expect(states(cases, "lookup")).toEqual(Array(20).fill("available"));
    expect(states(cases, "page")).toContain("available"); expect(new Set(states(cases, "page")).size).toBeGreaterThan(1);
  });
  test("results that no check of a case reads go before those that a check reads", () => {
    const steps = [agent(), call("p", "page", long(3000), 2)], unread = many(5, [{ kind: "output", operation: "contains", value: "x" }], ...steps), read = many(5, [{ kind: "rubric", evidence: { toolResults: true } }], ...steps);
    const cases = [...read, ...unread]; fitSnapshotExtras(cases, total(cases) - 60_000);
    expect(states(read, "page")).toEqual(Array(5).fill("available")); expect(states(unread, "page")).toContain("truncated");
  });
  test("long results before them never cost a run its short results", () => {
    const steps = [agent(), ...Array.from({ length: 5 }, (_, index) => call(`p${index}`, "page", long(3000), 2 + index)), ...Array.from({ length: 40 }, (_, index) => call(`s${index}`, "lookup", JSON.stringify({ status: "ok", page: "x".repeat(376) }), 50 + index))];
    const cases = many(4, [readsLookup], ...steps);
    expect(states(cases.slice(0, 1), "lookup")).toEqual(Array(40).fill("available"));
    expect(states(cases.slice(0, 1), "page")).toEqual(["available", "available", "available", "truncated", "truncated"]);
    fitSnapshotExtras(cases, total(cases) - 170_000);
    expect(new Set(states(cases, "lookup"))).toEqual(new Set(["available"]));
  });
  const crowd = (more: Record<string, unknown>, at = (index: number) => index) => Array.from({ length: 150 }, (_, index): Step => { const step = call(`c${index}`, "write", "ok", 100 + at(index), JSON.stringify({ text: "y".repeat(60) })); return { ...step, attributes: { ...step.attributes, ...(typeof more.pair === "string" ? { "gen_ai.tool.call.id": `call_${index >> 1}` } : more) } }; });
  const heavy = agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": text(15_500), "runphantom.output": text(15_500) } });
  // Each of them once made an experiment too large that was accepted before, or cost it a result.
  test.each<[string, Step[]]>([
    ["marks of steps that recorded a problem", [heavy, lookup, ...crowd({ "error.type": "Timeout" })]],
    ["marks of calls that two libraries recorded", [heavy, lookup, ...crowd({ pair: "yes" }, index => (index >> 1) * 2)]],
    ["earlier texts of the agent", [heavy, lookup, ...[1, 2, 3, 4].map(index => said(`w${index}`, text(3800, `s${index}`))), ...crowd({})]],
    ["a long conversation", [heavy, lookup, said("m", REPLY, talk(28_000)), ...crowd({})]],
    ["very many calls with long results", [heavy, lookup, ...crowd({}), ...Array.from({ length: 4 }, (_, index) => call(`p${index}`, "page", long(3000), 400 + index))]],
  ])("%s never take more room than before in a full experiment", (_name, steps) => {
    for (const rules of [[readsLookup], [{ kind: "rubric", evidence: { toolPath: true } }]]) {
      const cases = many(6, rules, ...steps), tools = cases.map(item => item.snapshot.tools.length);
      fitSnapshotExtras(cases, before(cases));
      expect(total(cases)).toBeLessThanOrEqual(before(cases)); expect(cases.map(item => item.snapshot.tools.length)).toEqual(tools);
      if (rules[0] === readsLookup) expect(states(cases, "lookup")).toEqual(Array(6).fill("available"));
    }
  });
  test("a run whose conversation never fitted goes back to exactly one short version of itself", () => {
    // 40 results of 390 bytes fill the old 16 KB. Counted twice, they would leave no room for themselves.
    const cases = many(3, [readsLookup], heavy, said("m", REPLY, { ...talk(23_000), "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: text(30_000) }]) }), ...Array.from({ length: 40 }, (_, index) => call(`s${index}`, "lookup", JSON.stringify({ status: "ok", page: "x".repeat(370) }), 10 + index, JSON.stringify({ text: "y".repeat(20) }))), ...Array.from({ length: 4 }, (_, index) => call(`p${index}`, "page", long(3000), 100 + index)));
    expect(cases.map(item => item.snapshot.context!.messages.status)).toEqual(["shed", "shed", "shed"]);
    fitSnapshotExtras(cases, before(cases));
    expect(total(cases)).toBeLessThanOrEqual(before(cases)); expect(states(cases, "lookup")).toEqual(Array(120).fill("available"));
  });
  test("a saved experiment that is graded again loses long results before short ones", () => {
    const saved = structuredClone(many(6, [readsLookup], agent(), lookup, ...Array.from({ length: 4 }, (_, index) => call(`p${index}`, "page", long(3000), 10 + index))));
    fitSnapshotExtras(saved, total(saved) - 100_000);
    expect(states(saved, "lookup")).toEqual(Array(6).fill("available")); expect(states(saved, "page")).toContain("truncated"); expect(states(saved, "page")).toContain("available");
  });
  test.each([
    ["many results just below the old limit", [agent(), lookup, ...Array.from({ length: 15 }, (_, index) => call(`p${index}`, "page", long(780), 10 + index))]],
  ] as const)("a saved experiment that is graded again keeps what it kept before in place of %s", (_name, steps) => {
    const saved = structuredClone(many(6, [readsLookup], ...steps)); fitSnapshotExtras(saved, total(saved) - 20_000);
    expect(states(saved, "lookup")).toEqual(Array(6).fill("available"));
  });
  // Once saved, their length no longer says whether they were too long before: spaces are gone, and 1e+20 is written out.
  test.each([
    ["pages with many spaces", 5, "page", JSON.stringify({ status: "ok", rows: Array.from({ length: 90 }, (_, index) => ({ id: index, name: "a row of the page" })) }, null, 4)],
    ["numbers with exponents", 1, "lookup", `{"status":"ok","rows":[${Array.from({ length: 9 }, () => `[${Array(45).fill("1e+20").join(",")}]`).join(",")}]}`],
  ])("a saved experiment that is graded again gives up only what was too long before: %s", (_name, count, name, result) => {
    const saved = structuredClone(many(4, [readsLookup], agent(), ...Array.from({ length: count }, (_, index) => call(`r${index}`, name, result, 10 + index)), ...(name === "lookup" ? [] : [call("z", "lookup", JSON.stringify({ status: "ok", page: text(3000) }), 100)]), call("long", "page", long(3000), 200)));
    fitSnapshotExtras(saved, total(saved) - 45_000);
    expect(states(saved, "lookup")).toEqual(Array(4).fill("available")); expect(states(saved, "page")).toContain("truncated");
  });
  test("a saved run that is graded again keeps the result that a new run keeps, however many later calls have marks", () => {
    const kept: string[] = [];
    for (const [length, reply] of [[25, 12_000], [35, 10_500], [45, 9_000], [50, 12_000]]) {
      const root = agent({ attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": text(15_500), "runphantom.output": text(reply) } });
      const failing = Array.from({ length: 180 }, (_, index) => { const step = call(`w${index}`, "write", "ok", 100 + index, JSON.stringify({ text: "y".repeat(length) })); return { ...step, attributes: { ...step.attributes, "error.type": "Timeout" } }; });
      const saved = structuredClone(many(3, [readsLookup], root, call("a", "lookup", JSON.stringify({ status: "ok", page: text(1500) }), 2), ...[0, 1].map(index => call(`p${index}`, "page", long(1800), 10 + index)), ...failing));
      const fresh = withoutLongResults(loadSnapshot("run")).tools.find(tool => tool.name === "lookup")!.result?.status;
      fitSnapshotExtras(saved, total(saved) - 30_000);
      expect([length, states(saved, "lookup")[0]]).toEqual([length, fresh]); kept.push(String(fresh));
    }
    expect(kept.slice(0, 3)).toEqual(["available", "available", "available"]);
  });
  test("long results change nothing else in a run, also once it was saved, whatever else fills it", () => {
    const words = (index: number, more: Record<string, Value> = {}) => model(`says${index}`, { "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text(3700, `T${index}`) }] }]), ...more }, { start: 2 + index, end: 3 + index });
    const twin = (step: Step, id: string, more: Record<string, Value> = {}): Step => ({ ...step, id, attributes: { ...step.attributes, "gen_ai.tool.call.id": `id-${step.id}`, ...more } });
    const reports = Array.from({ length: 25 }, (_, index) => report({ name: `check${index}`, result: "pass", reason: text(200, "r") }));
    const rules = { "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: text(16_000) }]), "gen_ai.tool.definitions": JSON.stringify([{ type: "function", name: "write", description: text(600), parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }]) };
    const scenes: Array<[string, number, Event[], Record<string, Value>, (index: number) => Step[]]> = [
      ["reports", 114, reports, {}, index => [call(`w${index}`, "write", "ok", 100 + index)]],
      ["one call recorded twice", 75, [], {}, index => { const step = call(`w${index}`, "write", "ok", 100 + index); return [twin(step, step.id), twin(step, `x${index}`)]; }],
      ["both, with problems", 60, reports.slice(0, 12), {}, index => { const step = call(`w${index}`, "write", text(60), 100 + index); return index % 3 ? [step] : [twin(step, step.id, { "error.type": "Timeout" }), twin(step, `x${index}`)]; }],
      ["instructions and tool definitions", 40, [], rules, index => [call(`w${index}`, "write", "ok", 100 + index, '{"text":"y"}')]],
    ];
    const checks = [readsLookup, { kind: "toolInput" }], seen = { long: 0, cut: 0, compared: 0, lostContext: 0 };
    for (const [name, count, events, more, step] of scenes) for (let reply = 2_000; reply <= 15_800; reply += 460) {
      const root = agent({ events, attributes: { "runphantom.span.kind": "agent_root", "runphantom.input": text(15_000), "runphantom.output": `${text(reply)}${reply % 920 ? "" : "***"}` } });
      const run = (page: number) => {
        const [{ snapshot: { capturedAt: _, ...kept } }] = many(1, checks, root, words(0, more), words(1), words(2), lookup, ...[0, 1, 2].map(index => call(`p${index}`, "page", long(page), 10 + index)), ...Array.from({ length: count }, (_, index) => step(index)).flat());
        return kept as Snapshot;
      };
      // Pages of 20 KB are too long in any case.
      const never = run(4000), item = { snapshot: structuredClone(run(2400)) } as Cases[number];
      if (item.snapshot.tools.some(tool => tool.result?.long === "truncated")) seen.long++;
      expect(never.tools.some(tool => tool.result?.long === "truncated")).toBe(false);
      expect([name, reply, withoutLongResults(item.snapshot)]).toEqual([name, reply, withoutLongResults(never)]);
      if (never.earlierText!.items.length < 3) seen.cut++;
      if (never.tools.some(tool => tool.declared)) seen.compared++;
      if (never.context?.messages.status === "shed") seen.lostContext++;
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(4);
  }, 120_000);
  test("a long result goes back to the status that it replaced, and never makes a run larger than its limit", () => {
    const run = snapshot(agent(), ...Array.from({ length: 6 }, (_, index) => call(`s${index}`, "short", text(3900), 2 + index)), call("p", "page", long(3000), 20));
    const status = (value: Snapshot) => value.tools.map(tool => tool.result?.status);
    expect(run.tools.map(tool => tool.result?.long)).toEqual([undefined, undefined, undefined, undefined, "shed", "shed", "truncated"]); expect(new Set(status(run))).toEqual(new Set(["available"]));
    expect(status(withoutLongResults(run))).toEqual(["available", "available", "available", "available", "shed", "shed", "truncated"]);
    const steps: CapturedSpan[] = [{ row: { id: "p" }, complete: true, output: long(3000), outputSource: "outputPayload", attributes: {}, ancestors: [] } as unknown as CapturedSpan], clean = (value: string) => ({ value, redacted: false, truncated: false });
    for (const [filled, kept] of [[100_000, "available"], [L.MAX_SNAPSHOT_WITH_RESULTS - 10_000, "truncated"]] as const) {
      const full = { ...withoutLongResults(run), input: "x".repeat(filled), tools: withoutLongResults(run).tools.slice(-1) };
      expect([filled, addLongResults(full, steps, clean).tools[0].result?.status]).toEqual([filled, kept]);
    }
  });
  test("context that no check reads yet stays while long results can still go", () => {
    const steps = [agent(), model("ask", { "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: "Never refund twice." }]) }), lookup, ...Array.from({ length: 4 }, (_, index) => call(`p${index}`, "page", long(3000), 10 + index))];
    const cases = many(4, [readsLookup], ...steps), shedUnread = mock(() => {});
    fitSnapshotExtras(cases, total(cases) - 100_000, shedUnread); expect(shedUnread).not.toHaveBeenCalled();
    fitSnapshotExtras(cases, 100, shedUnread); expect(shedUnread).toHaveBeenCalledTimes(1);
  });
  test("a freshly loaded run is known again when its experiment saved the short version", () => {
    const definitions = { "gen_ai.tool.definitions": JSON.stringify([{ type: "function", name: "write", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }]) };
    const cases = many(1, [{ kind: "toolInput" }], agent(), model("ask", definitions), call("w", "write", "ok", 10, '{"text":"y"}'), call("p", "page", long(3000), 20));
    fitSnapshotExtras(cases, total(cases) - 1000);
    expect(states(cases, "page")).toEqual(["truncated"]); expect(snapshotTag(withoutLongResults(loadSnapshot("run")))).toBe(snapshotTag(structuredClone(cases[0].snapshot)));
  });
  test("a saved run at the old limit stays complete when it is graded again", () => {
    const steps = Array.from({ length: 180 }, (_, index) => { const step = call(`p${index}`, "write", "ok", 10 + index, JSON.stringify({ index, text: "y".repeat(110) })); return { ...step, attributes: { ...step.attributes, "error.type": "Timeout" } }; });
    const saved = structuredClone(many(4, [readsLookup], agent({ attributes: { ...agent().attributes, "runphantom.output": "word ".repeat(3000) } }), ...steps, ...Array.from({ length: 6 }, (_, index) => call(`l${index}`, "page", long(3000), 300 + index)))), before = saved.map(item => item.snapshot.output.complete);
    expect(before).toEqual(Array(4).fill(true)); fitSnapshotExtras(saved, total(saved) - 150_000);
    expect(saved.map(item => item.snapshot.output.complete)).toEqual(before);
  });
  test("what was set on a run after it was loaded stays when it goes back to its short version", () => {
    clearAll(); capture("run", [agent(), lookup, ...Array.from({ length: 4 }, (_, index) => call(`p${index}`, "page", long(3000), 10 + index))]);
    const context = { systemPrompt: { status: "available", values: ["Never refund twice."] }, messages: { status: "missing", earlier: [], later: [] } } as unknown as Snapshot["context"];
    const item = pendingCase({ id: "c", name: "C", input: null, rules: [readsLookup] } as unknown as Parameters<typeof pendingCase>[0], "run", { ...loadSnapshot("run"), input: "Another question", context });
    item.snapshot = { ...item.snapshot, complete: false, warnings: ["Steps arrived late."] };
    const cases = [item] as unknown as Cases; fitSnapshotExtras(cases, total(cases) - 1000);
    expect(states(cases, "page")).toEqual(Array(4).fill("truncated")); expect(states(cases, "lookup")).toEqual(["available"]);
    expect(item.snapshot).toMatchObject({ input: "Another question", context, complete: false, warnings: ["Steps arrived late."] });
  });
  test("a run whose conversation fits only without long results keeps the conversation", () => {
    const [item] = many(1, [readsLookup], heavy, lookup, said("m", REPLY, talk(20_000)), ...Array.from({ length: 5 }, (_, index) => call(`p${index}`, "page", long(3000), 10 + index)));
    expect(item.snapshot.context!.messages.status).toBe("available"); expect(states([item], "lookup")).toEqual(["available"]);
  });
  test("tool inputs and the other evidence of a run keep their old limit", () => {
    const run = snapshot(agent(), ...Array.from({ length: 30 }, (_, index) => call(`t${index}`, "write", "done", 2 + index, JSON.stringify({ text: "y".repeat(3500) }))));
    expect(bytes(withoutLongResults(run))).toBeLessThanOrEqual(L.MAX_SNAPSHOT); expect(run.truncated).toBe(true);
  });
});
