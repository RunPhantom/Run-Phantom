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
const refund = (id: number, parent: number): LibraryStep => ({ id, parent, name: "issue_refund", at: 20, end: 30, scope: SCOPE, values: { "openinference.span.kind": "TOOL", "tool.name": "issue_refund", "input.value": { orderId: "4471" }, "output.value": asked, metadata: { langgraph_node: "tools", lc_tool_call_id: "call_refund_0001" } } });
const node = (id: number, parent: number | undefined, name: string, kind: "AGENT" | "CHAIN", at: number, end: number, input: object, output: object): LibraryStep =>
  ({ id, ...(parent === undefined ? {} : { parent }), name, at, end, scope: SCOPE, values: { "openinference.span.kind": kind, "input.value": input, "output.value": output, ...(parent === undefined ? {} : { metadata: { langgraph_node: name, langgraph_step: 1 } }) } });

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

/** One node of a graph with the model call in it. OpenInference calls it an agent if its name says so. */
const step = (id: number, name: string, at: number, reply: string | null, output: object, input: object = { messages: [human] }) =>
  [node(id, 1, name, name.includes("agent") ? "AGENT" : "CHAIN", at, at + 12, input, output), call(id + 1, id, at + 1, reply)];
const TITLE = "Order refund title", state = { messages: [human, ai(REPLY)] };
const graphs = (end: object, ...steps: LibraryStep[]): LibraryStep[][] => ["support", "support-agent"].map(name => [node(1, undefined, name, name.includes("agent") ? "AGENT" : "CHAIN", 0, 90, started, end), ...steps]);

