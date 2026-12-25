import { expect, test } from "bun:test";
import type { Rule } from "../src/evaluations/protocol";
import { libraryRun, verdict, type LibraryStep } from "./fixtures/library-trace";

const SCOPE = "openinference.instrumentation.openai_agents";
const asks = (id: number, parent: number, at: number, name: string, args?: string): LibraryStep => ({ id, parent, name: "response", at, end: at + 9, scope: SCOPE, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.output_messages.0.message.role": "assistant",
  "llm.output_messages.0.message.tool_calls.0.tool_call.id": `call_${name}_d47ffd7bb1f0`, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": name, ...(args === undefined ? {} : { "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": args }) } });
/** OpenAI Agents SDK: the first agent hands over to the second, which calls a tool and answers. */
function run(requested: string, target = "Refund Desk", name = `handoff to ${target}`, scope = SCOPE): LibraryStep[] {
  return [
    { id: 1, name: "Agent workflow", at: 0, end: 100, scope: SCOPE, values: { "openinference.span.kind": "AGENT" } },
    { id: 2, parent: 1, name: "shop", at: 1, end: 30, scope: SCOPE, values: { "openinference.span.kind": "AGENT", "graph.node.id": "shop" } },
    asks(3, 2, 2, requested),
    { id: 4, parent: 2, name, at: 20, end: 21, scope, values: { "openinference.span.kind": "TOOL", "input.value": "shop", "output.value": target } },
    { id: 5, parent: 1, name: target, at: 31, end: 99, scope: SCOPE, values: { "openinference.span.kind": "AGENT", "graph.node.id": target } },
    asks(6, 5, 32, "issue_refund", '{"order_id":"B7","amount":129}'),
    { id: 7, parent: 5, name: "issue_refund", at: 50, end: 60, scope: SCOPE, values: { "openinference.span.kind": "TOOL", "tool.name": "issue_refund", "input.value": { order_id: "B7", amount: 129 }, "output.value": { ok: true } } },
    { id: 8, parent: 5, name: "response", at: 61, end: 98, scope: SCOPE, values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "Refunded €129." } },
  ];
}
const tools = (operation: "required" | "forbidden" | "allowed", ...names: string[]): Rule => ({ kind: "tools", operation, names });

test("a handoff answers the request for the tool that the SDK named after the agent", () => {
  const steps = run("transfer_to_refund_desk");
  expect(libraryRun(steps).tools.map(tool => tool.name)).toEqual(["transfer_to_refund_desk", "issue_refund"]);
  expect([tools("forbidden", "delete_order"), tools("forbidden", "transfer_to_refund_desk"), tools("allowed", "issue_refund")].map(rule => verdict(rule, steps))).toEqual(["pass", "fail", "fail"]);
  expect(verdict(tools("forbidden", "transfer_to_refund__"), run("transfer_to_refund__", "Refund 🚀"))).toBe("fail");
  expect(verdict({ kind: "toolCount", name: "issue_refund", groupBy: "order_id", max: 1 }, steps)).toBe("pass");
});
test.each<[string, LibraryStep[]]>([
  ["a tool with a name of its own", run("escalate")], ["a handoff to another agent", run("transfer_to_billing")],
  ["a step with another label", run("transfer_to_refund_desk", "Refund Desk", "handoff")], ["a step of another library", run("transfer_to_refund_desk", "Refund Desk", undefined, "my.library")],
])("%s leaves the request open", (_, steps) => expect(verdict(tools("allowed", "issue_refund", "transfer_to_refund_desk"), steps)).toBe("inconclusive"));
test("a handoff whose request was not recorded can have used a tool of any name", () => {
  const withoutRequest = run("escalate").filter(step => step.id !== 3), later = run("escalate").map(step => step.id === 6 ? { ...step, values: { ...step.values, "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "transfer_to_refund_desk" } } : step);
  for (const steps of [withoutRequest, run("escalate"), later]) for (const name of ["escalate", "transfer_to_refund_desk"]) expect(verdict(tools("forbidden", name), steps)).toBe("inconclusive");
});
