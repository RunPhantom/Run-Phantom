import { describe, expect, test } from "bun:test";
import type { Rule } from "../src/evaluations/protocol";
import { libraryRun, verdict, type LibraryStep } from "./fixtures/library-trace";

const QUESTION = "Compare the weather in Paris and Rome.", BEFORE = "I will look up both cities.", REPLY = "It is 18°C in Paris and 25°C in Rome.";
const said = (content: string) => ({ type: "text", content }), asked = { type: "tool_call", id: "call_8d9c68a457fb43f7ba78", name: "get_weather", arguments: { city: "Rome" } };
const returned = { type: "tool_call_response", id: asked.id, response: { city: "Rome", temp_c: 25 } };
const reply = (...parts: object[]) => [{ role: "assistant", parts, finish_reason: "stop" }], question = [{ role: "user", parts: [said(QUESTION)] }];
const chat = { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.input.messages": question };
/** AI SDK 7: the step of the agent lists what all of its model calls wrote, as one message. */
function run(all: object[], first: object[], last: object[] | null): LibraryStep[] {
  const step = (id: number, at: number, end: number, parts: object[], reason: string): LibraryStep => ({ id, parent: 1, name: "chat gpt-4o-mini", at, end, scope: "gen_ai", values: { ...chat, "gen_ai.response.finish_reasons": [reason], "gen_ai.output.messages": reply(...parts) } });
  return [
    { id: 1, name: "invoke_agent gpt-4o-mini", at: 0, end: 200, scope: "gen_ai", values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "shop", "gen_ai.input.messages": question, "gen_ai.output.messages": reply(...all) } },
    step(2, 1, 80, first, last ? "tool-calls" : "stop"),
    ...(last ? [{ id: 3, parent: 1, name: "execute_tool get_weather", at: 81, end: 110, scope: "gen_ai", values: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "get_weather", "gen_ai.tool.call.id": asked.id, "gen_ai.tool.call.arguments": asked.arguments, "gen_ai.tool.call.result": returned.response } }, step(4, 111, 199, last, "stop")] : []),
  ];
}
const equals = (value: string): Rule => ({ kind: "output", operation: "equals", value }), without = (value: string): Rule => ({ kind: "output", operation: "notContains", value });

describe("an agent step that lists the words of all its model calls", () => {
  const good = run([said(BEFORE), asked, returned, said(REPLY)], [said(BEFORE), asked], [said(REPLY)]);
  test("has the words of the last call as its reply", () => {
    expect(libraryRun(good).output).toMatchObject({ value: REPLY, source: "agentRoot", complete: true });
    expect(verdict(equals(REPLY), good)).toBe("pass");
    expect(verdict({ kind: "value", from: { in: "response" }, test: { is: "startsWith", text: "It is 18" } }, good)).toBe("pass");
    expect(verdict(without("25°C"), good)).toBe("fail");
  });
  test("can give an answer in JSON after such words", () => {
    const steps = run([said(BEFORE), asked, returned, said('{"warmest":"Rome"}')], [said(BEFORE), asked], [said('{"warmest":"Rome"}')]);
    expect(verdict({ kind: "json" }, steps)).toBe("pass");
  });
  test("keeps the words before a tool that the provider ran inside the reply", () => {
    const parts = [said(BEFORE), asked, returned, said(REPLY)];
    expect(libraryRun(run(parts, parts, null)).output.value).toBe(`${BEFORE}\n${REPLY}`);
  });
  test("keeps all of its words if the last model call wrote others", () => {
    const steps = run([said(BEFORE), asked, returned, said(REPLY)], [said(BEFORE), asked], [said("Both are warm.")]);
    expect(libraryRun(steps).output.value).toBe(`${BEFORE}\n${REPLY}`);
  });
});
