import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { countedLlmSpans } from "../app/src/utils/counted-calls";
import type { Span } from "../app/src/utils/types";
import { clearAll, closeDb, getDbPath, getDrizzleDb } from "../src/db";
import type { Rule } from "../src/evaluations/protocol";
import { aggregateCostAnalytics } from "../src/pricing/analytics";
import { clearRunFactsCache, readRunWindow } from "../src/stats/run-facts";
import { libraryRun, START, storedSpans, TRACE, verdict, type LibraryStep } from "./fixtures/library-trace";

let directory: string, oldDb: string | undefined;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-repeated-calls-")); oldDb = process.env.RUNPHANTOM_DB_PATH; closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "calls.db"); getDrizzleDb();
});
beforeEach(() => { clearAll(); clearRunFactsCache(); });
afterAll(() => {
  closeDb();
  if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldDb;
  rmSync(directory, { recursive: true, force: true });
});

/** Model calls, input and output tokens in the run list, on the Cost page and on the page of the run. */
function counts(steps: readonly LibraryStep[]) {
  const db = getDrizzleDb().$client, spans = storedSpans(steps);
  clearAll(); clearRunFactsCache();
  db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,1)").run(TRACE, "shop");
  for (const span of spans) db.query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,duration_ms,model,provider,input_tokens,output_tokens,attributes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(TRACE, span.id, span.parent_span_id ?? null, span.name, span.span_type, "OK", span.start_time_ms ?? null, span.end_time_ms ?? null, 1, span.model ?? null, span.provider ?? null, span.input_tokens ?? null, span.output_tokens ?? null, span.attributes);
  const { facts } = readRunWindow(db, getDbPath(), "1 = 1", [])[0];
  const page = countedLlmSpans(spans as unknown as Span[]), sum = (key: "input_tokens" | "output_tokens") => page.reduce((total, span) => total + (span[key] ?? 0), 0);
  const { tokens } = aggregateCostAnalytics(spans.map(span => ({ projectId: "local", runId: TRACE, id: span.id, parentSpanId: span.parent_span_id ?? null, kind: span.span_type, startedAt: span.start_time_ms ?? null, endedAt: span.end_time_ms ?? null, model: span.model ?? null, provider: span.provider ?? null,
    inputTokens: span.input_tokens ?? null, outputTokens: span.output_tokens ?? null, attributes: span.attributes })), { from: START - 1000, to: START + 1_000_000, bucket: "day", estimateMode: "list-prices", rates: [] });
  return { list: [facts.llmCalls, facts.inputTokens, facts.outputTokens], cost: [tokens.input.eligibleCount, tokens.input.completeTotal, tokens.output.completeTotal], page: [page.length, sum("input_tokens"), sum("output_tokens")] };
}
const everywhere = (...values: number[]) => ({ list: values, cost: values, page: values });
const atMost = (max: number): Rule => ({ kind: "limit", measure: "modelCalls", max }), tokens = (max: number): Rule => ({ kind: "budget", metric: "totalTokens", max });

