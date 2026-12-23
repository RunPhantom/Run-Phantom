#!/usr/bin/env bun
/**
 * Fill a running daemon with a long synthetic history, to measure how Run
 * Phantom behaves after months of daily use. The same options always produce
 * the same runs. Point it at a daemon with its own RUNPHANTOM_DB_PATH, because
 * the runs are written like any other captured trace.
 *
 *   RUNPHANTOM_URL=http://127.0.0.1:6047 bun scripts/seed-history.ts --runs 10000
 *
 * --runs N          ordinary runs of 3 to 17 steps, one in a hundred with long text (default 1000)
 * --big-run N       one more run with N steps (default 0)
 * --long-text N     one more run whose three steps hold N characters each way (default 0)
 * --days N          how far back the history reaches (default 180)
 * --end ISO         when the history ends (default: the current hour)
 * --seed N          changes the generated content (default 1)
 * --batch N         runs per request (default 20)
 */
import { parseArgs } from "node:util";

const { values: options } = parseArgs({ options: {
  runs: { type: "string", default: "1000" }, "big-run": { type: "string", default: "0" }, "long-text": { type: "string", default: "0" },
  days: { type: "string", default: "180" }, end: { type: "string" }, seed: { type: "string", default: "1" }, batch: { type: "string", default: "20" },
} });
const count = (key: "runs" | "big-run" | "long-text" | "days" | "seed" | "batch") => {
  const value = Number(options[key]);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${key} must be a whole number`);
  return value;
};
const HOUR = 3_600_000;
const baseUrl = process.env.RUNPHANTOM_URL ?? "http://127.0.0.1:5947";
const seed = count("seed"), total = count("runs"), batchSize = Math.max(1, count("batch"));
const end = options.end ? Date.parse(options.end) : Math.floor(Date.now() / HOUR) * HOUR;
if (!Number.isFinite(end)) throw new Error("--end must be an ISO date");
const start = end - count("days") * 24 * HOUR;

/** Mulberry32: one independent stream per run, so a run does not depend on how many came before it. */
function random(stream: number): () => number {
  let state = (Math.imul(seed, 0x9e3779b1) ^ Math.imul(stream + 1, 0x85ebca6b)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const AGENTS = ["support-agent", "code-reviewer", "research-assistant", "release-notes", "data-cleaner", "travel-planner"];
const MODELS = [["gpt-4.1-mini", "openai"], ["gpt-4.1", "openai"], ["claude-sonnet-4-5", "anthropic"], ["gemini-2.5-flash", "google"]] as const;
const TOOLS = ["read_file", "search_orders", "run_tests", "fetch_page", "write_file", "lookup_customer"];
const WORDS = "order customer refund branch review summary invoice ticket deploy schema latency retry index search result update confirm address policy region account window report cache token limit draft source change".split(" ");

function text(next: () => number, characters: number): string {
  let out = "";
  while (out.length < characters) out += `${WORDS[Math.floor(next() * WORDS.length)]} `;
  return out.slice(0, characters).trimEnd();
}

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } };
const string = (key: string, value: string): Attribute => ({ key, value: { stringValue: value } });
const integer = (key: string, value: number): Attribute => ({ key, value: { intValue: String(value) } });
const nanoseconds = (ms: number) => `${Math.round(ms)}000000`;

interface Shape { stream: number; startedAt: number; steps: number; characters: number }

function traceSpans({ stream, startedAt, steps, characters }: Shape) {
  const next = random(stream);
  const hex = (value: number, width: number) => value.toString(16).padStart(width, "0");
  const traceId = `${hex(seed, 8)}${hex(stream + 1, 24)}`;
  const spanId = (index: number) => `${hex(stream + 1, 8)}${hex(index + 1, 8)}`;
  const agent = AGENTS[Math.floor(next() * AGENTS.length)];
  const [model, provider] = MODELS[Math.floor(next() * MODELS.length)];
  const question = `Please handle request ${stream}: ${text(next, 80)}`;
  const failedRun = next() < 0.08;
  const identity = [string("gen_ai.agent.name", agent), string("ai.telemetry.metadata.runphantom.userId", `user-${stream % 40}`),
    string("ai.telemetry.metadata.runphantom.convoId", `conversation-${Math.floor(stream / 4)}`)];
  const children = [];
  let clock = startedAt + 5;
  for (let index = 1; index < steps; index++) {
    const length = 80 + Math.floor(next() * (index % 2 ? 2_400 : 700));
    const failed = index % 2 === 0 && next() < (failedRun ? 0.5 : 0.02);
    clock += length;
    children.push({
      traceId, spanId: spanId(index), parentSpanId: spanId(0), kind: 1,
      startTimeUnixNano: nanoseconds(clock - length), endTimeUnixNano: nanoseconds(clock), status: { code: failed ? 2 : 1 },
      ...(index % 2 ? { name: "model call", attributes: [
        string("ai.operationId", "ai.generateText"), string("ai.model.id", model), string("ai.model.provider", provider),
        string("ai.prompt", JSON.stringify({ messages: [{ role: "system", content: `You are ${agent}.` }, { role: "user", content: question }, { role: "assistant", content: text(next, characters) }] })),
        string("ai.response.text", text(next, characters / 2)),
        integer("ai.usage.inputTokens", 200 + Math.floor(next() * 6_000)), integer("ai.usage.outputTokens", 20 + Math.floor(next() * 900)),
      ] } : { name: TOOLS[Math.floor(next() * TOOLS.length)], attributes: [
        string("ai.operationId", "ai.toolCall"), string("ai.toolCall.name", TOOLS[stream % TOOLS.length]),
        string("ai.toolCall.args", JSON.stringify({ query: text(next, 60), page: index })), string("ai.toolCall.result", text(next, characters)),
        ...(failed ? [string("error.message", `Upstream request ${stream} timed out.`)] : []),
      ] }),
    });
  }
  return [{ traceId, spanId: spanId(0), name: agent, kind: 1, startTimeUnixNano: nanoseconds(startedAt), endTimeUnixNano: nanoseconds(clock + 5), status: { code: failedRun ? 2 : 1 },
    attributes: [...identity, string("gen_ai.operation.name", "invoke_agent"), string("traceloop.entity.input", question), string("traceloop.entity.output", text(next, 300))] }, ...children];
}

async function send(spans: readonly object[]): Promise<void> {
  const response = await fetch(`${baseUrl}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ resourceSpans: [{ resource: { attributes: [string("service.name", "synthetic-history")] }, scopeSpans: [{ spans }] }] }) });
  if (!response.ok) throw new Error(`The daemon refused a batch: ${response.status} ${await response.text()}`);
}

