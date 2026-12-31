import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { loadSnapshot } from "../src/evaluations/loader";
import { EVALUATION_LIMITS as L, type Rule, type Snapshot } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { parseOtlpRequest } from "../src/parse";

let directory: string, previous: string | undefined;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-long-steps-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evaluations.db");
});
beforeEach(() => clearAll());
afterAll(() => {
  closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
  rmSync(directory, { recursive: true, force: true });
});

type Value = string | number | boolean | string[];
interface Step { id: string; parent?: string; at: [number, number]; attributes: Record<string, Value>; library?: string; failed?: true }
const wire = (value: Value): object => Array.isArray(value) ? { arrayValue: { values: value.map(wire) } } : typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : { intValue: String(value) };
/** Through the parser, the database and the loader, because the limits stand there. */
function snapshot(...steps: Step[]): Snapshot {
  clearAll();
  const parsed = parseOtlpRequest({ resourceSpans: [{ scopeSpans: steps.map(({ id, parent, at, attributes, library = "agent", failed }) => ({ scope: { name: library }, spans: [{ traceId: "run", spanId: id, parentSpanId: parent, name: id,
    status: { code: failed ? 2 : 1 }, startTimeUnixNano: String(at[0] * 1_000_000), endTimeUnixNano: String(at[1] * 1_000_000), attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: wire(value) })) }] })) }] });
  const sql = getDrizzleDb().$client;
  sql.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('run','run',1,10)").run();
  for (const span of parsed) sql.query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,input_tokens,output_tokens,model,provider,attributes,otlp_evidence) VALUES('run',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(span.spanId, span.parentSpanId ?? null, span.name, span.spanType, span.status ?? null, span.inputPayload ?? null, span.outputPayload ?? null, span.startTimeMs, span.endTimeMs, span.inputTokens ?? null, span.outputTokens ?? null, span.model ?? null, span.provider ?? null, JSON.stringify(span.attributes), JSON.stringify(span.otlpEvidence));
  return loadSnapshot("run");
}
const J = JSON.stringify, KB = 1024, QUESTION = "Refund order 4471", REPLY = "Order 4471 was refunded.";
const budget = (metric: "inputTokens" | "outputTokens" | "totalTokens", max: number): Rule => ({ kind: "budget", metric, max });
const says = (operation: "contains" | "notContains", value: string): Rule => ({ kind: "output", operation, value });
const TOKENS = [budget("inputTokens", 200), budget("outputTokens", 40), budget("totalTokens", 240), budget("totalTokens", 239)], NO_ERROR: Rule = { kind: "errors", max: 0 };
const RULES: Rule[] = [...TOKENS, NO_ERROR, says("contains", "refunded"), says("contains", "declined"), says("notContains", "refunded")];
const statuses = (run: Snapshot, rules = RULES) => rules.map(rule => evaluateRule(rule, run).status);
const DECIDED = ["pass", "pass", "pass", "fail", "pass", "pass", "fail", "fail"];