describe("one model call that the SDK and the tracing library both record", () => {
  const root: LibraryStep = { id: 1, name: "invoke_agent shop", at: 0, end: 200, scope: "my.agent", values: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "shop", "input.value": "Hi", "output.value": "Hello." } };
  const answer = [{ role: "assistant", parts: [{ type: "text", content: "Hello." }], finish_reason: "stop" }];
  const call = (id: number, at: number, scope: string, response: string, more: object = {}, output = 34): LibraryStep => ({ id, parent: 1, name: scope.startsWith("com.") ? "anthropic.messages.create" : "anthropic.chat", at, end: at + 60, scope,
    values: { "gen_ai.provider.name": "anthropic", "gen_ai.operation.name": "chat", "gen_ai.response.model": "claude-haiku-4-5", "gen_ai.response.id": response, "gen_ai.usage.input_tokens": 200, "gen_ai.usage.output_tokens": output, ...more } });
  const LIBRARY = "opentelemetry.instrumentation.anthropic", SDK = "com.anthropic.sdk.python", ONE = "msg_0044be2e18024d96b9c5c7576e546015", TWO = "msg_92e7bf95b5574950b4f6c9ca3c39ec64";
  const both = (response: string, at: number, id: number, output?: number) => [call(id, at, LIBRARY, response, { "gen_ai.output.messages": answer }, output), call(id + 1, at + 1, SDK, response, { "anthropic.message.stop_reason": "end_turn" })];
  const run = [root, ...both(ONE, 1, 2), ...both(TWO, 100, 4)];
  test("counts once in every place", () => {
    expect(counts(run)).toEqual(everywhere(2, 400, 68));
    expect(libraryRun(run)).toMatchObject({ modelCalls: 2, metrics: { inputTokens: 400, outputTokens: 68, totalTokens: 468 }, models: [{ requests: 2 }] });
    expect([atMost(2), atMost(1), tokens(468), tokens(467)].map(rule => verdict(rule, run))).toEqual(["pass", "fail", "pass", "fail"]);
  });
  test("counts with the higher number if the two differ", () => expect(counts([root, ...both(ONE, 1, 2, 35)])).toEqual(everywhere(1, 200, 35)));
  test("counts with the higher input and the higher output, whichever record has them", () => {
    const run = [root, call(2, 1, LIBRARY, ONE, { "gen_ai.usage.input_tokens": 1000 }, 0), call(3, 2, SDK, ONE, { "gen_ai.usage.input_tokens": 500 }, 501)];
    expect(counts(run)).toEqual(everywhere(1, 1000, 501));
    expect(libraryRun(run)).toMatchObject({ metrics: { inputTokens: 1000, outputTokens: 501, totalTokens: 1501 } });
  });
  test("keeps the same record in any order, and the one that states a cost", () => {
    const run = (cost: object) => [call(2, 1, LIBRARY, ONE, { "gen_ai.response.model": "claude-a" }), { ...call(3, 1, SDK, ONE, { "gen_ai.response.model": "claude-b", ...cost }, 33) }].map(step => ({ ...step, end: 60 }));
    const same = run({}).map(step => ({ ...step, values: { ...step.values, "gen_ai.usage.output_tokens": 34 } }));
    for (const calls of [same, [...same].reverse()]) expect(libraryRun([root, ...calls]).models).toMatchObject([{ model: "claude-a" }]);
    expect(libraryRun([root, ...run({ "gen_ai.usage.cost": 5 })]).metrics).toMatchObject({ outputTokens: 34, costUsd: 5 });
  });
  test("counts once if one of them states the ID only inside its response", () => {
    const { "gen_ai.response.id": _, ...values } = call(3, 2, SDK, ONE).values;
    expect(counts([root, call(2, 1, LIBRARY, ONE), { ...call(3, 2, SDK, ONE), values: { ...values, "output.value": `{"id":"${ONE}","content":[]}` } }])).toEqual(everywhere(1, 200, 34));
  });
  test.each<[string, LibraryStep[]]>([
    ["one after the other", [call(2, 1, LIBRARY, ONE), call(3, 100, SDK, ONE)]],
    ["from the same library", [call(2, 1, SDK, ONE), call(3, 2, SDK, ONE)]],
    ["with a short ID of a local server", [call(2, 1, LIBRARY, "chatcmpl-123"), call(3, 2, SDK, "chatcmpl-123")]],
    ["with two IDs", [call(2, 1, LIBRARY, ONE), call(3, 2, SDK, TWO)]],
    ["in two places of the trace", [call(2, 1, LIBRARY, ONE), { id: 8, parent: 1, name: "other", at: 0, end: 90, scope: "my.agent", values: {} }, { ...call(3, 2, SDK, ONE), parent: 8 }]],
  ])("two calls %s both count", (_, calls) => {
    expect(counts([root, ...calls])).toEqual(everywhere(2, 400, 68));
    expect(libraryRun([root, ...calls]).metrics.totalTokens).toBe(468);
  });
  test("a client call inside the call of LangChain is one call", () => {
    const id = "chatcmpl-5ed63c33660246caad1bb48792302ecb", used = { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.token_count.prompt": 200, "llm.token_count.completion": 20, "llm.token_count.total": 220 };
    const steps = (inner: string): LibraryStep[] => [root, { id: 2, parent: 1, name: "ChatOpenAI", at: 1, end: 64, scope: "openinference.instrumentation.langchain", values: { ...used, "output.value": `{"generations": [[{"text": "Hello.", "message": {"kwargs": {"response_metadata": {"id": "${id}", "finish_reason": "stop"}}}}]]}` } },
      { id: 3, parent: 2, name: "ChatCompletion", at: 3, end: 63, scope: "openinference.instrumentation.openai", values: { ...used, "output.value": `{"id":"${inner}","choices":[]}` } }];
    expect(libraryRun(steps(id))).toMatchObject({ modelCalls: 1, metrics: { totalTokens: 220 } });
    expect(libraryRun(steps("chatcmpl-0000000000000000000000000000000a"))).toMatchObject({ modelCalls: null, metrics: { totalTokens: null } });
  });
});

