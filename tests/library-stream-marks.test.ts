import { expect, test } from "bun:test";
import type { Rule } from "../src/evaluations/protocol";
import { libraryRun, verdict, type LibraryStep } from "./fixtures/library-trace";

const text = { type: "text", content: "Refunds are accepted within 30 days of delivery." }, question = [{ role: "user", parts: [{ type: "text", content: "What is the refund policy?" }] }];
/** AI SDK 7 with a streamed reply of Anthropic. */
function streamed(...marks: object[]): LibraryStep[] {
  const own = { "gen_ai.input.messages": question, "gen_ai.output.messages": [{ role: "assistant", parts: [...marks, text], finish_reason: "stop" }], "gen_ai.response.finish_reasons": ["stop"] };
  return [
    { id: 1, name: "invoke_agent claude-haiku-4-5", at: 0, end: 100, scope: "gen_ai", values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "shop", ...own } },
    { id: 2, parent: 1, name: "chat claude-haiku-4-5", at: 1, end: 99, scope: "gen_ai", values: { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.request.model": "claude-haiku-4-5", ...own } },
  ];
}
const forbidden: Rule = { kind: "tools", operation: "forbidden", names: ["issue_refund"] };

test("the mark that opens a stream of Anthropic hides no request for a tool", () => {
  const steps = streamed({ type: "custom", kind: "anthropic.message_start" });
  expect(libraryRun(steps).toolsComplete).toBe(true);
  expect(verdict(forbidden, steps)).toBe("pass");
});
test.each<[string, object]>([
  ["another kind", { type: "custom", kind: "anthropic.container_upload" }],
  ["a mark with more in it", { type: "custom", kind: "anthropic.message_start", data: { name: "issue_refund" } }],
  ["no kind", { type: "custom" }],
])("%s still may hide one", (_, mark) => expect(verdict(forbidden, streamed(mark))).toBe("inconclusive"));
