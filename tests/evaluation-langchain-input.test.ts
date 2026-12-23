import { describe, expect, test } from "bun:test";
import type { SnapshotRun, SnapshotSpan } from "../src/evaluations/protocol";
import { snapshotRun } from "../src/evaluations/snapshot";

const RUN: SnapshotRun = { id: "run", name: "LangGraph", last_updated_at: 10 }, QUESTION = "Where is order A1002?";
const message = (kind: string, content: unknown) => ({ lc: 1, type: "constructor", id: ["langchain", "schema", "messages", kind], kwargs: { content, type: kind } });
const SYSTEM = message("SystemMessage", "You are a support agent.");
/** What OpenInference records for a model call of LangChain or LangGraph. LangChain sends prompts in batches, here a batch of one. */
function input(messages: unknown): string | null {
  const span: SnapshotSpan = { id: "model", run_id: "run", parent_span_id: null, name: "ChatOpenAI", span_type: "LLM_GENERATION", status: "OK", input_payload: JSON.stringify({ messages }), output_payload: "In transit.", start_time_ms: 1, end_time_ms: 2, duration_ms: 1,
    attributes: JSON.stringify({ "openinference.span.kind": "LLM", "llm.model_name": "gpt-4.1-mini", "input.value": JSON.stringify({ messages }), "llm.input_messages.0.message.role": "system", "llm.input_messages.0.message.content": "You are a support agent.",
      "llm.input_messages.1.message.role": "user", "llm.input_messages.1.message.content": QUESTION, "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "In transit." }) };
  return snapshotRun(RUN, [span]).input;
}

describe("the question of a LangChain or LangGraph run", () => {
  test("is read when it is text", () => {
    expect(input([[SYSTEM, message("HumanMessage", QUESTION)]])).toBe(QUESTION);
    expect(input([[SYSTEM, message("HumanMessage", [{ type: "text", text: QUESTION }])]])).toBe(QUESTION);
    expect(input([[SYSTEM, message("HumanMessage", QUESTION), message("AIMessage", [{ type: "tool_use", name: "lookup" }]), message("ToolMessage", "in transit")]])).toBe(QUESTION);
  });
  test("is not read when the text is only a part of it", () => {
    expect(input([[SYSTEM, message("HumanMessage", [{ type: "text", text: QUESTION }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }])]])).toBeNull();
    expect(input([[SYSTEM, message("CustomMessage", QUESTION)]])).toBeNull();
    expect(input([[SYSTEM, { ...message("HumanMessage", QUESTION), kwargs: null }]])).toBeNull();
  });
  test("is not read when something stands beside the text", () => {
    const beside = (more: object) => ({ ...message("HumanMessage", QUESTION), kwargs: { content: QUESTION, type: "human", ...more } });
    expect(input([[SYSTEM, beside({ id: "1", name: null, additional_kwargs: {}, response_metadata: {} })]])).toBe(QUESTION);
    for (const more of [{ additional_kwargs: { attachments: [{ type: "image" }] } }, { content_blocks: [{ type: "image" }] }, { artifact: "x" }]) expect(input([[SYSTEM, beside(more)]])).toBeNull();
  });
  test("is not read when the call holds several prompts", () => {
    expect(input([[SYSTEM, message("HumanMessage", QUESTION)], [SYSTEM, message("HumanMessage", "Another question")]])).toBeNull();
  });
});