const message = (role: string, content: string, finish?: string) => ({ role, parts: [{ type: "text", content }], ...(finish ? { finish_reason: finish } : {}) });
const wants = { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "issue_refund", arguments: { orderId: "4471" } }], finish_reason: "tool_calls" };
const refund = (more: Partial<Step> = {}): Step => ({ id: "refund", parent: "root", at: [20, 30], ...more, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.arguments": '{"orderId":"4471"}', "gen_ai.tool.call.result": '{"ok":true}' } });
const context = (size: number) => "p".repeat(size);
/** The GenAI convention, where the agent and each model call repeat all messages. */
function genAi(size: number, more: { reply?: string; last?: Record<string, Value>; tool?: Partial<Step>; extra?: Step[] } = {}): Step[] {
  const { reply = REPLY, last = {}, tool, extra = [] } = more, asked = [message("user", context(size)), message("assistant", "Noted."), message("user", QUESTION)];
  const chat = (id: string, at: [number, number], messages: unknown[], output: unknown, finish: string): Step => ({ id, parent: "root", at, attributes: { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-4.1", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 20,
    "gen_ai.input.messages": J(messages), "gen_ai.output.messages": J([output]), "gen_ai.response.finish_reasons": [finish] } });
  const answer = chat("answer", [40, 50], [...asked, wants, message("tool", "ok")], message("assistant", reply, "stop"), "stop");
  return [{ id: "root", at: [1, 60], attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "refunds", "gen_ai.input.messages": J(asked), "gen_ai.output.messages": J([message("assistant", reply, "stop")]) } },
    chat("ask", [10, 19], asked, wants, "tool_calls"), refund(tool), { ...answer, attributes: { ...answer.attributes, ...last } }, ...extra];
}
function openInference(size: number): Step[] {
  const call = (id: string, at: [number, number], output: string): Step => ({ id, parent: "root", at, attributes: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4.1", "llm.token_count.prompt": 100, "llm.token_count.completion": 20, "input.value": context(size),
    "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": context(size), "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": output, "output.value": output } });
  return [{ id: "root", at: [1, 60], attributes: { "openinference.span.kind": "AGENT", "input.value": QUESTION, "output.value": REPLY, "agent.state": context(size) } }, call("ask", [10, 19], "Let me look."), call("answer", [40, 50], REPLY)];
}
/** The AI SDK without an agent step. It adds the tokens of its requests up on a step around them. */
function aiSdk(size: number): Step[] {
  const prompt = J([{ role: "system", content: context(size) }, { role: "user", content: QUESTION }]), usage = (input: number, output: number) => ({ "ai.usage.inputTokens": input, "ai.usage.outputTokens": output });
  const request = (id: string, at: [number, number], text: string): Step => ({ id, parent: "outer", at, library: "ai", attributes: { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "gpt-4.1", "ai.prompt.messages": prompt, "ai.response.text": text, "ai.response.finishReason": "stop", ...usage(100, 20) } });
  return [{ id: "outer", at: [1, 60], library: "ai", attributes: { "ai.operationId": "ai.generateText", "ai.model.id": "gpt-4.1", "ai.prompt": J({ system: context(size), prompt: QUESTION }), "ai.response.text": REPLY, "ai.response.finishReason": "stop", ...usage(200, 40) } },
    request("first", [10, 19], "Let me look."), request("second", [40, 50], REPLY)];
}

