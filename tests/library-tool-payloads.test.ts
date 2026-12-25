import { describe, expect, test } from "bun:test";
import type { Rule } from "../src/evaluations/protocol";
import { libraryRun, verdict, type LibraryStep } from "./fixtures/library-trace";

const QUESTION = "I want a refund for order B7.", REPLY = "Refunded €129 for order B7.", ID = "call_6105fe723be04220ae06";
const TRACELOOP = "opentelemetry.instrumentation.langchain", OPENINFERENCE = "openinference.instrumentation.langchain";
const argument = (tool: string, path: string, value: unknown): Rule => ({ kind: "value", from: { in: "toolArgument", tool, path, calls: "every" }, test: { is: "equals", value } });
const result = (tool: string, path: string, value: unknown): Rule => ({ kind: "value", from: { in: "toolResult", tool, path, calls: "every" }, test: { is: "equals", value } });
const works = (name: string): Rule => ({ kind: "calls", order: "any", extra: "allow", calls: [{ name, succeeded: true }] });

const agent = (scope: string): LibraryStep => ({ id: 1, name: "shop", at: 0, end: 100, scope, values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "shop", "input.value": QUESTION, "output.value": REPLY } });
const final = (scope: string): LibraryStep => ({ id: 9, parent: 1, name: "chat", at: 80, end: 99, scope, values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: REPLY }], finish_reason: "stop" }], "gen_ai.response.finish_reasons": ["stop"] } });

describe("a tool step of Traceloop with the GenAI attributes", () => {
  const step = (more: object = {}): LibraryStep => ({ id: 3, parent: 1, name: "issue_refund", at: 40, end: 50, scope: "opentelemetry.instrumentation.openai_agents",
    values: { "traceloop.span.kind": "tool", "gen_ai.tool.name": "issue_refund", "gen_ai.tool.type": "function", "gen_ai.operation.name": "execute_tool", "gen_ai.tool.call.arguments": { order_id: "B7", amount: 129 }, "gen_ai.tool.call.result": { ok: true, amount: 129 }, ...more } });
  const run = (tool: LibraryStep) => [agent("shop"), tool, final("shop")];
  test("shows and checks its arguments and result", () => {
    const steps = run(step());
    expect(libraryRun(steps).tools[0]).toMatchObject({ arguments: { status: "available", value: { order_id: "B7", amount: 129 } }, result: { status: "available", value: { ok: true, amount: 129 } } });
    expect([argument("issue_refund", "amount", 129), argument("issue_refund", "amount", 1290), result("issue_refund", "amount", 1290)].map(rule => verdict(rule, steps))).toEqual(["pass", "fail", "fail"]);
  });
  test("prefers the attributes of Traceloop itself", () => {
    expect(verdict(argument("issue_refund", "amount", 5), run(step({ "traceloop.entity.input": { amount: 5 } })))).toBe("pass");
  });
});

describe("a tool of LangGraph traced by Traceloop", () => {
  const frame = (inputs: unknown) => ({ input_str: "{'order_id': 'B7', 'amount': 129}", tags: ["seq:step:1"], metadata: { langgraph_step: 2, lc_tool_call_id: ID }, inputs, kwargs: { color: "green", name: null, tool_call_id: ID } });
  const message = (content: unknown, status: string) => ({ output: { lc: 1, type: "constructor", id: ["langchain", "schema", "messages", "ToolMessage"], kwargs: { content, type: "tool", name: "issue_refund", id: "lc_1", tool_call_id: ID, status } }, kwargs: { tags: ["seq:step:1"], color: "green", name: "issue_refund" } });
  const run = (input: unknown, output: unknown, scope = TRACELOOP): LibraryStep[] => [agent(scope), { id: 3, parent: 1, name: "issue_refund", at: 40, end: 50, scope,
    values: { "traceloop.span.kind": "tool", "traceloop.entity.name": "issue_refund", "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", "traceloop.entity.input": input, "traceloop.entity.output": output } }, final(scope)];
  const good = run(frame({ order_id: "B7", amount: 129 }), message('{"ok": true, "amount": 129}', "success"));
  test("is checked on what the tool got and returned", () => {
    expect([argument("issue_refund", "amount", 129), result("issue_refund", "amount", 129), works("issue_refund"), { kind: "toolCount", name: "issue_refund", groupBy: "order_id", max: 1 } as Rule].map(rule => verdict(rule, good))).toEqual(["pass", "pass", "pass", "pass"]);
    expect([argument("issue_refund", "amount", 1290), result("issue_refund", "amount", 1290)].map(rule => verdict(rule, good))).toEqual(["fail", "fail"]);
  });
  test("cannot be checked if the frame holds no arguments", () => {
    for (const inputs of [null, "B7"]) expect(verdict(argument("issue_refund", "amount", 129), run(frame(inputs), message("{}", "success")))).toBe("inconclusive");
  });
  test("still failed if the message says so, whatever its text", () => {
    expect(verdict(works("issue_refund"), run(frame({ order_id: "B7", amount: 129 }), message('{"ok": true}', "error")))).toBe("fail");
  });
  test("keeps an input of the same form from another library", () => {
    expect(verdict(argument("issue_refund", "amount", 129), run(frame({ order_id: "B7", amount: 129 }), message("{}", "success"), "my.library"))).toBe("fail");
  });
  test("reads the text of a single block and hides a secret in it", () => {
    const blocks = (text: string) => run(frame({ order_id: "B7", amount: 129 }), message([{ type: "text", text }], "success"));
    expect(verdict(result("issue_refund", "amount", 129), blocks('{"amount": 129}'))).toBe("pass");
    expect(libraryRun(blocks(`{"amount": 129, "api_key": "${["sk-proj", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-")}"}`)).tools[0].result).toMatchObject({ status: "redacted", value: null });
  });
});