describe("the sums that the AI SDK writes around its steps", () => {
  const step = (id: number, parent: number | undefined, operation: string, at: number, end: number, input: number, output: number, more: object = {}): LibraryStep => ({ id, parent, name: operation, at, end, scope: "ai",
    values: { "ai.operationId": operation, "ai.model.provider": "openai.chat", "ai.model.id": "gpt-4o-mini", "ai.usage.inputTokens": input, "ai.usage.outputTokens": output, ...more } });
  const tool = (id: number, parent: number, name: string, at: number, end: number): LibraryStep => ({ id, parent, name: "ai.toolCall", at, end, scope: "ai", values: { "ai.operationId": "ai.toolCall", "ai.toolCall.name": name, "ai.toolCall.args": "{}", "ai.toolCall.result": "{}" } });
  const outer = "ai.generateText", inner = "ai.generateText.doGenerate";
  const run = [step(1, undefined, outer, 0, 249, 437, 50), step(2, 1, inner, 4, 194, 200, 27), tool(3, 2, "delegate_refund", 80, 193), step(4, 3, outer, 81, 193, 437, 50),
    step(5, 4, inner, 81, 137, 200, 27), tool(6, 5, "issue_refund", 136, 137), step(7, 4, inner, 139, 193, 237, 23), step(8, 1, inner, 196, 249, 237, 23)];
  test("are replaced by the steps, also those of a sub-agent that a tool started", () => expect(counts(run)).toEqual(everywhere(4, 874, 100)));
  test("hold the call of the client library inside a step", () => {
    const client = (more: object): LibraryStep => ({ id: 3, parent: 2, name: "ChatCompletion", at: 5, end: 90, scope: "openinference.instrumentation.openai", values: { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini", "llm.token_count.prompt": 200, "llm.token_count.completion": 20, ...more } });
    const ID = "chatcmpl-de424d1a751d4d758878bcc72097cabf", steps = [step(1, undefined, outer, 0, 100, 200, 20, { "ai.response.id": ID }), step(2, 1, inner, 1, 99, 200, 20, { "ai.response.id": ID })];
    for (const more of [{}, { "output.value": `{"id":"${ID}","choices":[]}` }]) expect(counts([...steps, client(more)])).toEqual(everywhere(1, 200, 20));
  });
  test("stay if a step is missing or a cost is stated on them", () => {
    expect(counts([run[0], run[1]])).toEqual(everywhere(1, 437, 50));
    expect(counts([step(1, undefined, outer, 0, 249, 437, 50, { "ai.usage.cost": 1 }), run[1], run[7]])).toEqual(everywhere(1, 437, 50));
  });
  test("a model call inside one of another library still counts once", () => {
    const plain = (id: number, parent: number | undefined, input: number): LibraryStep => ({ id, parent, name: "chat", at: id, end: 90, scope: "my.agent", values: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.usage.input_tokens": input, "gen_ai.usage.output_tokens": 5 } });
    expect(counts([plain(1, undefined, 40), plain(2, 1, 40)])).toEqual(everywhere(1, 40, 5));
  });
});
