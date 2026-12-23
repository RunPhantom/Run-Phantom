import { describe, expect, test } from "bun:test";
import type { Rule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { parseScenario, runScenario, type Scenario } from "../src/evaluations/scenario";
import { capturedTurn } from "../src/evaluations/scenario-capture";
import { snapshotRun } from "../src/evaluations/snapshot";

const INPUT = "How much would I get back?", REPLY = "You would get $249 back.";
const span = (id: string, type: string, attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more,
});
const root = span("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: REPLY });
const reply = span("reply", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: REPLY }] }]) }, { start_time_ms: 40, end_time_ms: 50 });
const call = (name: string, more: Partial<SnapshotSpan> = {}) => span(name, "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name }, more);
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);

const tools = (operation: Extract<Rule, { kind: "tools" }>["operation"], ...names: string[]): Rule => ({ kind: "tools", operation, names });
const attempts = (max: number): Rule => ({ kind: "toolCount", name: "issue_refund", groupBy: "", max });
const budget = (max: number): Rule => ({ kind: "budget", metric: "toolCalls", max });
const argument: Rule = { kind: "toolArgument", name: "issue_refund", path: "/amount", equals: 249, match: "all" };
const needAbsence: Rule[] = [tools("forbidden", "issue_refund"), tools("required", "issue_refund"), tools("allowed", "lookup_order"), tools("exact", "issue_refund"),
  tools("unordered", "issue_refund"), tools("sequence", "issue_refund"), attempts(0), budget(0), argument];
const scenario = (...expectedTools: string[]): Scenario => ({ format: "runphantom-scenario/v1", name: "Refund", turns: [{ user: INPUT, expectedTools, expectedReply: REPLY, mock: { calls: [], reply: "" } }] });
const turn = (snapshot: Snapshot, ...expected: string[]) => runScenario(scenario(...expected), [capturedTurn(snapshot, 0, 200)]).turns[0];
const ADVICE = /No model call was recorded.*cannot tell whether (?:a|another) tool ran.*Turn on tracing/;

describe("a trace without a model call", () => {
  const traces: Record<string, SnapshotSpan[]> = {
    "only an agent root": [root],
    "unrelated internal steps": [root, span("load-history", "INTERNAL"), span("http", "INTERNAL", { "http.request.method": "GET" })],
    "only an embedding": [root, span("embed", "LLM_GENERATION", { "gen_ai.operation.name": "embeddings", "llm.request.type": "embedding" })],
    "only a rerank": [root, span("rank", "LLM_GENERATION", { "gen_ai.operation.name": "rerank", "gen_ai.prompt.0.content": "q", "gen_ai.completion.0.content": "doc" })],
    "only an embedding with an output": [root, span("embed", "LLM_GENERATION", { "gen_ai.operation.name": "embeddings" }, { output_payload: "[0.1]" })],
    "only an embedding from Logfire": [root, span("embed", "INTERNAL", { "gen_ai.request.model": "BAAI/bge-m3", "logfire.msg_template": "Embedding Creation with {gen_ai.request.model!r}",
      request_data: '{"model":"BAAI/bge-m3","input":"hello"}', response_data: '{"usage":{"total_tokens":3}}' })],
    "a model call only below a subagent": [root, span("sub", "INTERNAL", { "runphantom.agent.role": "subagent" }), { ...reply, parent_span_id: "sub" }],
    "a model call marked as a subagent": [root, { ...reply, name: "agent.subagent" }],
    "a model call only inside a tool": [root, call("search"), { ...reply, parent_span_id: "search", start_time_ms: 12, end_time_ms: 15 }],
  };
  for (const [name, spans] of Object.entries(traces)) test(`${name}: an absent tool stays unproven`, () => {
    const captured = capture(...spans);
    expect(captured).toMatchObject({ complete: true, output: { complete: true }, toolsComplete: false, modelCallMissing: true, metrics: { toolCalls: null } });
    expect(captured.warnings.join(" ")).toMatch(ADVICE);
    for (const rule of [tools("forbidden", "issue_refund"), tools("required", "issue_refund"), attempts(0), argument]) {
      expect([rule, evaluateRule(rule, captured)]).toEqual([rule, expect.objectContaining({ status: "inconclusive", score: null, reason: expect.stringMatching(ADVICE) })]);
    }
  });

  test("no rule about tools passes or fails on a root alone", () => {
    for (const rule of needAbsence) expect([rule, evaluateRule(rule, capture(root))]).toEqual([rule, expect.objectContaining({ status: "inconclusive", reason: expect.stringMatching(ADVICE) })]);
    // Checks of the reply do not depend on tools.
    expect(evaluateRule({ kind: "output", operation: "equals", value: REPLY }, capture(root)).status).toBe("pass");
  });

  test("a conversation turn neither passes without tools nor reports a missing call", () => {
    for (const expected of [[], ["issue_refund"]]) {
      const result = turn(capture(root), ...expected);
      expect(result).toMatchObject({ status: "inconclusive", actual: { calls: [], unrecorded: { tools: null, modelCallMissing: true } } });
      expect(result.reasons).toEqual([expect.stringMatching(ADVICE)]);
    }
  });

  test("a recorded call stays certain, but it does not show that nothing else ran", () => {
    const captured = capture(root, call("issue_refund"));
    expect(captured.tools.map(tool => tool.name)).toEqual(["issue_refund"]);
    const verdicts: [Rule, string][] = [
      [tools("forbidden", "issue_refund"), "fail"], [tools("allowed", "lookup_order"), "fail"], [tools("exact", "lookup_order"), "fail"], [attempts(0), "fail"], [budget(0), "fail"],
      [tools("required", "issue_refund"), "pass"], [tools("sequence", "issue_refund"), "pass"],
      [tools("forbidden", "lookup_order"), "inconclusive"], [tools("required", "lookup_order"), "inconclusive"], [tools("allowed", "issue_refund"), "inconclusive"],
      [tools("exact", "issue_refund"), "inconclusive"], [attempts(1), "inconclusive"], [budget(1), "inconclusive"],
    ];
    for (const [rule, status] of verdicts) expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, status as never]);
    expect(turn(captured).reasons).toEqual(["Unexpected call to issue_refund."]);
    expect(turn(captured).status).toBe("fail");
    expect(turn(captured, "issue_refund")).toMatchObject({ status: "inconclusive", reasons: [expect.stringMatching(ADVICE)] });
  });

  test("a damaged step that may be the model call keeps its own warning", () => {
    const captured = capture(root, span("lost", "LLM_GENERATION", {}, { attributes: "{" }));
    expect(captured.modelCallMissing).toBeUndefined();
    expect(captured.warnings.join(" ")).not.toMatch(ADVICE);
    expect(evaluateRule(tools("forbidden", "issue_refund"), captured).status).toBe("inconclusive");
  });
});

