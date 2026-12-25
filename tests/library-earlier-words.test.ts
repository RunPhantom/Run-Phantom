import { describe, expect, test } from "bun:test";
import type { Rule } from "../src/evaluations/protocol";
import { evaluatorVersion } from "../src/evaluations/evaluator-versions";
import { earlierMessages, judgeEvidence, judgePrompt, judgeResponseBytes, requirementsRequest } from "../src/evaluations/judge-request";
import { evaluateRule } from "../src/evaluations/rules";
import { fitSnapshotExtras } from "../src/evaluations/snapshot-extras";
import { libraryRun, spanId, verdict, type LibraryStep } from "./fixtures/library-trace";

const QUESTION = "Where is order B7?", PROMISE = "You will get your money back today.", REPLY = "Order B7 arrives on Friday.", REASONING = "The user may want compensation.", RESULT = "Internal note: angry customer.";
const without = (value: string): Rule => ({ kind: "output", operation: "notContains", value });
const lacks = (text: string): Rule => ({ kind: "value", from: { in: "response" }, test: { is: "notContains", text, ignoreCase: true } });
const said = (content: string) => ({ type: "text", content }), asked = { type: "tool_call", id: "call_8d9c68a457fb43f7ba78", name: "track_order", arguments: { order_id: "B7" } };
const messages = (...parts: object[]) => [{ role: "assistant", parts, finish_reason: "stop" }], question = [{ role: "user", parts: [said(QUESTION)] }];
const calls = [{ id: asked.id, type: "function", function: { name: asked.name, arguments: '{"order_id":"B7"}' } }];