const began = performance.now();
let spanCount = 0;
for (let first = 0; first < total; first += batchSize) {
  const spans = [];
  for (let stream = first; stream < Math.min(total, first + batchSize); stream++) {
    const next = random(stream ^ 0x5bd1e995);
    spans.push(...traceSpans({ stream, startedAt: start + Math.floor(((stream + next()) / total) * (end - start - HOUR)), steps: 3 + Math.floor(next() * 15), characters: next() < 0.01 ? 60_000 : 200 + Math.floor(next() * 1_200) }));
  }
  await send(spans);
  spanCount += spans.length;
}
const extras: Shape[] = [];
if (count("big-run")) extras.push({ stream: total, startedAt: end - HOUR / 2, steps: count("big-run"), characters: 600 });
if (count("long-text")) extras.push({ stream: total + 1, startedAt: end - HOUR / 4, steps: 4, characters: count("long-text") });
for (const shape of extras) {
  const spans = traceSpans(shape);
  for (let first = 0; first < spans.length; first += 500) await send(spans.slice(first, first + 500));
  spanCount += spans.length;
  console.log(`${shape.steps} steps of about ${shape.characters} characters: run ${spans[0].traceId}`);
}
const seconds = (performance.now() - began) / 1_000;
console.log(`${total + extras.length} runs and ${spanCount} steps in ${seconds.toFixed(1)} s (${Math.round(spanCount / seconds)} steps/s)`);
