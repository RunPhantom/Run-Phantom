import { expect, test } from "bun:test";
import { EVALUATION_LIMITS } from "../src/evaluations/protocol";
import { snapshotRun } from "../src/evaluations/snapshot";
import type { SnapshotSpan } from "../src/evaluations/protocol";

/**
 * A snapshot is built on the thread that serves every request, so a reply that is slow to read stops the daemon. A run of
 * 8,000 spaces after `Action:` once took a minute. Every text here has the largest size that a span can store.
 */
const span = (id: string, type: string, attributes: string): SnapshotSpan => ({ id, run_id: "run", parent_span_id: id === "root" ? null : "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null, start_time_ms: 1, end_time_ms: 9, attributes });
const root = span("root", "AGENT_ROOT", "{}");
const layouts: ((text: string) => object)[] = [
  text => ({ "openinference.span.kind": "LLM", "output.value": text }),
  text => ({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]) }),
  text => ({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", content: [{ type: text, name: text, [text]: { a: text } }] }]) }),
  text => ({ "gen_ai.operation.name": "chat", "ai.response.toolCalls": text }),
  text => ({ "gen_ai.operation.name": "chat", [text]: "Done.", "gen_ai.completion": "Done." }),
];
/** Fill the attributes up to their limit, after escaping. */
function largest(layout: (text: string) => object, prefix: string, unit: string, suffix: string): string {
  let count = Math.floor(EVALUATION_LIMITS.MAX_PAYLOAD_BYTES / unit.length), made = "";
  do {
    made = JSON.stringify(layout(prefix + unit.repeat(count) + suffix));
    count = Math.min(count - 1, Math.floor(count * EVALUATION_LIMITS.MAX_PAYLOAD_BYTES / Buffer.byteLength(made)));
  } while (Buffer.byteLength(made) > EVALUATION_LIMITS.MAX_PAYLOAD_BYTES);
  return made;
}
const units = [" ", "\t", "\n", "*", "_", "-", ".", ":", "=", ",", "/", "a", "aA", "1", "1,", "<", "<a", "<|", "</", "'", '"', "`", "[", "]", "{", "}", "(", "a(", "[]", "{}", "\\", '\\"', "\\'", "a_", "a.", "a:", "a=", "x ", "* ", "\n ", ", ", ": ", '","', "','", "tool", "call", "tool_", "tool_call ", "to=functions.",
  "to=functions.a ", "Action:", "Action: a\n", "Action Input:", "<tool_name>", "<use_mcp_tool>", "<tool_call", 'invoke name="', '<invoke name="', "[TRUNCATED] ", "name:", "name='a', ", ' id="a"', " tool_calls=[", " tool_calls=[]", "content='", "[[1,"];
const starts = ["", "Action:", "Action: ", "Action: a", "Action: a\n", "Action: a\nAction Input", "**Action", "<tool", "<tool_", "<tool_call", "<tool_use ", "<function=", "<use_mcp_tool>", "<use_mcp_tool><tool_name>", " to=functions.", " to=functions.a", '<invoke name="', "<", "[TOOL_CALL", "content='", "content='Ok.' ", "content='Ok.' id=",
  "content='Ok.' tool_calls=[", "AIMessage(", "AIMessage(content='", "[", "{", '{"', '{"a":', '{"a":"', '"', '"[', "[1", "{'name': '", "tool_calls", "tool_calls:", "name", "name:", "None", "[REDACTED]", "issue_"];

/** The reader is linear. Even on a busy machine it needs a small part of this, and a quadratic one needs far more. */
const LIMIT_MS = 1000;
test("no text of the largest stored size is slow to read", () => {
  let slowest = { ms: 0, text: "" };
  const measure = (layout: number, prefix: string, unit: string, suffix: string) => {
    const generation = span("model", "LLM_GENERATION", largest(layouts[layout], prefix, unit, suffix)), started = performance.now();
    snapshotRun({ id: "run" }, [root, generation]);
    const ms = performance.now() - started;
    if (ms > slowest.ms) slowest = { ms, text: JSON.stringify([layout, prefix, unit, suffix]) };
    expect(ms, JSON.stringify([layout, prefix, unit, suffix])).toBeLessThan(LIMIT_MS);
  };
  for (const unit of units) for (const prefix of starts) measure(0, prefix, unit, "x");
  for (const unit of units) for (const layout of [1, 2, 3, 4]) for (const prefix of ["", "Action: ", "<tool_", '{"a":"', "content='"]) measure(layout, prefix, unit, "!");
  for (const between of [" ", "*", "_", "\t"]) for (const word of ["a", "Action Input"]) measure(0, `Action:${between.repeat(20_000)}${word}`, between, "x");
  if (process.env.SHOW_EVIDENCE_COUNTS) console.log("slowest text", slowest.ms.toFixed(0), slowest.text);
}, 300_000);

test("requests nested in the arguments of others are read once", () => {
  let nested: object = { amount: 1 };
  for (let depth = 0; depth < 60; depth++) nested = depth % 2 ? { type: "tool_call", name: "run", arguments: nested } : { tool_calls: [{ function: { name: "run", arguments: nested } }] };
  let text = "Done.";
  for (let depth = 0; depth < 12; depth++) text = JSON.stringify({ a: text });
  for (const value of [JSON.stringify(nested), text]) {
    const started = performance.now();
    snapshotRun({ id: "run" }, [root, span("model", "LLM_GENERATION", JSON.stringify(layouts[0](value)))]);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  }
});

test("deeply nested replies are given up on, not followed until the stack ends", () => {
  const deep = (open: string, close: string) => { const count = Math.floor(EVALUATION_LIMITS.MAX_PAYLOAD_BYTES / (JSON.stringify(open).length + close.length)) - 100; return open.repeat(count) + "1" + close.repeat(count); };
  for (const text of [deep("[", "]"), deep('{"a":', "}"), deep('{"content":', "}"), deep('{"message":', "}"), deep('{"content":[', "]}"), deep('[{"parts":[', "]}]"), deep('{"tool_calls":[', "]}")]) for (const layout of layouts.slice(0, 4)) {
    const attributes = JSON.stringify(layout(text)), started = performance.now();
    if (Buffer.byteLength(attributes) > EVALUATION_LIMITS.MAX_PAYLOAD_BYTES) continue;
    expect(snapshotRun({ id: "run" }, [root, span("model", "LLM_GENERATION", attributes)]).toolsComplete).toBe(false);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  }
});

test("a trace with thousands of paired spans is read in linear time", () => {
  const spans = (count: number, make: (index: number) => [string, string | null, object][]) => [root, ...Array.from({ length: count }, (_, index) => make(index)).flat().map(([id, parent, attributes]) => ({ ...span(id, "LLM_GENERATION", JSON.stringify(attributes)), parent_span_id: parent ?? "root" }))];
  const reply = { response_data: '{"message":{"role":"assistant","content":"Done."}}', duration: 1 }, request = { "gen_ai.operation.name": "chat", request_data: '{"model":"gpt","stream":true}', events: JSON.stringify([{ "event.name": "gen_ai.user.message", role: "user", content: "a".repeat(4_000) }]) };
  const event = { "gen_ai.request.model": "gemini", "gcp.vertex.agent.event_id": "e-1" }, response = { "gcp.vertex.agent.llm_response": '{"content":{"role":"model","parts":[{"text":"Done."}]}}' };
  const equal = spans(2_400, index => [[`q${index}`, null, request], [`r${index}`, null, { ...request, ...reply }]]);
  const below = [...spans(1, () => [["outer", null, { ...event, ...response }]]), ...spans(4_800, index => [[`i${index}`, "outer", { ...event, "gen_ai.operation.name": "generate_content" }]]).slice(1)];
  for (const [trace, complete] of [[equal, true], [below, false]] as const) {
    const started = performance.now(), captured = snapshotRun({ id: "run" }, trace);
    expect(captured.toolsComplete).toBe(complete);
    expect(performance.now() - started).toBeLessThan(5 * LIMIT_MS);
  }
});

test("names that spans print are not compared with every recorded tool again and again", () => {
  const printed = (from: number) => JSON.stringify({ log: Array.from({ length: 600 }, (_, index) => `Log(function='load_item_${from * 600 + index}', level='info')`) });
  const trace = [root, ...Array.from({ length: 200 }, (_, index) => span(`tool ${index}`, "TOOL_CALL", JSON.stringify({ "gen_ai.tool.name": `load_item_${index}` }))), ...Array.from({ length: 200 }, (_, index) => span(`step ${index}`, "INTERNAL", JSON.stringify({ output: printed(index % 100) })))];
  const started = performance.now(), captured = snapshotRun({ id: "run" }, trace);
  expect(captured.toolsComplete).toBe(false);
  expect(performance.now() - started).toBeLessThan(8 * LIMIT_MS);
});

test("a long run whose calls have no ids is matched in linear time", () => {
  const call = (index: number) => ({ type: "tool_call", name: `tool_${index % 8}`, arguments: {} });
  const steps = Array.from({ length: 2_400 }, (_, index) => [
    span(`model ${index}`, "LLM_GENERATION", JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [call(index)] }]),
      "gen_ai.input.messages": JSON.stringify([{ role: "user", content: "Hello" }, ...[3, 2, 1].map(back => ({ role: "assistant", parts: [call(index + 8 - back)] }))]) })),
    span(`tool ${index}`, "TOOL_CALL", JSON.stringify({ "gen_ai.tool.name": `tool_${index % 8}` })),
  ]).flat();
  const started = performance.now();
  snapshotRun({ id: "run" }, [root, ...steps]);
  expect(performance.now() - started).toBeLessThan(3 * LIMIT_MS);
});