describe("a long prompt does not change what can be checked", () => {
  for (const [name, steps] of [["GenAI messages", genAi], ["OpenInference", openInference], ["the AI SDK", aiSdk]] as const) test.each([10, 70, 200])(`${name}, %d KB`, size => {
    const run = snapshot(...steps(size * KB));
    expect(statuses(run)).toEqual(DECIDED);
    expect(run.metrics).toMatchObject({ inputTokens: 200, outputTokens: 40, totalTokens: 240, errorSpans: 0 });
    expect(run.truncated).toBe(false);
  });
  test("a failed tool and a limit that was passed are named as failed", () => {
    const run = snapshot(...genAi(70 * KB, { tool: { failed: true } }));
    expect(statuses(run, [NO_ERROR, budget("totalTokens", 100)])).toEqual(["fail", "fail"]);
  });
});
test("a long call that two libraries recorded counts once", () => {
  const id = { "gen_ai.response.id": "chatcmpl-Abcdefgh12345678" };
  for (const size of [10, 70]) for (const parent of ["root", "answer"]) {
    const [, , , answer] = genAi(size * KB), copy: Step = { ...answer, id: "copy", parent, at: [41, 49], library: "other", attributes: { ...answer.attributes, ...id } };
    const run = snapshot(...genAi(size * KB, { last: id, extra: [copy] }));
    expect([size, parent, statuses(run, TOKENS)]).toEqual([size, parent, ["pass", "pass", "pass", "fail"]]);
  }
});
describe("a reply that is not kept says why", () => {
  const LONG = "The response is longer than 16 KB, which is the most that Run Phantom keeps of it, so it cannot be checked.", HIDDEN = "A part of the response is hidden as [REDACTED], so it cannot be checked.";
  const inJson: Rule = { kind: "value", from: { in: "response" }, test: { is: "exists" } };
  const checks = [says("contains", "refunded"), says("notContains", "declined"), inJson], reasons = (run: Snapshot) => checks.map(rule => evaluateRule(rule, run)).map(({ status, reason }) => [status, reason]);
  /** On the agent as text, on the agent as a message, and on a model call without an agent. */
  const places = (reply: string): Step[][] => [[{ id: "root", at: [1, 60], attributes: { "openinference.span.kind": "AGENT", "input.value": QUESTION, "output.value": reply } }], genAi(KB, { reply }), openInference(KB).slice(2).map(({ parent: _parent, ...step }) => ({ ...step, attributes: { ...step.attributes, "output.value": reply, "llm.output_messages.0.message.content": reply } }))];
  test.each([17, 60, 70, 200])("a reply of %d KB", size => {
    for (const steps of places(`${REPLY} ${"x".repeat(size * KB)}`)) {
      const run = snapshot(...steps);
      expect(reasons(run)).toEqual(checks.map(() => ["inconclusive", LONG]));
      expect(run.warnings).toContain(LONG); expect(run.warnings.join()).not.toContain("not recorded");
    }
  });
  test("a reply of 70 KB that only the last model call states, below one agent or several", () => {
    const long = `${REPLY} ${"x".repeat(70 * KB)}`, silent = (id: string, parent?: string): Step => ({ id, parent, at: [1, 60], attributes: { "openinference.span.kind": "AGENT" } }), [, ask, answer] = openInference(KB);
    const said = { ...answer, attributes: { ...answer.attributes, "output.value": long, "llm.output_messages.0.message.content": long } };
    for (const steps of [[silent("root"), ask, said], [silent("root"), silent("second"), ask, { ...said, parent: "second" }]]) expect(reasons(snapshot(...steps))).toEqual(checks.map(() => ["inconclusive", LONG]));
    // A picture is no reply, whatever its size.
    const picture = snapshot(silent("root"), ask, { ...said, attributes: { ...said.attributes, "llm.model_name": "gpt-image-1" } });
    expect(evaluateRule(checks[0], picture).reason).not.toBe(LONG);
  });
  test("a graph or an agent that repeats a long conversation around a short reply", () => {
    const state = J({ messages: [{ type: "human", content: context(70 * KB) }, { type: "ai", content: REPLY }] }), [, ask, answer] = openInference(KB);
    for (const kind of ["CHAIN", "AGENT"]) {
      const run = snapshot({ id: "root", at: [1, 60], attributes: { "openinference.span.kind": kind, "output.value": state } }, ask, answer);
      expect(reasons(run)).toEqual(checks.map(() => ["inconclusive", "A step around the model calls is longer than 64 KB, so it is not certain what the response is. Record the reply on one step around your agent."]));
      expect(statuses(run, [...TOKENS, NO_ERROR])).toEqual(["pass", "pass", "pass", "fail", "pass"]);
    }
  });
  test("a reply of 16 KB is checked, and a forbidden text in the part that is kept still fails", () => {
    for (const steps of places(REPLY.padEnd(L.MAX_TEXT_BYTES, "x"))) expect(reasons(snapshot(...steps)).map(([status]) => status)).toEqual(["pass", "pass", "pass"]);
    expect(evaluateRule(says("notContains", "refunded"), snapshot(...genAi(KB, { reply: `${REPLY} ${"x".repeat(17 * KB)}` }))).status).toBe("fail");
  });
  test("a reply with a part that was hidden", () => {
    for (const steps of places("Mail [REDACTED] refunded")) expect(reasons(snapshot(...steps))).toEqual(checks.map(() => ["inconclusive", HIDDEN]));
    // An exporter that cut the text is another reason than a hidden value.
    for (const steps of places("Refunded [TRUNCATED]")) expect(reasons(snapshot(...steps))[0]).toEqual(["inconclusive", "No complete response was captured."]);
  });
});
describe("what a long step leaves open stays open", () => {
  test.each([10, 70])("a reply that streamed without a sign of its end, or that an exporter cut, %d KB", size => {
    const { "gen_ai.output.messages": _said, ...silent } = genAi(size * KB)[0].attributes;
    const reply = (last: Record<string, Value>) => { const [root, ...rest] = genAi(size * KB, { last }); return statuses(snapshot({ ...root, attributes: silent }, ...rest), [says("contains", "refunded")]); };
    expect(reply({})).toEqual(["pass"]);
    expect(reply({ "gen_ai.is_streaming": true, "gen_ai.output.messages": J([message("assistant", REPLY)]), "gen_ai.response.finish_reasons": [] })).toEqual(["inconclusive"]);
    expect(reply({ "gen_ai.output.messages": J([message("assistant", REPLY)]).slice(0, -20) })).toEqual(["inconclusive"]);
  });
  test("the reply of a step around the model call that is too long to read", () => {
    const [, ask, tool, answer] = genAi(KB), run = snapshot({ id: "root", at: [1, 60], attributes: { "openinference.span.kind": "CHAIN", "output.value": "x".repeat(L.MAX_PAYLOAD_BYTES + 1) } }, ask, tool, answer);
    expect(statuses(run, [says("contains", "refunded"), says("contains", "declined")])).toEqual(["inconclusive", "inconclusive"]);
  });
  test("attributes that name a field twice", () => {
    snapshot(...genAi(70 * KB));
    getDrizzleDb().$client.query(`UPDATE spans SET attributes='{"gen_ai.usage.input_tokens":1,' || substr(attributes, 2) WHERE id='answer'`).run();
    expect(statuses(loadSnapshot("run"), [budget("totalTokens", 1000), NO_ERROR])).toEqual(["inconclusive", "inconclusive"]);
  });
});