test("model calls that were understood in full still prove absence", () => {
  const captured = capture(root, reply);
  expect(captured).toMatchObject({ toolsComplete: true, metrics: { toolCalls: 0 } });
  expect(captured.modelCallMissing).toBeUndefined();
  for (const [rule, status] of [[tools("forbidden", "issue_refund"), "pass"], [tools("required", "issue_refund"), "fail"], [attempts(0), "pass"], [budget(0), "pass"]] as const) {
    expect([rule, evaluateRule(rule, captured).status]).toEqual([rule, status]);
  }
  expect(turn(captured).status).toBe("pass");
  expect(turn(captured, "issue_refund").reasons).toEqual(["Missing calls to issue_refund."]);
});

test("a model call recorded on the agent root is read like any other", () => {
  const messages = (part: object) => JSON.stringify([{ role: "assistant", parts: [part] }]);
  const on = (attributes: Record<string, unknown>) => capture({ ...root, attributes: JSON.stringify(attributes) });
  for (const captured of [on({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": messages({ type: "text", content: REPLY }) }), on({ "ai.operationId": "ai.generateText", "ai.response.text": REPLY })]) {
    expect(captured).toMatchObject({ toolsComplete: true, warnings: [] });
    expect(evaluateRule(tools("forbidden", "issue_refund"), captured).status).toBe("pass");
  }
  const asked = on({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": messages({ type: "tool_call", id: "1", name: "issue_refund", arguments: {} }) });
  expect(evaluateRule(tools("forbidden", "issue_refund"), asked).status).toBe("inconclusive");
});

test("the final output or failure of the agent does not stand in for a model response on the root", () => {
  const lookup = call("lookup_order");
  for (const attributes of [{ "gen_ai.operation.name": "chat" }, { "gen_ai.operation.name": "chat", "runphantom.output": REPLY }, { "ai.operationId": "ai.generateText" },
    { "gen_ai.operation.name": "chat.completions" }, { "gen_ai.operation.name": "chat", "langfuse.observation.output": REPLY, output: REPLY }]) {
    for (const more of [{}, { status: "ERROR", output_payload: null }]) for (const steps of [[], [lookup]]) {
      const captured = capture({ ...root, attributes: JSON.stringify(attributes), ...more }, ...steps);
      expect(captured).toMatchObject({ toolsComplete: false, responseContentMissing: true });
      for (const operation of ["forbidden", "required"] as const) {
        expect(evaluateRule(tools(operation, "issue_refund"), captured)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("Turn on content capture") });
      }
    }
  }
  // The model calls below such a root still decide.
  expect(evaluateRule(tools("forbidden", "issue_refund"), capture({ ...root, attributes: '{"gen_ai.operation.name":"chat"}' }, reply)).status).toBe("pass");
});

test("a subagent captured as its own run is the agent of that run", () => {
  for (const mark of [{ attributes: '{"runphantom.agent.role":"subagent"}' }, { attributes: '{"runphantom.agent.parent_id":"main"}' }, { name: "agent.subagent" }]) {
    expect(evaluateRule(tools("forbidden", "issue_refund"), capture({ ...root, ...mark }, reply)).status).toBe("pass");
  }
});

test("an empty trace decides nothing", () => {
  const captured = capture();
  expect(captured).toMatchObject({ complete: false, toolsComplete: false });
  for (const rule of [...needAbsence, { kind: "errors", max: 0 } as const]) expect(evaluateRule(rule, captured).status).toBe("inconclusive");
  expect(turn(captured).status).toBe("inconclusive");
});

test("a failed forbidden check names the tool that ran", () => {
  const { status, reason } = evaluateRule(tools("forbidden", "delete_order", "issue_refund"), capture(root, reply, call("issue_refund")));
  expect([status, reason]).toEqual(["fail", "issue_refund was called at step 1."]);
});

test("a failed forbidden check stays readable when many tools ran", () => {
  const names = Array.from({ length: 17 }, (_, at) => `${"long_tool_name_".repeat(3)}${at}`);
  expect(evaluateRule(tools("forbidden", ...names), capture(root, reply, ...names.map(name => call(name)))).reason).toBe(`${names.slice(0, 3).join(", ")} and 14 more were called but must not be.`);
});

test("a recorded call still breaks a tool path or a limit when no model call was recorded", () => {
  const path = (extra: "forbid" | "allow", ...names: string[]): Rule => ({ kind: "calls", order: "any", extra, calls: names.map(name => ({ name })) });
  const limit = (max: number, tool?: string): Rule => ({ kind: "limit", measure: "toolCalls", max, ...(tool ? { tool } : {}) });
  const captured = capture(root, call("issue_refund"), call("again", { start_time_ms: 30, end_time_ms: 40, attributes: '{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"issue_refund"}' }));
  for (const [rule, status, reason] of [
    [path("forbid", "lookup_order"), "fail", "issue_refund was called but is not in the expected path."], [path("forbid", "issue_refund"), "fail", "issue_refund was called 2 times. Expected 1."],
    [limit(1), "fail", "Tools were called 2 times. The maximum is 1."], [limit(0, "issue_refund"), "fail", "issue_refund was called 2 times. The maximum is 0."],
    [path("forbid", "issue_refund", "issue_refund"), "inconclusive", ADVICE], [path("allow", "lookup_order"), "inconclusive", ADVICE], [limit(2), "inconclusive", ADVICE], [limit(0, "lookup_order"), "inconclusive", ADVICE],
  ] as const) expect([rule, evaluateRule(rule, captured)]).toEqual([rule, expect.objectContaining({ status, reason: typeof reason === "string" ? reason : expect.stringMatching(reason) })]);
});

test("a limit on model calls needs a recorded model call", () => {
  const limit = (bounds: { min?: number; max?: number }): Rule => ({ kind: "limit", measure: "modelCalls", ...bounds });
  const inner = { ...reply, parent_span_id: "search", start_time_ms: 12, end_time_ms: 15 };
  for (const captured of [capture(root), capture(root, call("search"), inner)]) for (const bounds of [{ max: 3 }, { min: 2 }]) {
    expect(evaluateRule(limit(bounds), captured)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("No model call was recorded for the agent") });
  }
  // Other damage in the same trace does not hide that the calls of the agent are missing.
  const masked = call("hidden", { attributes: '{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":"****"}' });
  for (const bounds of [{ max: 3 }, { min: 2 }]) expect(evaluateRule(limit(bounds), capture(root, call("search"), inner, masked)).status).toBe("inconclusive");
  // Calls that were recorded can still break a maximum.
  expect(evaluateRule(limit({ max: 0 }), capture(root, call("search"), inner)).status).toBe("fail");
  expect(evaluateRule(limit({ max: 1 }), capture(root, reply)).status).toBe("pass");
});

test("a blank scenario name or reply gets a plain message", () => {
  const parse = (change: (value: Scenario) => void) => { const value = scenario(); change(value); return () => parseScenario(JSON.stringify(value)); };
  expect(parse(value => { value.name = " "; })).toThrow("Scenario name is empty. Fill it in.");
  expect(parse(value => { value.turns[0].expectedReply = ""; })).toThrow("Turn 1 expected reply is empty. Fill it in.");
  expect(parse(value => { value.turns[0].user = ""; })).toThrow("Turn 1 user message is empty. Fill it in.");
});
