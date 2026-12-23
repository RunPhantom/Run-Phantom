import { describe, expect, test } from "bun:test";
import { buildChatItems } from "../app/src/components/chat-items";
import { failedSteps, foldTranscript, toolFailed, type TranscriptLine } from "../app/src/components/conversation-steps";
import type { Span, SubAgent } from "../app/src/utils/types";

let clock = 0;
const span = (id: string, changes: Partial<Span> = {}): Span => {
  const start = clock += 10;
  return { id, run_id: "run", parent_span_id: "root", name: "search_docs", span_type: "TOOL_CALL", status: "OK", start_time_ms: start, end_time_ms: start + 5, duration_ms: 5,
    model: null, input_tokens: null, output_tokens: null, input_payload: "{}", output_payload: null, attributes: null, ...changes } as Span;
};
const root = () => span("root", { parent_span_id: null, name: "agent", span_type: "AGENT_ROOT", input_payload: "Find the policy" });
const says = (id: string, text: string, changes: Partial<Span> = {}) => span(id, { name: "chat", span_type: "LLM_GENERATION", output_payload: text, ...changes });
const view = (spans: Span[], subAgents: SubAgent[] = []) => {
  const items = buildChatItems({ spans, liveEvents: [], subAgents });
  return { items, lines: [...foldTranscript(items, spans).values()].flat() };
};
const shape = (lines: readonly TranscriptLine[]) => lines.map(line => line.type === "fold" ? `${line.label} / ${line.open.map(item => item.step.id).join(",")}` : line.step.id);
const agent = (id: string, ids: string[], changes: Partial<SubAgent> = {}): SubAgent => ({ root_span_id: id, name: "helper", span_ids: [id, ...ids], status: "OK", model: null, start_time_ms: 0, duration_ms: 1,
  tool_count: 1, llm_count: 0, total_input_tokens: 0, total_output_tokens: 0, ...changes } as SubAgent);

test("an MCP failure in the result counts whichever library recorded it", () => {
  const tool = (result: unknown) => toolFailed(span("m", { normalized: { kind: "tool", name: "read", args: {}, result, resultIsError: false } as unknown as Span["normalized"] }));
  expect(tool({ content: [], isError: true })).toBe(true);
  expect(tool('{"content":[],"isError":true}')).toBe(true);
  for (const fine of [{ isError: false }, 'the word "isError" in a text', null, "ok"]) expect(tool(fine)).toBe(false);
});
test("a failed retrieval is a failed step", () => {
  const { items } = view([root(), span("r", { span_type: "RETRIEVAL", status: "ERROR" }), span("ok", { span_type: "RETRIEVAL" })]);
  expect(failedSteps(items, [], [])).toEqual([{ id: "r", within: [] }]);
});

test("a streamed call that failed is one failed step, and calls without arguments are no retry", () => {
  const streamed = says("s", "Partial", { status: "ERROR", captureVisibility: { stream: {} } as unknown as Span["captureVisibility"] });
  const spans = [root(), streamed, span("t", { status: "ERROR" })];
  expect(failedSteps(view(spans).items, spans, []).map(step => step.id)).toEqual(["s", "t"]);
  const bare = (id: string, changes: Partial<Span> = {}) => span(id, { input_payload: null, ...changes });
  expect(shape(view([root(), bare("a"), bare("b", { status: "ERROR" }), bare("c"), bare("d")]).lines)).toEqual(["search_docs, 4 calls, 1 failed / b"]);
});

describe("folding a transcript", () => {
  test("repeated calls become one line and failed calls stay visible", () => {
    const { lines } = view([root(), span("a"), span("b"), span("c", { status: "ERROR" }), span("d"), span("e")]);
    expect(shape(lines)).toEqual(["search_docs, 5 calls, 1 failed, 1 retry / c,d"]);
  });
  test("calls fold although every loop step has its own parent span", () => {
    const loop = [1, 2, 3].flatMap(turn => [span(`turn${turn}`, { name: "step", span_type: "INTERNAL" }), span(`call${turn}`, { parent_span_id: `turn${turn}` })]);
    expect(shape(view([root(), ...loop]).lines)).toEqual(["search_docs, 3 calls / "]);
  });
  test("a call that contains another visible call stands alone", () => {
    const { lines } = view([root(), span("a"), span("b"), span("outer"), span("inner", { parent_span_id: "outer", name: "fetch" }), span("c"), span("d")]);
    expect(shape(lines)).toEqual(["search_docs, 2 calls / ", "outer", "inner", "search_docs, 2 calls / "]);
  });
  test("a message between calls keeps them apart, and a retry is still recognised across it", () => {
    const { lines } = view([root(), span("a", { status: "ERROR" }), says("m", "Trying again."), span("b"), span("c"), span("d")]);
    expect(shape(lines)).toEqual(["a", "search_docs, 3 calls, 1 retry / b"]);
  });
  test("a call with no recorded end is shown as unknown, never folded away as a success", () => {
    const { lines } = view([root(), span("a"), span("b"), span("c", { status: "UNSET", end_time_ms: 0 })]);
    expect(shape(lines)).toEqual(["search_docs, 3 calls, 1 with unknown result / c"]);
  });
  test("a sub-agent is never folded and splits the calls around it", () => {
    const spans = [root(), span("a"), span("b"), span("helper", { name: "delegate" }), span("x", { parent_span_id: "helper" }), span("c"), span("d")];
    expect(shape(view(spans, [agent("helper", ["x"])]).lines)).toEqual(["search_docs, 2 calls / ", "helper", "search_docs, 2 calls / "]);
  });
});

describe("failed steps in reading order", () => {
  test("lists tools, model errors and failures inside sub-agents with the cards to open", () => {
    const spans = [root(), span("a", { status: "ERROR" }), span("helper", { name: "delegate" }), span("inner", { parent_span_id: "helper", name: "inner_agent" }),
      span("deep", { parent_span_id: "inner", status: "ERROR" }), says("m", "rate limit", { status: "ERROR" }), span("z")];
    const subAgents = [agent("helper", ["inner", "deep"]), agent("inner", ["deep"])];
    expect(failedSteps(view(spans, subAgents).items, spans, subAgents)).toEqual([
      { id: "a", within: [] }, { id: "deep", within: ["helper", "inner"] }, { id: "m", within: [] },
    ]);
  });
  test("a failed sub-agent is a stop of its own, before the failures inside it", () => {
    const spans = [root(), span("helper", { name: "delegate", status: "ERROR" }), span("x", { parent_span_id: "helper", status: "ERROR" })], subAgents = [agent("helper", ["x"], { status: "ERROR" })];
    expect(failedSteps(view(spans, subAgents).items, spans, subAgents)).toEqual([{ id: "helper", within: [] }, { id: "x", within: ["helper"] }]);
  });
  test("a clean run has none", () => {
    const spans = [root(), span("a"), span("b")];
    expect(failedSteps(view(spans).items, spans, [])).toEqual([]);
  });
});