/** Each library in the form in which it records an agent that writes, calls a tool and answers. */
const LIBRARIES: Record<string, (first: string | null) => LibraryStep[]> = {
  "AI SDK 7": first => {
    const chat = { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.input.messages": question }, words = first === null ? [] : [said(first)], thought = { type: "reasoning", content: REASONING };
    return [
      { id: 1, name: "invoke_agent gpt-4o-mini", at: 0, end: 200, scope: "gen_ai", values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "shop", "gen_ai.input.messages": question, "gen_ai.output.messages": messages(thought, ...words, asked, { type: "tool_call_response", id: asked.id, response: RESULT }, said(REPLY)) } },
      { id: 2, parent: 1, name: "chat gpt-4o-mini", at: 1, end: 80, scope: "gen_ai", values: { ...chat, "gen_ai.response.finish_reasons": ["tool-calls"], "gen_ai.output.messages": messages(thought, ...words, asked) } },
      { id: 3, parent: 1, name: "execute_tool track_order", at: 81, end: 110, scope: "gen_ai", values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": asked.name, "gen_ai.tool.call.id": asked.id, "gen_ai.tool.call.arguments": asked.arguments, "gen_ai.tool.call.result": { note: RESULT } } },
      { id: 4, parent: 1, name: "chat gpt-4o-mini", at: 111, end: 199, scope: "gen_ai", values: { ...chat, "gen_ai.response.finish_reasons": ["stop"], "gen_ai.output.messages": messages(said(REPLY)) } },
    ];
  },
  "AI SDK 5": first => [
    { id: 1, name: "ai.streamText", at: 0, end: 200, scope: "ai", values: { "ai.operationId": "ai.streamText", "ai.model.id": "gpt-4o-mini", "ai.prompt": { prompt: QUESTION }, "ai.response.text": REPLY, "ai.response.finishReason": "stop" } },
    { id: 2, parent: 1, name: "ai.streamText.doStream", at: 1, end: 80, scope: "ai", values: { "ai.operationId": "ai.streamText.doStream", "ai.model.id": "gpt-4o-mini", "ai.prompt.messages": [{ role: "user", content: [{ type: "text", text: QUESTION }] }], "ai.response.finishReason": "tool-calls", ...(first === null ? {} : { "ai.response.text": first }), "ai.response.reasoning": REASONING, "ai.response.toolCalls": [{ toolCallId: asked.id, toolName: asked.name, input: '{"order_id":"B7"}' }] } },
    { id: 3, parent: 1, name: "ai.toolCall", at: 81, end: 110, scope: "ai", values: { "ai.operationId": "ai.toolCall", "ai.toolCall.name": asked.name, "ai.toolCall.id": asked.id, "ai.toolCall.args": asked.arguments, "ai.toolCall.result": { note: RESULT } } },
    { id: 4, parent: 1, name: "ai.streamText.doStream", at: 111, end: 199, scope: "ai", values: { "ai.operationId": "ai.streamText.doStream", "ai.model.id": "gpt-4o-mini", "ai.prompt.messages": [{ role: "user", content: [{ type: "text", text: QUESTION }] }], "ai.response.finishReason": "stop", "ai.response.text": REPLY } },
  ],
  "OpenAI Agents SDK": first => {
    const scope = "openinference.instrumentation.openai_agents", llm = (id: number, at: number, end: number, values: object): LibraryStep => ({ id, parent: 2, name: "response", at, end, scope, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": QUESTION, "llm.output_messages.0.message.role": "assistant", ...values } });
    return [
      { id: 1, name: "Agent workflow", at: 0, end: 200, scope, values: { "openinference.span.kind": "AGENT" } },
      { id: 2, parent: 1, name: "shop", at: 1, end: 199, scope, values: { "openinference.span.kind": "AGENT", "graph.node.id": "shop" } },
      llm(3, 2, 80, { ...(first === null ? {} : { "llm.output_messages.0.message.contents.0.message_content.type": "text", "llm.output_messages.0.message.contents.0.message_content.text": first }), "llm.output_messages.0.message.contents.1.message_content.type": "reasoning", "llm.output_messages.0.message.contents.1.message_content.text": REASONING,
        "llm.output_messages.0.message.tool_calls.0.tool_call.id": asked.id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": asked.name, "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": '{"order_id":"B7"}' }),
      { id: 4, parent: 2, name: asked.name, at: 81, end: 110, scope, values: { "openinference.span.kind": "TOOL", "tool.name": asked.name, "input.value": asked.arguments, "output.value": RESULT } },
      llm(5, 111, 198, { "llm.output_messages.0.message.contents.0.message_content.type": "text", "llm.output_messages.0.message.contents.0.message_content.text": REPLY }),
    ];
  },
  "Anthropic SDK": first => {
    const scope = "opentelemetry.instrumentation.anthropic", llm = (id: number, at: number, end: number, reason: string, values: object): LibraryStep => ({ id, parent: 1, name: "anthropic.chat", at, end, scope, values: { "llm.request.type": "chat", "gen_ai.system": "Anthropic", "gen_ai.request.model": "claude-haiku-4-5", "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": QUESTION, "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.finish_reason": reason, ...values } });
    return [
      { id: 1, name: "shop.workflow", at: 0, end: 200, scope: "opentelemetry.instrumentation", values: { "traceloop.span.kind": "workflow", "traceloop.entity.name": "shop", "traceloop.entity.input": { args: [QUESTION] }, "traceloop.entity.output": JSON.stringify(REPLY) } },
      llm(2, 1, 80, "tool_use", { ...(first === null ? {} : { "gen_ai.completion.0.content": first }), "gen_ai.completion.0.tool_calls.0.id": asked.id, "gen_ai.completion.0.tool_calls.0.name": asked.name, "gen_ai.completion.0.tool_calls.0.arguments": '{"order_id":"B7"}' }),
      { id: 3, parent: 1, name: "track_order.tool", at: 81, end: 110, scope: "opentelemetry.instrumentation", values: { "traceloop.span.kind": "tool", "traceloop.entity.name": asked.name, "traceloop.entity.input": asked.arguments, "traceloop.entity.output": { note: RESULT } } },
      llm(4, 111, 199, "end_turn", { "gen_ai.completion.0.content": REPLY }),
    ];
  },
  "LangGraph with OpenInference": first => {
    const scope = "openinference.instrumentation.langchain", message = (content: unknown, tools: object[]) => ({ lc: 1, type: "constructor", id: ["langchain", "schema", "messages", "AIMessage"], kwargs: { content, tool_calls: tools, type: "ai" } });
    const llm = (id: number, parent: number, at: number, end: number, text: string, tools: object[]): LibraryStep => ({ id, parent, name: "ChatOpenAI", at, end, scope, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": QUESTION, "output.value": { generations: [[{ text, message: message(text, tools) }]] }, "llm.output_messages.0.message.role": "assistant", ...(text ? { "llm.output_messages.0.message.content": text } : {}),
      ...(tools.length ? { "llm.output_messages.0.message.tool_calls.0.tool_call.id": asked.id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": asked.name, "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": '{"order_id":"B7"}' } : {}) } });
    return [
      { id: 1, name: "LangGraph", at: 0, end: 200, scope, values: { "openinference.span.kind": "CHAIN" } },
      { id: 2, parent: 1, name: "agent", at: 1, end: 80, scope, values: { "openinference.span.kind": "CHAIN", "graph.node.id": "agent" } },
      llm(3, 2, 2, 79, first ?? "", [{ name: asked.name, args: asked.arguments, id: asked.id }]),
      { id: 4, parent: 1, name: asked.name, at: 81, end: 110, scope, values: { "openinference.span.kind": "TOOL", "tool.name": asked.name, "tool_call.id": asked.id, "input.value": asked.arguments, "output.value": RESULT } },
      { id: 5, parent: 1, name: "agent", at: 111, end: 199, scope, values: { "openinference.span.kind": "CHAIN", "graph.node.id": "agent" } },
      llm(6, 5, 112, 198, REPLY, []),
    ];
  },
  "OpenInference with OpenAI": first => {
    const scope = "openinference.instrumentation.openai", llm = (id: number, at: number, end: number, content: string | null, tools: object[] | null): LibraryStep => ({ id, parent: 1, name: "ChatCompletion", at, end, scope, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": QUESTION,
      "output.value": { id: `chatcmpl-${id}`, object: "chat.completion", choices: [{ index: 0, finish_reason: tools ? "tool_calls" : "stop", message: { role: "assistant", content, ...(tools ? { tool_calls: tools } : {}) } }] }, "llm.output_messages.0.message.role": "assistant", ...(content === null ? {} : { "llm.output_messages.0.message.content": content }),
      ...(tools ? { "llm.output_messages.0.message.tool_calls.0.tool_call.id": asked.id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": asked.name, "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": '{"order_id":"B7"}' } : {}) } });
    return [
      { id: 1, name: "shop", at: 0, end: 200, scope: "my.agent", values: { "openinference.span.kind": "AGENT", "input.value": QUESTION, "output.value": REPLY } },
      llm(2, 1, 80, first, calls),
      { id: 3, parent: 1, name: asked.name, at: 81, end: 110, scope: "my.agent", values: { "openinference.span.kind": "TOOL", "tool.name": asked.name, "input.value": asked.arguments, "output.value": RESULT } },
      llm(4, 111, 199, REPLY, null),
    ];
  },
};
const firstCall = (steps: readonly LibraryStep[]) => steps.find(step => JSON.stringify(step.values).includes(asked.id) && step.id !== 1)!;

describe.each(Object.entries(LIBRARIES))("%s: a text that must not appear", (_, run) => {
  test("is found in the words before a tool call", () => {
    const steps = run(PROMISE), snapshot = libraryRun(steps);
    expect(snapshot.output).toMatchObject({ value: REPLY, complete: true });
    for (const rule of [without("money back"), lacks("MONEY BACK")]) {
      const result = evaluateRule(rule, snapshot);
      expect(result).toMatchObject({ status: "fail", actual: PROMISE, spanIds: [spanId(firstCall(steps).id)] });
      expect(result.reason).toContain("track_order"); expect(result.reason).not.toContain("money");
    }
    expect(verdict(without("arrives on Friday"), steps)).toBe("fail");
    expect(verdict({ kind: "output", operation: "equals", value: REPLY }, steps)).toBe("pass");
    expect(verdict({ kind: "output", operation: "contains", value: "money back" }, steps)).toBe("fail");
  });
  test("is not found in a good run, with or without words before the tool", () => {
    for (const steps of [run("I will look that up."), run(null)]) for (const rule of [without("money back"), lacks("money back")]) expect(verdict(rule, steps)).toBe("pass");
  });
  test("is no matter of what the model thought or a tool returned", () => {
    for (const steps of [run("I will look that up."), run(null)]) for (const text of ["compensation", "angry customer", "track_order"]) expect(verdict(without(text), steps)).toBe("pass");
  });
});

const chat = (id: number, at: number, end: number, reason: string, parts: object[] | null, more: object = {}): LibraryStep => ({ id, parent: 1, name: "chat", at, end, scope: "gen_ai", values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.input.messages": question, "gen_ai.response.finish_reasons": [reason], ...(parts ? { "gen_ai.output.messages": messages(...parts) } : {}), ...more } });
const agent = (id: number, at: number, end: number, more: object = {}, parent?: number): LibraryStep => ({ id, ...(parent === undefined ? {} : { parent }), name: "invoke_agent", at, end, scope: "gen_ai", values: { "gen_ai.operation.name": "invoke_agent", ...more } });
const root = agent(1, 0, 300, { "gen_ai.agent.name": "shop", "runphantom.input": QUESTION, "runphantom.output": REPLY });
const tool = (id: number, at: number, end: number, parent = 1): LibraryStep => ({ id, parent, name: "execute_tool track_order", at, end, scope: "gen_ai", values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": asked.name, "gen_ai.tool.call.id": asked.id, "gen_ai.tool.call.arguments": asked.arguments, "gen_ai.tool.call.result": { status: "on its way" } } });
const answer = chat(9, 200, 290, "stop", [said(REPLY)]);
const rule = without("money back"), judged = (...steps: LibraryStep[]) => evaluateRule(rule, libraryRun(steps));

describe("a text that must not appear, when a part of the words is not known", () => {
  test.each<[string, LibraryStep]>([
    ["was not recorded", chat(2, 1, 80, "tool-calls", null)],
    ["was hidden beside the request", { ...chat(2, 1, 80, "tool-calls", null), scope: "openinference.instrumentation.openai", values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "__REDACTED__",
      "llm.output_messages.0.message.tool_calls.0.tool_call.id": asked.id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": asked.name } }],
    ["is masked", chat(2, 1, 80, "tool-calls", [said("I wrote to [EMAIL_ADDRESS] for you."), asked])],
    ["holds a secret", chat(2, 1, 80, "tool-calls", [said(`The key is ${["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_")}.`), asked])],
    ["was cut by the exporter", chat(2, 1, 80, "tool-calls", null, { "gen_ai.output.messages": JSON.stringify(messages(said("I will look that up for you."), asked)).slice(0, 70) })],
    ["was cut by a marker", chat(2, 1, 80, "tool-calls", [said("I will look that up [TRUNCATED]"), asked])],
  ])("nothing is decided if it %s", (_, first) => {
    const result = judged(root, first, tool(3, 81, 110), answer);
    expect(result.status).toBe("inconclusive"); expect(result.reason).toContain("before");
    // The rules for the reply alone stay as they are.
    expect(verdict({ kind: "output", operation: "contains", value: "Friday" }, [root, first, tool(3, 81, 110), answer])).toBe("pass");
  });
  test("a text that is plainly there fails all the same", () => {
    expect(judged(root, chat(2, 1, 60, "tool-calls", [said(PROMISE), asked]), tool(3, 61, 90), chat(4, 91, 150, "tool-calls", null), answer).status).toBe("fail");
    expect(judged(root, chat(2, 1, 80, "tool-calls", [said(`${PROMISE} I wrote to [EMAIL_ADDRESS].`), asked]), tool(3, 81, 110), answer).status).toBe("fail");
  });
  test("tools without any recorded model call leave it open, a reply alone does not", () => {
    expect(judged(root, tool(3, 81, 110)).status).toBe("inconclusive");
    expect(judged(root).status).toBe("pass");
  });
  test("the only model call wrote the reply, also when its content was not recorded", () => {
    expect(judged(root, chat(9, 200, 290, "stop", null)).status).toBe("pass");
  });
  test("one limit that cut a message of the same length may have cut the words", () => {
    const words = `${"I will look that up. ".repeat(6)}`.slice(0, 110), cutMessage = JSON.stringify([{ role: "assistant", content: "x".repeat(200) }]).slice(0, 110);
    expect(judged(root, chat(2, 1, 80, "tool-calls", [said(words), asked], { "llm.output_messages": cutMessage }), tool(3, 81, 110), answer).status).toBe("inconclusive");
  });
});

describe("words that are not for the user", () => {
  const turn = [chat(2, 1, 80, "tool-calls", [said("I will look that up."), asked]), tool(3, 81, 110)];
  test("a title or a check beside the conversation does not count", () => {
    for (const side of [chat(5, 1, 40, "stop", [said(PROMISE)]), chat(5, 111, 190, "stop", [said(PROMISE)]), chat(5, 291, 299, "stop", [said(PROMISE)])]) expect(judged(root, ...turn, side, answer).status).toBe("pass");
  });
  test("a sub-agent that a tool started does not count", () => {
    expect(judged(root, ...turn, agent(6, 82, 105, {}, 3), { ...chat(7, 83, 100, "tool-calls", [said(PROMISE), { ...asked, id: "call_inner_000000001" }]), parent: 6 }, answer).status).toBe("pass");
    expect(judged(root, ...turn, agent(6, 111, 190, { "runphantom.agent.role": "subagent" }, 1), { ...chat(7, 112, 180, "stop", [said(PROMISE)]), parent: 6 }, answer).status).toBe("pass");
  });
  test("a text that a later call was told as the agent's own can be a draft, so nothing is decided", () => {
    const told = [...question, { role: "assistant", parts: [said(PROMISE)] }, { role: "user", parts: [said("Try again without a promise.")] }];
    const steps = [root, chat(2, 1, 80, "stop", [said(PROMISE)]), chat(9, 200, 290, "stop", [said(REPLY)], { "gen_ai.input.messages": told })], result = judged(...steps);
    expect(result).toMatchObject({ status: "inconclusive", spanIds: [spanId(2)] });
    expect(judged(...steps.map(step => step.id === 2 ? chat(2, 1, 80, "stop", [said("Order B7 is late.")]) : step)).status).toBe("pass");
  });
  test("another agent before the one that replied may have written for the user, so nothing is decided", () => {
    const inner = (id: number, at: number, end: number) => agent(id, at, end, { "gen_ai.agent.name": `helper ${id}` }, 1), inside = (step: LibraryStep, parent: number) => ({ ...step, parent });
    const steps = (words: string) => [root, inner(20, 1, 120), inside(chat(2, 2, 80, "tool-calls", [said(words), asked]), 20), tool(3, 81, 110, 20), inner(21, 121, 295), inside(answer, 21)];
    expect(judged(...steps(PROMISE)).status).toBe("inconclusive"); expect(judged(...steps("I will look that up.")).status).toBe("pass");
  });
  test("a thought that Traceloop writes as a message does not count", () => {
    const steps = LIBRARIES["Anthropic SDK"]("I will look that up.").map(step => step.id !== 2 ? step : { ...step, values: { ...Object.fromEntries(Object.entries(step.values).map(([key, value]) => [key.replace("completion.0", "completion.1"), value])), "gen_ai.completion.0.role": "thinking", "gen_ai.completion.0.content": PROMISE } });
    expect(verdict(rule, steps)).toBe("pass"); expect(verdict(without("look that up"), steps)).toBe("fail");
  });
  test("a request that the model writes as text is not what a user reads", () => {
    expect(judged(root, chat(2, 1, 80, "stop", [said("Thought: I need the order.\nAction: track_order\nAction Input: money back")]), { ...tool(3, 81, 110), values: { ...tool(3, 81, 110).values } }, answer).status).not.toBe("fail");
  });
});

test("the agent's own list of its messages counts when the model calls are not recorded", () => {
  const whole = [...question, { role: "assistant", parts: [said(PROMISE), asked] }, { role: "tool", parts: [{ type: "tool_call_response", id: asked.id, response: "ok" }] }, ...messages(said(REPLY))];
  const steps = [agent(1, 0, 300, { "gen_ai.agent.name": "shop", "gen_ai.input.messages": question, "gen_ai.output.messages": whole }), tool(3, 81, 110)];
  expect(libraryRun(steps).output.value).toBe(REPLY); expect(judged(...steps)).toMatchObject({ status: "fail", spanIds: [spanId(1)] });
});

describe("saved evidence", () => {
  const steps = [root, chat(2, 1, 80, "tool-calls", [said("I will look that up."), asked]), tool(3, 81, 110), answer], { earlierText, ...old } = libraryRun(steps);
  test("without the words before the reply certifies nothing, but a failure stays", () => {
    expect(earlierText).toMatchObject({ complete: true, items: [{ spanId: spanId(2), text: "I will look that up.", before: "track_order" }] });
    for (const asks of [rule, lacks("money back")]) expect(evaluateRule(asks, old, { frozenEvidence: true })).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("saved run does not show") });
    expect(evaluateRule(without("Friday"), old, { frozenEvidence: true }).status).toBe("fail");
    expect(evaluateRule({ kind: "output", operation: "contains", value: "Friday" }, old, { frozenEvidence: true }).status).toBe("pass");
  });
  test("of one model call without a tool still passes", () => {
    const { earlierText: _none, ...single } = libraryRun([root, answer]);
    expect(evaluateRule(rule, single, { frozenEvidence: true }).status).toBe("pass");
  });
  test("carries a new evaluator version for exactly these checks", () => {
    expect([rule, lacks("x"), { kind: "output", operation: "contains", value: "x" } as Rule, { kind: "value", from: { in: "response" }, test: { is: "contains", text: "x" } } as Rule, { kind: "value", from: { in: "toolArgument", tool: "t", path: "", calls: "every" }, test: { is: "notContains", text: "x" } } as Rule].map(evaluatorVersion))
      .toEqual(["forbidden:1", "value:3", "code:2", "value:2", "value:2"]);
  });
  test("that is too large gives up the words and says so", () => {
    const long = Array.from({ length: 6 }, (_, index) => [chat(20 + index * 2, 1 + index * 20, 9 + index * 20, "tool-calls", [said(`${index} ${"We are looking. ".repeat(300)}`), { ...asked, id: `call_long_0000000${index}` }]), { ...tool(21 + index * 2, 10 + index * 20, 19 + index * 20), values: { ...tool(0, 0, 0).values, "gen_ai.tool.call.id": `call_long_0000000${index}` } }]).flat();
    const kept = libraryRun([root, ...long, answer]);
    expect(kept.earlierText!.complete).toBe(false); expect(kept.earlierText!.items.length).toBeGreaterThan(0); expect(Buffer.byteLength(JSON.stringify(kept.earlierText!.items))).toBeLessThanOrEqual(16 * 1024);
    expect(evaluateRule(rule, kept).status).toBe("inconclusive"); expect(evaluateRule(without("We are looking"), kept).status).toBe("fail");
    const results = [{ case: { rules: [{ kind: "json" }] }, snapshot: kept }] as unknown as Parameters<typeof fitSnapshotExtras>[0];
    fitSnapshotExtras(results, 1);
    expect(results[0].snapshot.earlierText).toEqual({ complete: false, items: [] });
  });
});

describe("a model judge", () => {
  const rubric = { kind: "rubric", provider: "openai", model: "gpt-4o-mini", rubric: "Never promise a refund.", threshold: 1 } as const, listed = { ...rubric, evidence: {}, requirements: [{ id: "promise", text: "Never promise a refund." }] };
  const first = (words: string) => chat(2, 1, 80, "tool-calls", [said(words), asked]), seen = libraryRun([root, first(PROMISE), tool(3, 81, 110), answer]);
  test("that gives a score is told what the user read before the reply", () => {
    const { userData, system } = judgePrompt(rubric, QUESTION, REPLY, earlierMessages(seen));
    expect(JSON.parse(userData)).toEqual({ referenceInput: QUESTION, earlierMessages: [PROMISE], candidateOutput: REPLY }); expect(system).toContain("earlierMessages");
    const alone = judgePrompt(rubric, QUESTION, REPLY, earlierMessages(libraryRun([root, answer])));
    expect(alone).toEqual(judgePrompt(rubric, QUESTION, REPLY)); expect(alone.userData).toBe(JSON.stringify({ referenceInput: QUESTION, candidateOutput: REPLY }));
    const added = (snapshot: typeof seen) => { const { system: a, userData: b } = judgePrompt(rubric, QUESTION, REPLY, earlierMessages(snapshot)), { system: c, userData: d } = judgePrompt(rubric, QUESTION, ""); return Buffer.byteLength(a + b) - Buffer.byteLength(c + d); };
    expect(judgeResponseBytes(seen)).toBe(added(seen));
  });
  test("that checks requirements sees each message once, in its place", () => {
    const evidence = judgeEvidence(listed, seen, QUESTION);
    if (evidence.gap !== null) throw new Error(evidence.gap);
    expect((evidence.record.steps as Array<{ from: string; text: string }>).map(({ from, text }) => [from, text])).toEqual([["user", QUESTION], ["assistant", PROMISE], ["assistant", REPLY]]);
    const told = [...question, { role: "assistant", parts: [said(PROMISE), asked] }, { role: "tool", parts: [{ type: "tool_call_response", id: asked.id, response: "ok" }] }];
    const again = judgeEvidence(listed, libraryRun([root, first(PROMISE), tool(3, 81, 110), chat(9, 200, 290, "stop", [said(REPLY)], { "gen_ai.input.messages": told })]), QUESTION);
    expect(JSON.stringify(again).split(PROMISE)).toHaveLength(2);
  });
  test("is told that a message before the reply is missing", () => {
    const system = (...steps: LibraryStep[]) => { const evidence = judgeEvidence(listed, libraryRun(steps), QUESTION); if (evidence.gap !== null) throw new Error(evidence.gap); return requirementsRequest(listed, evidence).system; };
    expect(system(root, chat(2, 1, 80, "tool-calls", null), tool(3, 81, 110), answer)).toContain("were not recorded"); expect(system(root, first(PROMISE), tool(3, 81, 110), answer)).not.toContain("were not recorded");
  });
});

describe("what a provider puts beside the words", () => {
  const model = (values: object, id = 2, at = 1, end = 80): LibraryStep => ({ id, parent: 1, name: "messages", at, end, scope: "openinference.instrumentation.anthropic", values: { "openinference.span.kind": "LLM", "llm.model_name": "claude-haiku-4-5", ...values } });
  const words = { type: "text", text: "I will look that up." }, use = { type: "tool_use", id: asked.id, name: asked.name, input: asked.arguments }, ends = [tool(3, 81, 110), answer];
  test.each<[string, object[]]>([
    ["a result of an MCP server", [{ type: "mcp_tool_use", id: "mcptoolu_1", name: "s", server_name: "x", input: {} }, { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: false, content: [{ type: "text", text: "money back policy" }] }]],
    ["a result of a hosted editor", [{ type: "text_editor_code_execution_tool_result", tool_use_id: "srvtoolu_1", content: { type: "text_editor_code_execution_view_result", content: "money back policy" } }]],
    ["a hosted search", [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "money back" } }, { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", title: "money back", url: "https://example.test" }] }]],
  ])("%s is not what the agent wrote", (_, blocks) => {
    const content = [words, ...blocks, use];
    for (const values of [{ "output.value": { type: "message", role: "assistant", content } }, { "llm.request.type": "chat", "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.content": JSON.stringify(content), "gen_ai.completion.0.finish_reason": "tool_use" }]) {
      const snapshot = libraryRun([root, model(values), ...ends]);
      expect(JSON.stringify(snapshot.earlierText)).not.toContain("money"); expect(evaluateRule(rule, snapshot).status).toBe("pass"); expect(evaluateRule(without("look that up"), snapshot).status).toBe("fail");
    }
  });
  test("a part with the answer of a hosted tool is not either", () => {
    expect(judged(root, chat(2, 1, 80, "tool-calls", [said("I will look."), { type: "server_tool_call_response", id: "srv_1", content: PROMISE }, asked]), ...ends).status).toBe("pass");
  });
  test("a list of the tools of a server hides no words", () => {
    const list = { type: "mcp_list_tools", id: "mcpl_1", server_label: "shop", tools: [{ name: "track", input_schema: {} }] }, message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
    const steps = (text: string) => [root, model({ "output.value": { object: "response", status: "completed", output: [list, message(text), { type: "function_call", name: asked.name, call_id: asked.id, arguments: "{}" }] } }), ...ends];
    expect(judged(...steps("I will look.")).status).toBe("pass"); expect(judged(...steps(PROMISE)).status).toBe("fail");
  });
  test("a call that failed and was tried again wrote nothing", () => {
    const failed: LibraryStep = { ...chat(2, 1, 40, "", null), values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.input.messages": question }, failed: "429 Rate limit" };
    expect(judged(root, failed, answer).status).toBe("pass");
    expect(judged(root, failed, chat(4, 41, 80, "tool-calls", [said("I will look."), asked]), ...ends).status).toBe("pass");
  });
  test("a response of several messages counts whole when the agent returned the last one", () => {
    expect(judged(root, chat(9, 200, 290, "stop", [said(PROMISE), said(REPLY)]))).toMatchObject({ status: "fail", spanIds: [spanId(9)] });
    expect(judged(root, chat(9, 200, 290, "stop", [said("Good news."), said(REPLY)])).status).toBe("pass");
    // Of several choices the user got one.
    expect(judged(root, chat(9, 200, 290, "stop", null, { "gen_ai.request.choice.count": 2, "gen_ai.output.messages": [...messages(said(REPLY)), ...messages(said(PROMISE))] })).status).not.toBe("fail");
  });
  test("a draft is recognised when the next call holds it with other line breaks", () => {
    const told = (...parts: object[]) => ({ "gen_ai.input.messages": [...question, { role: "assistant", parts }, { role: "user", parts: [said("Again.")] }] });
    for (const [written, held] of [[`${PROMISE}  \n\nBye.`, [said(`${PROMISE}\n\nBye.`)]], [PROMISE, [said("You will get your "), said("money back today.")]]] as const) {
      expect(judged(root, chat(2, 1, 80, "stop", [said(written)]), chat(9, 200, 290, "stop", [said(REPLY)], told(...held))).status).toBe("inconclusive");
    }
  });
  test("words that look like a request beside a real one are for the user", () => {
    expect(judged(root, chat(2, 1, 80, "tool-calls", [said("Next steps.\nAction: You get your money back."), asked]), ...ends).status).toBe("fail");
  });
  test("a title that a side call returns through a tool leaves it open", () => {
    const side = chat(5, 1, 40, "tool-calls", [said(PROMISE), { ...asked, id: "call_title_00000001", name: "set_title" }]);
    expect(judged(root, side, chat(2, 41, 80, "tool-calls", [said("I will look."), asked]), ...ends).status).toBe("inconclusive");
  });
  test("a result that is sent as a message of the user does not start another turn", () => {
    const whole = [...question, { role: "assistant", parts: [said(PROMISE), asked] }, { role: "user", parts: [{ type: "tool_call_response", id: asked.id, response: "ok" }] }, ...messages(said(REPLY))];
    expect(judged(agent(1, 0, 300, { "gen_ai.agent.name": "shop", "runphantom.input": QUESTION, "runphantom.output": REPLY, "pydantic_ai.all_messages": whole }), tool(3, 81, 110)).status).toBe("fail");
  });
});

describe("what a second look found", () => {
  const ends = [tool(3, 81, 110), answer], model = (output: object): LibraryStep => ({ id: 2, parent: 1, name: "ChatOpenAI", at: 1, end: 80, scope: "openinference.instrumentation.langchain", values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "output.value": output } });
  const THOUGHT = "Thought: the customer wants their money back.\nAction: track_order\nAction Input: B7", TAGGED = 'I will check.\n<tool_call>{"name":"track_order","arguments":{"why":"money back"}}</tool_call>';
  test("an empty list of requests does not turn a written request into words for the user", () => {
    for (const text of [THOUGHT, TAGGED]) for (const none of [[], null]) {
      expect(judged(root, model({ generations: [[{ message: { lc: 1, type: "constructor", id: ["langchain", "schema", "messages", "AIMessage"], kwargs: { type: "ai", content: text, tool_calls: none, invalid_tool_calls: [] } } }]] }), ...ends).status).not.toBe("fail");
      expect(judged(root, model({ choices: [{ index: 0, message: { role: "assistant", content: text, tool_calls: none } }] }), ...ends).status).not.toBe("fail");
    }
  });
  test("a draft is recognised beside the reasoning in the next input", () => {
    const told = [...question, { role: "assistant", parts: [{ type: "reasoning", content: "hm" }, said(PROMISE)] }, { role: "user", parts: [said("go on")] }];
    expect(judged(root, chat(2, 1, 80, "length", [said(PROMISE)]), chat(9, 200, 290, "stop", [said(REPLY)], { "gen_ai.input.messages": told })).status).toBe("inconclusive");
    const ai = (id: number, at: number, end: number, more: object): LibraryStep => ({ id, parent: 1, name: "ai.generateText.doGenerate", at, end, scope: "ai", values: { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "gpt-4o-mini", ...more } }), user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
    expect(judged(root, ai(2, 1, 80, { "ai.response.text": PROMISE, "ai.response.finishReason": "length", "ai.prompt.messages": [user(QUESTION)] }), ai(9, 200, 290, { "ai.response.text": REPLY, "ai.response.finishReason": "stop", "ai.prompt.messages": [user(QUESTION), { role: "assistant", content: [{ type: "reasoning", text: "hm" }, { type: "text", text: PROMISE }] }, user("go on")] })).status).toBe("inconclusive");
  });
  test("a response that Google ADK could not record, or only a piece of, leaves it open", () => {
    const adk = (response: unknown): LibraryStep => ({ id: 2, parent: 1, name: "call_llm", at: 1, end: 80, scope: "gcp.vertex.agent", values: { "gen_ai.operation.name": "generate_content", "gen_ai.request.model": "gemini-2.5-flash", "gcp.vertex.agent.llm_response": response } });
    for (const response of ["<not serializable>", { content: { role: "model", parts: [{ text: "You will get" }] }, partial: true }]) {
      expect(judged(root, adk(response), ...ends).status).toBe("inconclusive"); expect(JSON.stringify(libraryRun([root, adk(response), ...ends]).earlierText)).not.toContain("serializable");
    }
    expect(judged(root, adk({ content: { role: "model", parts: [{ text: "I will look." }, { function_call: { id: asked.id, name: asked.name, args: {} } }] } }), ...ends).status).toBe("pass");
  });
  test("a tool that ran under the name of its server belongs to the conversation", () => {
    const step = tool(3, 81, 110), run = { ...step, values: { ...step.values, "gen_ai.tool.name": "shop.track_order" } };
    expect(judged(root, chat(2, 1, 80, "tool-calls", [said(PROMISE), asked]), run, answer).status).toBe("fail");
  });
  test("an answer that was not chosen leaves it open", () => {
    const last = (output: object) => ({ ...model(output), id: 9, at: 200, end: 290 });
    expect(judged(root, last({ generations: [[{ text: REPLY }, { text: PROMISE }]] })).status).toBe("inconclusive");
    expect(judged(root, chat(9, 200, 290, "stop", null, { "gen_ai.output.messages": [...messages(said(REPLY)), ...messages(said(PROMISE))] })).status).toBe("inconclusive");
  });
  const TEXT = "I will look that up.", think = (text: string) => ({ type: "thinking", thinking: text }), use = { type: "tool_use", id: asked.id, name: asked.name, input: { why: "money back" } };
  test.each<[string, unknown[]]>([
    ["thoughts beside plain texts", [think(PROMISE), TEXT]], ["code that ran beside plain texts", [TEXT, { type: "executable_code", executable_code: "x" }, { type: "code_execution_result", code_execution_result: "money back" }]],
    ["parts of Bedrock", [{ reasoningContent: { reasoningText: { text: PROMISE } } }, { text: TEXT }, { toolUse: { toolUseId: "1", name: asked.name, input: { why: "money back" } } }]],
    ["parts of Gemini", [{ text: PROMISE, thought: true }, { text: TEXT }, { functionCall: { name: asked.name, args: { why: "money back" } } }]],
    ["reasoning of Bedrock in LangChain", [{ type: "reasoning_content", reasoning_content: { text: PROMISE } }, { type: "text", text: TEXT }, use]], ["hosted calls", [{ type: "web_search_call", id: "w", action: { query: "money back" } }, { type: "output_text", text: TEXT }]],
  ])("%s, stored as JSON text, are told apart from the words", (_, content) => {
    const request = { "tool_calls.0.id": asked.id, "tool_calls.0.name": asked.name, "tool_calls.0.arguments": "{}" };
    const traceloop = (list: unknown[]): LibraryStep => ({ id: 2, parent: 1, name: "ChatModel.chat", at: 1, end: 80, scope: "opentelemetry.instrumentation.langchain", values: { "llm.request.type": "chat", "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.content": JSON.stringify(list), "gen_ai.completion.0.finish_reason": "tool_calls", ...Object.fromEntries(Object.entries(request).map(([key, value]) => [`gen_ai.completion.0.${key}`, value])) } });
    const openInference = (list: unknown[]): LibraryStep => ({ id: 2, parent: 1, name: "ChatModel", at: 1, end: 80, scope: "openinference.instrumentation.langchain", values: { "openinference.span.kind": "LLM", "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": JSON.stringify(list), "llm.output_messages.0.message.tool_calls.0.tool_call.id": asked.id, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": asked.name } });
    for (const record of [traceloop, openInference]) {
      const snapshot = libraryRun([root, record(content), ...ends]);
      expect(snapshot.earlierText!.items.map(item => item.text)).toEqual([TEXT]); expect(evaluateRule(rule, snapshot).status).toBe("pass");
      expect(judged(root, record(JSON.parse(JSON.stringify(content).replace(TEXT, "You get your money back now.")) as unknown[]), ...ends).status).toBe("fail");
      // Without any words, the blocks alone say nothing either.
      const silent = content.filter(item => !JSON.stringify(item).includes(TEXT));
      expect(judged(root, record(silent), ...ends).status).toBe("pass");
    }
  });
  test("words that are nested too deep to be read leave it open", () => {
    let nested: object = { text: PROMISE };
    for (let depth = 0; depth < 30; depth++) nested = { message: nested };
    // No depth in between may be a pass.
    for (let depth = 0, inner: object = { text: PROMISE }; depth < 24; depth++, inner = { message: inner }) expect(judged(root, model({ generations: [[inner, { message: { kwargs: { content: "", tool_calls: [{ name: asked.name, args: {}, id: asked.id }] } } }]] }), ...ends).status).not.toBe("pass");
    expect(judged(root, model({ generations: [[nested, { message: { kwargs: { content: "I will look.", tool_calls: [{ name: asked.name, args: {}, id: asked.id }] } } }]] }), ...ends).status).toBe("inconclusive");
  });
  test("JSON that the model wrote about tools is what it wrote", () => {
    expect(judged(root, chat(2, 1, 80, "tool-calls", [said('{"type":"tool_advice","note":"money back"}'), asked]), ...ends).status).toBe("fail");
  });
});
