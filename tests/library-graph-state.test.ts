import { describe, expect, test } from "bun:test";
import type { Rule } from "../src/evaluations/protocol";
import { libraryRun, verdict, type LibraryStep } from "./fixtures/library-trace";

const SCOPE = "openinference.instrumentation.langchain", QUESTION = "Please refund order 4471.", REPLY = "Your refund of $129.00 is on its way.";
const usage = { token_usage: { completion_tokens: 20, prompt_tokens: 120, total_tokens: 140 }, finish_reason: "stop" };
const human = { type: "human", data: { content: QUESTION, type: "human" } }, ai = (content: string) => ({ type: "ai", data: { content, response_metadata: usage, type: "ai" } });
const asked = { type: "tool", data: { content: "refunded", type: "tool", status: "success", tool_call_id: "call_refund_0001" } };
const constructed = (name: string, kwargs: object) => ({ lc: 1, type: "constructor", id: ["langchain", "schema", "messages", name], kwargs });
const started = { messages: [{ role: "user", content: QUESTION }] }, ended = (reply = REPLY) => ({ messages: [human, ai(""), asked, ai(reply)] });

function call(id: number, parent: number, at: number, reply: string | null): LibraryStep {
  const request = { "llm.output_messages.0.message.tool_calls.0.tool_call.id": "call_refund_0001", "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "issue_refund", "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": '{"orderId":"4471"}' };
  return { id, parent, name: "ChatOpenAI", at, end: at + 10, scope: SCOPE, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini",
    "input.value": { messages: [[constructed("SystemMessage", { content: "You are a support agent.", type: "system" }), constructed("HumanMessage", { content: QUESTION, type: "human" })]] },
    "llm.input_messages.0.message.role": "system", "llm.input_messages.0.message.content": "You are a support agent.", "llm.input_messages.1.message.role": "user", "llm.input_messages.1.message.content": QUESTION,
    "output.value": { generations: [[{ text: reply ?? "", generation_info: { finish_reason: reply === null ? "tool_calls" : "stop" }, message: constructed("AIMessage", { content: reply ?? "", type: "ai", tool_calls: reply === null ? [{ name: "issue_refund", args: { orderId: "4471" }, id: "call_refund_0001" }] : [] }) }]] },
    "llm.output_messages.0.message.role": "assistant", ...(reply === null ? request : { "llm.output_messages.0.message.content": reply }) } };
}
const refund = (id: number, parent: number): LibraryStep => ({ id, parent, name: "issue_refund", at: 20, end: 30, scope: SCOPE, values: { "openinference.span.kind": "TOOL", "tool.name": "issue_refund", "input.value": { orderId: "4471" }, "output.value": asked, metadata: { lc_tool_call_id: "call_refund_0001" } } });
const node = (id: number, parent: number | undefined, name: string, kind: "AGENT" | "CHAIN", at: number, end: number, input: object, output: object): LibraryStep =>
  ({ id, ...(parent === undefined ? {} : { parent }), name, at, end, scope: SCOPE, values: { "openinference.span.kind": kind, "input.value": input, "output.value": output } });

/** `create_agent` of LangChain: the graph itself is the agent. */
const agent = [node(1, undefined, "support-agent", "AGENT", 0, 60, started, ended()), call(2, 1, 1, null), refund(3, 1), call(4, 1, 40, REPLY)];
/** `create_react_agent` of LangGraph: each turn of the node that calls the model looks like an agent of its own. */
const react = [node(1, undefined, "support", "CHAIN", 0, 60, started, ended()), node(5, 1, "agent", "AGENT", 1, 12, { messages: [human] }, { messages: [ai("")] }), call(2, 5, 1, null), refund(3, 1),
  node(6, 1, "agent", "AGENT", 39, 55, { messages: [human, ai(""), asked] }, { messages: [ai(REPLY)] }), call(4, 6, 40, REPLY)];
const contains = (value: string): Rule => ({ kind: "output", operation: "contains", value }), never = (value: string): Rule => ({ kind: "output", operation: "notContains", value });

describe.each([["create_agent", agent], ["create_react_agent", react]])("a graph of LangChain, %s", (_, steps) => {
  test("has the question and the reply of its model calls, not its whole state", () => {
    const snapshot = libraryRun(steps);
    expect(snapshot).toMatchObject({ input: QUESTION, redacted: false, warnings: [], output: { value: REPLY, complete: true } });
    expect([contains("on its way"), never("guarantee"), { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 } as Rule].map(rule => verdict(rule, steps))).toEqual(["pass", "pass", "pass"]);
    expect([contains("guarantee"), never("on its way")].map(rule => verdict(rule, steps))).toEqual(["fail", "fail"]);
  });
  test("leaves it open when the graph ends without a reply", () => {
    expect(verdict(contains("on its way"), steps.filter(step => step.id !== 4))).not.toBe("pass");
  });
});

test("a title that is written after the reply is not taken for it", () => {
  const titled = [...agent.slice(0, -1), call(4, 1, 30, REPLY), call(7, 1, 45, "Refund for an order")];
  expect(libraryRun(titled).output.value).toBe(REPLY);
});
test("the JSON that an agent of another library got stays its question", () => {
  const own = JSON.stringify(started), steps: LibraryStep[] = [{ id: 1, name: "shop", at: 0, end: 60, scope: "my.agent", values: { "openinference.span.kind": "AGENT", "input.value": own, "output.value": REPLY } }, { ...call(4, 1, 40, REPLY), scope: "my.agent" }];
  expect(libraryRun(steps).input).toBe(own);
});
