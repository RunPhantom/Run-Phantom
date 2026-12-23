import { expect, test } from "bun:test";
import path from "node:path";
import { EVALUATION_LIMITS } from "../src/evaluations/protocol";
import { snapshotRun } from "../src/evaluations/snapshot";
import { layouts, root, span, type Slowest } from "./fixtures/response-speed-texts";
import { startShares, wholeWork } from "./helpers/shared-work";

/**
 * A snapshot is built on the thread that serves every request, so a reply that is slow to read stops the daemon. A run of
 * 8,000 spaces after `Action:` once took a minute. Every text here has the largest size that a span can store.
 */

/** The reader is linear. Even on a busy machine it needs a small part of this, and a quadratic one needs far more. */
const LIMIT_MS = 1000;
test("no text of the largest stored size is slow to read", async () => {
  const readers = startShares<"slowest", Slowest>(path.join(import.meta.dir, "fixtures/response-speed-texts.ts"));
  try {
    const shares = await readers.ask("slowest");
    expect(wholeWork(shares)).toBeGreaterThan(4_000);
    if (process.env.SHOW_EVIDENCE_COUNTS) for (const { slowest } of shares) console.log("slowest text", slowest.ms.toFixed(0), slowest.text);
    for (const { slowest } of shares) expect(slowest.ms, slowest.text).toBeLessThan(LIMIT_MS);
  } finally { await readers.stop(); }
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