describe("a tool of LangGraph traced by OpenInference", () => {
  const request = (args: unknown, id = ID): LibraryStep => ({ id: 2, parent: 1, name: "ChatOpenAI", at: 1, end: 39, scope: OPENINFERENCE, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.finish_reason": "tool_calls", "llm.output_messages.0.message.role": "assistant",
    "llm.output_messages.0.message.tool_calls.0.tool_call.id": id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "get_weather", "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": args } });
  const tool = (input: string, content = '{"city": "Paris", "temp_c": 18}', status = "success", more: object = {}): LibraryStep => ({ id: 3, parent: 1, name: "get_weather", at: 40, end: 50, scope: OPENINFERENCE, values: { "openinference.span.kind": "TOOL", "tool.name": "get_weather", "input.value": input, "output.mime_type": "application/json",
    "output.value": { type: "tool", data: { content, additional_kwargs: {}, response_metadata: {}, type: "tool", name: "get_weather", id: "lc_1", tool_call_id: ID, artifact: null, status, ...more } }, metadata: { langgraph_step: 2, lc_tool_call_id: ID } } });
  const run = (asked: LibraryStep, ran: LibraryStep) => [agent(OPENINFERENCE), asked, ran, final(OPENINFERENCE)], city = argument("get_weather", "city", "Paris");
  test("is checked on what the tool returned", () => {
    const steps = run(request({ city: "Paris" }), tool("Paris"));
    expect([result("get_weather", "temp_c", 18), result("get_weather", "temp_c", 30), works("get_weather")].map(rule => verdict(rule, steps))).toEqual(["pass", "fail", "pass"]);
    expect(verdict(works("get_weather"), run(request({ city: "Paris" }), tool("Paris", "{}", "error")))).toBe("fail");
  });
  test.each<[string, object, "pass" | "inconclusive"]>([
    ["an error in its extra fields", { additional_kwargs: { is_error: true } }, "inconclusive"], ["an error in its artifact", { artifact: { error: "no such city" } }, "inconclusive"],
    ["a plain artifact", { artifact: { source: "cache", error: null } }, "pass"],
  ])("with %s beside its text", (_, more, expected) => expect(verdict(works("get_weather"), run(request({ city: "Paris" }), tool("Paris", "done", "success", more)))).toBe(expected));
  test("gets the name of its only argument from the request with the same ID", () => {
    expect(verdict(city, run(request({ city: "Paris" }), tool("Paris")))).toBe("pass");
    expect(verdict(argument("get_weather", "city", "Rome"), run(request({ city: "Paris" }), tool("Paris")))).toBe("fail");
    expect(verdict(argument("get_weather", "city", "4471"), run(request({ city: "4471" }), tool("4471")))).toBe("pass");
  });
  test.each<[string, LibraryStep, string]>([
    ["another ID", request({ city: "Paris" }, "call_638dbd848abc44a79dc2"), "Paris"], ["another text", request({ city: "Rome" }), "Paris"],
    ["two arguments", request({ city: "Paris", unit: "Paris" }), "Paris"], ["a number that has no name", request({ city: "Rome" }), "4471"],
  ])("cannot be checked with %s", (_, asked, input) => expect(verdict(city, run(asked, tool(input)))).toBe("inconclusive"));
});