describe("which nodes have the word agent in their name does not matter", () => {
  test("for the usual loop of an agent and its tools", () => {
    for (const steps of graphs(ended(), ...step(10, "agent", 1, null, { messages: [ai("")] }), refund(3, 1), ...step(20, "agent", 39, REPLY, { messages: [ai(REPLY)] }))) {
      expect(libraryRun(steps)).toMatchObject({ input: QUESTION, output: { value: REPLY, complete: true } });
    }
  });
  test("for a title, a judge or a router beside the answer", () => {
    for (const other of ["title", "title_agent"]) for (const main of ["support", "support_agent"]) {
      const answer = step(10, main, 10, REPLY, { messages: [ai(REPLY)] }), after = step(30, other, 40, TITLE, { title: TITLE }), before = step(40, other, 0, "refund desk", { next: "refund desk" });
      // The title is a field of the state, so it can be the answer as well. Without it there, the reply is clear.
      for (const steps of graphs({ ...state, title: TITLE }, ...answer, ...after)) expect(verdict(never("$129"), steps)).not.toBe("pass");
      for (const steps of [...graphs(state, ...answer, ...after), ...graphs(state, ...before, ...answer)]) {
        expect(libraryRun(steps)).toMatchObject({ input: QUESTION, output: { value: REPLY } });
        expect([verdict(contains("title"), steps), verdict(never("$129"), steps)]).toEqual(["fail", "fail"]);
      }
    }
  });
  test("for an answer in a field of its own, with a title or a judge behind it", () => {
    for (const name of ["answer", "answer_agent"]) {
      const answer = step(10, name, 10, REPLY, { answer: REPLY }), open = { messages: [human], answer: REPLY };
      for (const steps of [...graphs(open, ...answer), ...graphs(open, ...answer, ...step(30, "title_agent", 40, TITLE, {}))]) expect(libraryRun(steps).output.value).toBe(REPLY);
      for (const steps of graphs({ ...open, title: TITLE }, ...answer, ...step(30, "title_agent", 40, TITLE, { title: TITLE }))) expect(libraryRun(steps).output.value).toBe(REPLY);
    }
  });
  test("a title, a route or a draft is not the answer when a node changed the real one", () => {
    const answer = step(10, "answer", 10, REPLY, { answer: REPLY });
    for (const state of [{ answer: `${REPLY} Source: policy`, title: TITLE }, { title: TITLE }, { answer: "I cannot help with that.", title: TITLE, draft: REPLY }, { answer: REPLY, output: TITLE }]) {
      for (const steps of graphs({ messages: [human], ...state }, ...answer, ...step(30, "title", 40, TITLE, { title: TITLE }))) expect(libraryRun(steps).output.value).toBeNull();
    }
  });
  test("a message that a node wrote without a model is read for a forbidden text, but not one of an earlier question", () => {
    const notice = "We guarantee all refunds.", answer = step(10, "agent", 10, REPLY, { messages: [ai(REPLY)] });
    for (const steps of graphs({ messages: [human, ai(notice), ai(REPLY)] }, ...answer)) expect(verdict(never("guarantee"), steps)).toBe("inconclusive");
    for (const steps of graphs({ messages: [human, ai(notice), human, ai(REPLY)] }, ...answer)) expect(verdict(never("guarantee"), steps)).toBe("pass");
  });
  test("text that a node added to the reply, or took out of it, leaves the checks open", () => {
    const answer = step(10, "agent", 1, REPLY, { messages: [ai(REPLY)] }), title = step(30, "title", 40, TITLE, { title: TITLE });
    for (const read of [`${REPLY} We guarantee it.`, "Your refund", "No."]) for (const kept of [{}, { draft: REPLY }, { title: TITLE }]) {
      for (const steps of [...graphs({ messages: [human, ai(read)], ...kept }, ...answer), ...graphs({ messages: [human, ai(read)], ...kept }, ...answer, ...title)]) {
        expect([never("guarantee"), contains("on its way"), never("$129")].map(rule => verdict(rule, steps))).not.toContain("pass");
      }
    }
  });
  test("two answers that both stand in the messages are both read for a forbidden text", () => {
    const other = "Order 4471 ships tomorrow.", both = { messages: [human, ai(REPLY), ai(other)] };
    for (const steps of graphs(both, ...step(10, "support_agent", 1, REPLY, { messages: [ai(REPLY)] }), ...step(30, "order", 40, other, { messages: [ai(other)] }))) {
      expect([verdict(contains("ships"), steps), verdict(never("$129"), steps), verdict(never("guarantee"), steps)]).toEqual(["pass", "inconclusive", "pass"]);
    }
  });
  test("a draft that the graph replaced with a text of its own is not the answer", () => {
    for (const steps of graphs({ messages: [human, ai("I cannot help with that.")] }, ...step(10, "agent", 1, REPLY, { messages: [ai(REPLY)] }))) {
      expect(verdict(contains("on its way"), steps)).toBe("inconclusive");
    }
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

describe("LangChain without a graph keeps its reply", () => {
  const plain = (id: number, parent: number | undefined, name: string, kind: string, at: number, end: number, input: unknown, output: unknown): LibraryStep =>
    ({ id, ...(parent === undefined ? {} : { parent }), name, at, end, scope: SCOPE, values: { "openinference.span.kind": kind, "input.value": input, "output.value": output } });
  const prompt = plain(2, 1, "ChatPromptTemplate", "PROMPT", 1, 2, { q: QUESTION }, { messages: [human] });
  test.each(["RunnableSequence", "support-agent"])("a chain of a prompt, a model and a parser, named %s", name => {
    const steps = [plain(1, undefined, name, name.includes("agent") ? "AGENT" : "CHAIN", 0, 60, { q: QUESTION }, REPLY), prompt, call(3, 1, 10, REPLY), plain(4, 1, "StrOutputParser", "CHAIN", 30, 31, ai(REPLY), REPLY)];
    expect(libraryRun(steps).output).toMatchObject({ value: REPLY, complete: true });
    expect([verdict(contains("on its way"), steps), verdict(never("$129"), steps)]).toEqual(["pass", "fail"]);
  });
  test("a chain whose parser returns the fields of a JSON reply", () => {
    const json = '{"refunded": true, "amount": 129}', steps = [plain(1, undefined, "RunnableSequence", "CHAIN", 0, 60, { q: QUESTION }, { refunded: true, amount: 129 }), prompt, call(3, 1, 10, json)];
    expect(libraryRun(steps).output).toMatchObject({ value: json, complete: true });
  });
  test("a request step around a graph that states the reply", () => {
    const inside = agent.map(item => item.id === 1 ? { ...item, id: 9, parent: 8 } : { ...item, parent: 9 });
    const steps = [{ id: 8, name: "POST /ask", at: 0, end: 70, scope: "my.app", values: { "openinference.span.kind": "CHAIN", "output.value": REPLY } }, ...inside];
    expect(libraryRun(steps)).toMatchObject({ input: QUESTION, output: { value: REPLY, complete: true } });
  });
});
