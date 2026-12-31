import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDbPath, getDrizzleDb } from "../src/db";
import { aggregateCostAnalytics, type AnalyticsSpan } from "../src/pricing/analytics";
import { clearRunFactsCache, clip, firstSentence, readRunWindow, RUN_FACT_LIMITS } from "../src/stats/run-facts";
import { RUN_STATUSES, runOutcome } from "../src/run-status";
import { seedMetricsRuns } from "./fixtures/metrics-seed";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";
import { getRunCostRows, summarizeRunCost } from "../app/src/utils/costs";
import { runQuestion } from "../app/src/utils/helpers";
import type { Span } from "../app/src/utils/types";

let directory: string;
let oldDb: string | undefined;

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-run-facts-"));
  oldDb = process.env.RUNPHANTOM_DB_PATH;
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "facts.db");
  skipDiskFlushes(getDrizzleDb().$client);
});
beforeEach(() => { clearAll(); clearRunFactsCache(); });
afterAll(() => {
  closeDb();
  if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldDb;
  rmSync(directory, { recursive: true, force: true });
});

const db = () => getDrizzleDb().$client;
const rows = (client = db()) => readRunWindow(client, getDbPath(), "1 = 1", []);
const facts = (id: string) => rows().find(row => row.id === id)!.facts;
function span(runId: string, id: string, options: { parent?: string; type?: string; status?: string; attributes?: string | null; model?: string; provider?: string | null; input?: number; output?: number; payload?: string; start?: number } = {}) {
  const start = options.start ?? 10;
  db().query(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,duration_ms,model,provider,input_tokens,output_tokens,attributes,input_payload)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, id, options.parent ?? null, id, options.type ?? "LLM_GENERATION", options.status ?? "OK", start, start + 10, 10,
    options.model ?? null, options.provider !== undefined ? options.provider : options.model ? "openai" : null, options.input ?? null, options.output ?? null, options.attributes ?? null, options.payload ?? null);
}
const run = (id: string) => db().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,1)").run(id, id);

describe("run list status", () => {
  test("projects the shared deriveRunStatus onto the run-list buckets", () => {
    expect(RUN_STATUSES.map(status => [status, runOutcome(status)])).toEqual([
      ["live", "running"], ["quiet", "running"], ["complete", "completed"], ["completed_with_errors", "completed_with_errors"],
      ["failed", "failed"], ["cancelled", "cancelled"], ["interrupted", "interrupted"], ["unknown", "unknown"],
    ]);
  });
});

describe("run cost and tokens agree with the Cost page aggregation", () => {
  function projection(startedAt: number): AnalyticsSpan[] {
    return (db().query("SELECT run_id, id, parent_span_id, span_type, model, provider, input_tokens, output_tokens, attributes FROM spans").all() as Array<Record<string, unknown>>)
      .map(row => ({ projectId: row.run_id as string, runId: row.run_id as string, id: row.id as string, parentSpanId: row.parent_span_id as string | null, kind: row.span_type as string | null,
        startedAt, model: row.model as string | null, provider: row.provider as string | null, inputTokens: row.input_tokens as number | null, outputTokens: row.output_tokens as number | null,
        attributes: row.attributes as string | null }));
  }
  function seedEdgeCases() {
    run("edge-orphan"); span("edge-orphan", "root", { type: "AGENT_ROOT" }); span("edge-orphan", "llm", { parent: "missing", model: "gpt-4o-mini-2024-07-18", input: 5, output: 6 });
    run("edge-crashed"); span("edge-crashed", "first", { parent: "never-ended", model: "gpt-4o-mini-2024-07-18", input: 5, output: 6 });
    span("edge-crashed", "second", { parent: "never-ended", model: "gpt-4o-mini-2024-07-18", input: 7, output: 8, start: 30 });
    span("edge-crashed", "inner", { parent: "second", model: "gpt-4o-mini-2024-07-18", input: 7, output: 8, start: 31 });
    run("edge-empty-parent"); span("edge-empty-parent", "root", { type: "AGENT_ROOT", parent: "" }); span("edge-empty-parent", "llm", { parent: "missing", model: "gpt-4o-mini-2024-07-18", input: 5, output: 6 });
    run("edge-dupe"); span("edge-dupe", "root", { type: "AGENT_ROOT" }); span("edge-dupe", "llm", { parent: "root", model: "gpt-4o-mini-2024-07-18", input: 5, output: 6, attributes: '{"gen_ai.usage.input_tokens":5,"gen_ai.usage.input_tokens":7}' });
    run("edge-nested"); span("edge-nested", "root", { type: "AGENT_ROOT" }); span("edge-nested", "outer", { parent: "root", model: "gemini-2.5-flash", provider: "google", input: 40, output: 4 });
    span("edge-nested", "inner", { parent: "outer", model: "gemini-2.5-flash", provider: "google", input: 30, output: 3 });
    run("edge-columns"); span("edge-columns", "root", { type: "AGENT_ROOT" }); span("edge-columns", "llm", { parent: "root", model: "gemini-2.5-flash", input: 11, output: 12 });
    run("edge-request"); span("edge-request", "root", { type: "AGENT_ROOT" });
    span("edge-request", "llm", { parent: "root", model: "gemini-flash-house", provider: "google", input: 1_000, output: 1_000,
      attributes: JSON.stringify({ "gen_ai.request.model": "gemini-2.5-flash-lite", "gen_ai.response.model": "gemini-flash-house" }) });
    run("edge-conflict"); span("edge-conflict", "root", { type: "AGENT_ROOT" });
    span("edge-conflict", "llm", { parent: "root", model: "claude-haiku-4-5-20251001", provider: "anthropic", input: 1_000, output: 1_000, attributes: JSON.stringify({ "gen_ai.system": "aws.bedrock" }) });
    run("edge-bedrock"); span("edge-bedrock", "root", { type: "AGENT_ROOT" });
    span("edge-bedrock", "llm", { parent: "root", model: "claude-haiku-4-5-20251001", provider: null, input: 1_000, output: 1_000, attributes: JSON.stringify({ "gen_ai.system": "aws.bedrock" }) });
    run("edge-azure"); span("edge-azure", "root", { type: "AGENT_ROOT" });
    span("edge-azure", "llm", { parent: "root", model: "gpt-5-nano", provider: null, input: 1_000, output: 1_000, attributes: JSON.stringify({ "gen_ai.system": "azure.ai.openai" }) });
  }

  test("a prompt longer than the attribute limit keeps the call's tokens and cost", () => {
    const attributes = (prompt: string) => JSON.stringify({ "ai.prompt": prompt, "gen_ai.response.model": "gpt-4o-mini-2024-07-18", "gen_ai.usage.input_tokens": 41_000, "gen_ai.usage.output_tokens": 900,
      "gen_ai.usage.cache_read.input_tokens": 40_000, "runphantom.usage.input_includes_cache": true, "ai.response.msToFirstChunk": 412.3456789999999 });
    for (const [id, length] of [["prompt-short", 10], ["prompt-long", 70_000], ["prompt-huge", 900_000]] as const) {
      run(id); span(id, "llm", { model: "gpt-4o-mini-2024-07-18", input: 41_000, output: 900, attributes: attributes("p".repeat(length)) });
    }
    const short = facts("prompt-short");
    expect(short).toMatchObject({ inputTokens: 41_000, outputTokens: 900, costSource: "estimated", tokenUnknownCalls: 0, costUnknownCalls: 0 });
    expect(facts("prompt-long").generations).toEqual(short.generations);
    expect(facts("prompt-huge").generations).toEqual(short.generations);
  });

  test("per-run totals match aggregateCostAnalytics with the bundled list prices", () => {
    const now = Date.UTC(2026, 10, 20);
    seedMetricsRuns(db(), { runs: 300, now, seed: 11 });
    seedEdgeCases();
    const reference = aggregateCostAnalytics(projection(now - 86_400_000), { from: now - 31 * 86_400_000, to: now, bucket: "day", estimateMode: "list-prices", rates: [] });
    const byRun = new Map(reference.byProject.map(group => [group.identity!, group]));
    let compared = 0, estimatedCalls = 0;
    for (const row of rows()) {
      const expected = byRun.get(row.id);
      const generations = row.facts.generations;
      if (!expected) { expect(generations).toEqual([]); continue; }
      const sum = (values: Array<number | null>) => values.filter((value): value is number => value !== null).reduce((total, value) => total + value, 0);
      expect(generations.length).toBe(expected.tokens.input.eligibleCount);
      expect(generations.filter(item => item.inputTokens !== null).length).toBe(expected.tokens.input.knownCount);
      expect(sum(generations.map(item => item.inputTokens))).toBe(expected.tokens.input.knownSum ?? 0);
      expect(sum(generations.map(item => item.outputTokens))).toBe(expected.tokens.output.knownSum ?? 0);
      const reported = generations.filter(item => item.costSource === "reported");
      expect(reported.length).toBe(expected.reportedUsd.knownCount);
      expect(sum(reported.map(item => item.costUsd))).toBeCloseTo(expected.reportedUsd.knownSum ?? 0, 12);
      if (!reported.length) {
        const estimated = generations.filter(item => item.costSource === "estimated");
        estimatedCalls += estimated.length;
        expect(estimated.length).toBe(expected.estimatedUsd.knownCount);
        expect(sum(estimated.map(item => item.costUsd))).toBeCloseTo(expected.estimatedUsd.knownSum ?? 0, 12);
      }
      compared++;
    }
    expect(compared).toBe(310);
    expect(estimatedCalls).toBeGreaterThan(400);
    expect(reference.population.nestedExcluded).toBe(2);
    expect(facts("edge-orphan")).toMatchObject({ inputTokens: null, costUsd: null, costSource: "unknown" });
    expect(facts("edge-empty-parent")).toMatchObject({ inputTokens: null, costSource: "unknown" });
    expect(facts("edge-crashed")).toMatchObject({ finished: 0, llmCalls: 2, inputTokens: 12, outputTokens: 14, costSource: "estimated", tokenUnknownCalls: 0, costUnknownCalls: 0 });
    expect(facts("edge-crashed").costUsd).toBeCloseTo(12 * 0.15 / 1e6 + 14 * 0.6 / 1e6, 15);
    expect(facts("edge-dupe")).toMatchObject({ inputTokens: null, outputTokens: null, costSource: "unknown" });
    expect(facts("edge-nested")).toMatchObject({ inputTokens: 40, outputTokens: 4, costSource: "estimated" });
    expect(facts("edge-nested").costUsd).toBeCloseTo(40 * 0.3 / 1e6 + 4 * 2.5 / 1e6, 15);
    // gemini-2.5-flash reported by a span whose provider column says openai is not a first-party Google call.
    expect(facts("edge-columns")).toMatchObject({ inputTokens: 11, costUsd: null, costSource: "unknown" });
    // An unpriced response model falls back to the priced request model on both surfaces: 1,000 × $0.10 + 1,000 × $0.40 per million.
    expect(facts("edge-request")).toMatchObject({ costSource: "estimated", costUnknownCalls: 0 });
    expect(facts("edge-request").costUsd).toBeCloseTo(0.0005, 15);
    expect(byRun.get("edge-request")!.estimatedUsd).toMatchObject({ knownCount: 1, unavailableCount: 0 });
    // A provider column that disagrees with gen_ai.system, or a cloud vendor named only in the attributes, is not a first-party call.
    for (const id of ["edge-conflict", "edge-bedrock", "edge-azure"]) {
      expect({ id, ...facts(id) }).toMatchObject({ id, inputTokens: 1_000, costUsd: null, costSource: "unknown", costUnknownCalls: 1 });
      expect({ id, ...byRun.get(id)!.estimatedUsd }).toMatchObject({ id, knownCount: 0, unavailableCount: 1 });
    }
  });
});

describe("run cost estimates", () => {
  const usd = (id: string) => facts(id).generations.map(item => [item.costSource, item.costUsd === null ? null : Math.round(item.costUsd * 1e12) / 1e12]);

  test("prices dated ids, cached input and the requested model with exact list prices", () => {
    run("priced"); span("priced", "root", { type: "AGENT_ROOT" });
    span("priced", "nano", { parent: "root", start: 11, model: "gpt-5-nano-2025-08-07", input: 1_000_000, output: 1_000_000 });
    span("priced", "haiku", { parent: "root", start: 12, model: "claude-haiku-4-5-20251001", provider: "anthropic", input: 2_000, output: 300 });
    span("priced", "cached", { parent: "root", start: 13, model: "gpt-4.1-mini", input: 10_000, output: 1_000,
      attributes: JSON.stringify({ "gen_ai.usage.cache_read.input_tokens": 4_000, "runphantom.usage.input_includes_cache": true }) });
    span("priced", "request", { parent: "root", start: 14, model: "gemini-flash-house", provider: "google", input: 1_000, output: 1_000,
      attributes: JSON.stringify({ "gen_ai.request.model": "gemini-2.5-flash-lite", "gen_ai.response.model": "gemini-flash-house" }) });
    expect(usd("priced")).toEqual([
      ["estimated", 0.45],
      ["estimated", 0.0035],
      // 6,000 fresh × $0.40 + 4,000 cached × $0.10 + 1,000 × $1.60 per million.
      ["estimated", 0.0044],
      ["estimated", 0.0005],
    ]);
    expect(facts("priced")).toMatchObject({ costSource: "estimated", costUnknownCalls: 0 });
    expect(facts("priced").costUsd).toBeCloseTo(0.4584, 15);
  });

  test("reported cost wins, an invalid one stays unknown, and an ended price is not applied", () => {
    run("rules"); span("rules", "root", { type: "AGENT_ROOT" });
    span("rules", "reported", { parent: "root", start: 11, model: "gpt-5-nano", input: 1_000, output: 1_000, attributes: JSON.stringify({ "gen_ai.usage.cost_usd": 0.25 }) });
    span("rules", "invalid", { parent: "root", start: 12, model: "gpt-5-nano", input: 1_000, output: 1_000, attributes: JSON.stringify({ "gen_ai.usage.cost_usd": -1 }) });
    span("rules", "retired", { parent: "root", model: "gemini-4-argon", provider: "google", input: 1_000, output: 1_000, start: Date.UTC(2026, 11, 1) });
    span("rules", "proxy", { parent: "root", start: 13, model: "gpt-5-nano", provider: "aws.bedrock", input: 1_000, output: 1_000 });
    span("rules", "no-tokens", { parent: "root", start: 14, model: "gpt-5-nano" });
    expect(usd("rules")).toEqual([["reported", 0.25], ["unknown", null], ["unknown", null], ["unknown", null], ["unknown", null]]);
    expect(facts("rules").generations.map(item => item.model)).toEqual(["gpt-5-nano", "gpt-5-nano", "gpt-5-nano", "gpt-5-nano", "gemini-4-argon"]);
    expect(facts("rules")).toMatchObject({ costUsd: null, costSource: "unknown", knownCostUsd: 0.25, costUnknownCalls: 4 });
  });
});

describe("run header agrees with the run list", () => {
  test("a model with priced and unpriced calls adds its priced calls and counts unpriced calls", () => {
    run("mixed"); span("mixed", "root", { type: "AGENT_ROOT" });
    span("mixed", "bedrock", { parent: "root", start: 11, model: "claude-haiku-4-5-20251001", provider: "anthropic", input: 1_000, output: 1_000, attributes: JSON.stringify({ "gen_ai.system": "aws.bedrock" }) });
    span("mixed", "direct", { parent: "root", start: 12, model: "claude-haiku-4-5-20251001", provider: "anthropic", input: 2_000, output: 100 });
    span("mixed", "sonnet", { parent: "root", start: 13, model: "claude-sonnet-5-5", provider: "anthropic", input: 100_000, output: 30_000 });
    span("mixed", "house-1", { parent: "root", start: 14, model: "in-house-model", input: 5, output: 5 });
    span("mixed", "house-2", { parent: "root", start: 15, model: "in-house-model", input: 5, output: 5 });
    const listed = facts("mixed");
    // 2,000 × $1 + 100 × $5 per million, plus 100,000 × $2 + 30,000 × $10 per million.
    expect(listed).toMatchObject({ costSource: "unknown", costUnknownCalls: 3 });
    expect(listed.knownCostUsd).toBeCloseTo(0.0025 + 0.5, 15);
    const spans = db().query("SELECT * FROM spans WHERE run_id = 'mixed'").all() as Span[];
    const header = summarizeRunCost(getRunCostRows(spans, { status: "disabled", catalogue: null, error: null }));
    expect(header).toMatchObject({ pricedCalls: 2, unavailableCalls: listed.costUnknownCalls, allReported: false });
    expect(header.knownUsd).toBeCloseTo(listed.knownCostUsd!, 15);
  });
});

test("a prompt run shows the question of its case, not the prompt that every case shares", () => {
  const prompt = "You answer customers of a shop.\nQuestion: Can I return a watch?";
  run("tried"); span("tried", "tried-root", { type: "AGENT_ROOT", attributes: '{"runphantom.prompt_run.id":"p1"}', payload: "Can I return a watch?" });
  span("tried", "tried-call", { parent: "tried-root", payload: prompt });
  run("agent"); span("agent", "agent-root", { type: "AGENT_ROOT", attributes: "{}", payload: "Can I return a watch?" }); span("agent", "agent-call", { parent: "agent-root", payload: prompt });
  expect(facts("tried").inputPreview).toBe("Can I return a watch?");
  expect(facts("agent").inputPreview).toStartWith("You answer customers");
});

test("a run picker names the question once, and shortens a long one", () => {
  const listed = { id: "0123456789abcdef", name: "Refund desk", event_name: null, display_name: null };
  expect(runQuestion({ ...listed, input_preview: "Can I return a watch?" })).toBe("Can I return a watch?");
  expect(runQuestion({ ...listed, input_preview: "Refund desk" })).toBeNull();
  expect(runQuestion(listed)).toBeNull();
  expect(runQuestion({ ...listed, input_preview: "x".repeat(140) })).toBe(`${"x".repeat(59)}…`);
  expect(runQuestion({ ...listed, input_preview: `${"x".repeat(58)}🎉 and more` })).toBe(`${"x".repeat(58)}…`);
});

describe("run facts cache", () => {
  test("reuses unchanged selections but refreshes same-size edits to prompts, prices and tool names", () => {
    run("cached");
    span("cached", "llm", { payload: "first", attributes: '{"gen_ai.usage.cost_usd":0.0012}' });
    span("cached", "send", { type: "TOOL_CALL", parent: "llm" });
    const initial = rows();
    expect(initial[0].facts).toMatchObject({ inputPreview: "first", costUsd: 0.0012, toolCalls: { send: 1 } });
    expect(rows()).toBe(initial);
    const subset = readRunWindow(db(), getDbPath(), "r.id = ?", ["cached"]);
    expect(subset[0].facts).toBe(initial[0].facts);
    db().run(`UPDATE spans SET input_payload='other', attributes='{"gen_ai.usage.cost_usd":0.0034}' WHERE id='llm'`);
    db().run("UPDATE spans SET name='read' WHERE id='send'");
    const updated = rows()[0].facts;
    expect(updated).toMatchObject({ inputPreview: "other", costUsd: 0.0034, toolCalls: { read: 1 } });
    expect(readRunWindow(db(), getDbPath(), "r.id = ?", ["cached"])[0].facts).toBe(updated);
  });

  test("keeps only two small selections per connection", () => {
    run("cached"); span("cached", "llm", { payload: "first" });
    const initial = rows();
    const other = new Database(getDbPath());
    try { expect(rows(other)[0].facts).not.toBe(initial[0].facts); }
    finally { other.close(true); }
    readRunWindow(db(), getDbPath(), "r.id = ?", ["cached"]);
    readRunWindow(db(), getDbPath(), "r.id = ?", ["absent"]);
    expect(rows()).not.toBe(initial);

    db().run("UPDATE runs SET metadata=printf('%.*c', ?, 'x')", [RUN_FACT_LIMITS.windowMetadataChars]);
    const large = rows();
    expect(large[0].metadata).toHaveLength(RUN_FACT_LIMITS.windowMetadataChars);
    expect(rows()).not.toBe(large);
  });

  test("a live write recomputes only the runs whose spans changed", () => {
    for (const id of ["streaming", "target", "quiet"]) { run(id); span(id, "llm", { payload: `prompt ${id}` }); }
    const factsById = () => Object.fromEntries(rows().map(row => [row.id, row.facts]));
    const initial = factsById();

    db().run("INSERT INTO live_events(trace_id,type,content,timestamp) VALUES('streaming','token','x',1)");
    db().run("UPDATE runs SET name='renamed' WHERE id='quiet'");
    expect(rows().find(row => row.id === "streaming")!.live_event_count).toBe(1);
    expect(rows().find(row => row.id === "quiet")!.name).toBe("renamed");
    for (const id of ["streaming", "target", "quiet"]) expect(factsById()[id]).toBe(initial[id]);

    // Ingest upserts the same span repeatedly while it streams.
    for (const name of ["search", "read"]) db().run(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status) VALUES('streaming','tool','llm',?,'TOOL_CALL','OK')
      ON CONFLICT(run_id,id) DO UPDATE SET name=excluded.name`, [name]);
    const streamed = factsById();
    expect(streamed.streaming.toolCalls).toEqual({ read: 1 });
    expect(streamed.target).toBe(initial.target);
    expect(streamed.quiet).toBe(initial.quiet);

    db().run("UPDATE spans SET run_id='target' WHERE run_id='streaming' AND id='tool'");
    const moved = factsById();
    expect(moved.streaming.toolCalls).toEqual({});
    expect(moved.target.toolCalls).toEqual({ read: 1 });
    expect(moved.quiet).toBe(initial.quiet);
  });

  test("reuses facts when a selection is too large to keep as a window", () => {
    run("cached"); span("cached", "llm", { payload: "first" });
    db().run("UPDATE runs SET metadata=printf('%.*c', ?, 'x')", [RUN_FACT_LIMITS.windowMetadataChars]);
    const largeMetadata = facts("cached");
    expect(facts("cached")).toBe(largeMetadata);
    db().run("UPDATE runs SET metadata=NULL");
    db().run("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?) INSERT INTO runs(id,name,started_at,last_updated_at) SELECT 'bulk-'||i,'bulk',1,1 FROM n", [RUN_FACT_LIMITS.windowRows]);
    expect(rows()).toHaveLength(RUN_FACT_LIMITS.windowRows + 1);
    expect(facts("cached")).toBe(largeMetadata);
  });

  test("a store with more runs than the cache holds still reuses the facts that fit", () => {
    run("a"); span("a", "llm", { payload: "first" });
    db().run("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?) INSERT INTO runs(id,name,started_at,last_updated_at) SELECT 'bulk-'||i,'bulk',1,1 FROM n", [RUN_FACT_LIMITS.cacheEntries]);
    const first = facts("a");
    expect(facts("a")).toBe(first);
    // A later selection takes the least recently used place.
    run("z"); span("z", "llm", { payload: "last" });
    const only = (id: string) => readRunWindow(db(), getDbPath(), "r.id = ?", [id])[0].facts;
    const last = only("z");
    db().run("INSERT INTO live_events(trace_id,type,content,timestamp) VALUES('z','token','x',1)");
    expect(only("z")).toBe(last);
  });

  test("cached facts equal a fresh computation after any mix of writes", () => {
    let state = 11;
    const pick = (count: number) => { state = Math.imul(state, 1103515245) + 12345 >>> 0; return (state >>> 16) % count; };
    const ids = ["a", "b", "c", "d"];
    for (const id of ids) run(id);
    const writes: Array<(id: string, spanId: string, value: string) => void> = [
      (id, spanId, value) => db().run(`INSERT INTO spans(run_id,id,name,span_type,status,input_payload,start_time_ms) VALUES(?,?,'chat','LLM_GENERATION','OK',?,1)
        ON CONFLICT(run_id,id) DO UPDATE SET input_payload=excluded.input_payload`, [id, spanId, value]),
      (id, spanId, value) => db().run("INSERT OR REPLACE INTO spans(run_id,id,name,span_type,status) VALUES(?,?,?,'TOOL_CALL','ERROR')", [id, spanId, value]),
      (id, _spanId, value) => db().run("UPDATE spans SET input_payload=? WHERE run_id=?", [value, id]),
      (id, spanId) => db().run("DELETE FROM spans WHERE run_id=? AND id=?", [id, spanId]),
      (id, spanId) => db().run("UPDATE OR REPLACE spans SET run_id=? WHERE id=?", [id, spanId]),
      (id) => { db().run("DELETE FROM spans WHERE run_id=?", [id]); db().run("DELETE FROM runs WHERE id=?", [id]); run(id); },
    ];
    for (let step = 0; step < 300; step++) {
      const write = () => writes[pick(writes.length)](ids[pick(ids.length)], `s${pick(3)}`, `text ${pick(10)}`);
      if (pick(5)) write();
      else { db().run("BEGIN"); write(); write(); db().run(pick(2) ? "COMMIT" : "ROLLBACK"); }
      if (pick(3)) continue;
      // Reads inside a caller's transaction never use the cache.
      expect({ step, rows: rows() }).toEqual({ step, rows: db().transaction(() => rows())() });
    }
  });

  test("clearing history then importing the same IDs cannot recover a deleted preview", () => {
    run("same"); span("same", "llm", { payload: "private" });
    expect(rows()[0].facts.inputPreview).toBe("private");
    clearAll();
    run("same"); span("same", "llm", { payload: "current" });
    expect(rows()[0].facts.inputPreview).toBe("current");
  });

  test("uncommitted data stays private to its transaction, including across rollback", () => {
    run("version"); span("version", "llm", { payload: "first" });
    const reader = new Database(getDbPath());
    try {
      expect(rows()[0].facts.inputPreview).toBe("first");
      db().run("BEGIN");
      try {
        db().run("UPDATE spans SET input_payload='draft'");
        expect(rows()[0].facts.inputPreview).toBe("draft");
        expect(rows(reader)[0].facts.inputPreview).toBe("first");
      } finally { db().run("ROLLBACK"); }
      expect(rows()[0].facts.inputPreview).toBe("first");
      reader.run("UPDATE spans SET input_payload='other'");
      expect(rows()[0].facts.inputPreview).toBe("other");
    } finally { reader.close(true); }
  });

  test("a concurrent commit between the aggregate and span reads never mixes two snapshots", () => {
    run("race"); span("race", "llm", { payload: "first" });
    const writer = new Database(getDbPath());
    const client = db(), query = client.query.bind(client);
    let changed = false;
    const monitor = spyOn(client, "query").mockImplementation(sql => {
      if (!changed && sql.includes("FROM spans WHERE run_id IN")) {
        writer.run("UPDATE spans SET input_payload='other', status='ERROR'");
        changed = true;
      }
      return query(sql);
    });
    try {
      const initial = rows();
      expect(changed).toBe(true);
      expect(initial[0].facts).toMatchObject({ inputPreview: "first", errorCount: 0 });
      expect(rows()[0].facts).toMatchObject({ inputPreview: "other", errorCount: 1 });
    } finally { monitor.mockRestore(); writer.close(true); }
  });

  test("recomputes when a run's spans change", () => {
    run("cached"); span("cached", "root", { type: "AGENT_ROOT" });
    span("cached", "llm", { parent: "root", attributes: JSON.stringify({ "gen_ai.response.model": "gemini-2.5-flash", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 2, "gen_ai.usage.cost_usd": 0.5 }) });
    expect(facts("cached")).toMatchObject({ costUsd: 0.5, costSource: "reported", finished: 1, errorCount: 0 });
    db().query("UPDATE spans SET attributes = ? WHERE run_id = 'cached' AND id = 'llm'").run(JSON.stringify({ "gen_ai.response.model": "gemini-2.5-flash", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 2, "gen_ai.usage.cost_usd": 0.25 }));
    expect(facts("cached").costUsd).toBe(0.25);
    db().query("UPDATE spans SET status = 'ERROR' WHERE run_id = 'cached' AND id = 'llm'").run();
    expect(facts("cached")).toMatchObject({ finished: 1, errorCount: 1 });
    db().query("UPDATE spans SET attributes = ? WHERE run_id = 'cached' AND id = 'llm'").run(JSON.stringify({ "gen_ai.response.model": "gemini-2.5-flash", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 2 }));
    expect(facts("cached")).toMatchObject({ costSource: "estimated" });
    expect(facts("cached").costUsd).toBeCloseTo(10 * 0.3 / 1e6 + 2 * 2.5 / 1e6, 15);
    span("cached", "late", { parent: "root", model: "in-house-model", input: 5, output: 5 });
    expect(facts("cached")).toMatchObject({ costUsd: null, costSource: "unknown", costUnknownCalls: 1, llmCalls: 2 });
  });

  test("recomputes when a span is re-typed, renamed, re-modelled or moved without changing its sizes", () => {
    run("shape"); span("shape", "root", { type: "AGENT_ROOT" });
    span("shape", "step", { parent: "root", type: "TOOL_CALL", model: "gpt-4o-mini", input: 7, output: 3 });
    expect(facts("shape")).toMatchObject({ llmCalls: 0, primaryModel: "gpt-4o-mini", toolCalls: { step: 1 } });
    db().query("UPDATE spans SET span_type = 'LLM_GENERATION' WHERE run_id = 'shape' AND id = 'step'").run();
    expect(facts("shape")).toMatchObject({ llmCalls: 1, inputTokens: 7, outputTokens: 3, toolCalls: {} });
    db().query("UPDATE spans SET model = 'gpt-4o-maxi' WHERE run_id = 'shape' AND id = 'step'").run();
    expect(facts("shape").primaryModel).toBe("gpt-4o-maxi");
    db().query("UPDATE spans SET name = 'stop', span_type = 'TOOL_CALL' WHERE run_id = 'shape' AND id = 'step'").run();
    expect(facts("shape").toolCalls).toEqual({ stop: 1 });
    db().query("UPDATE spans SET status = 'ERROR', start_time_ms = 15 WHERE run_id = 'shape' AND id = 'step'").run();
    expect(facts("shape").errors[0]).toMatchObject({ spanId: "step", startMs: 15 });
    db().query("UPDATE spans SET start_time_ms = 16 WHERE run_id = 'shape' AND id = 'step'").run();
    expect(facts("shape").errors[0].startMs).toBe(16);
  });
});

describe("previews and error sentences", () => {
  test("the preview is the first user message, capped at 140 characters on a word boundary", () => {
    const long = `Please reconcile ${"the quarterly ledger entries ".repeat(10)}today`;
    run("preview"); span("preview", "root", { type: "AGENT_ROOT", payload: "root text" });
    span("preview", "llm", { parent: "root", attributes: JSON.stringify({ "gen_ai.response.model": "gpt-4o-mini", "gen_ai.input.messages": JSON.stringify([{ role: "system", content: "Be exact." }, { role: "user", content: long }, { role: "user", content: "second" }]) }) });
    const preview = facts("preview").inputPreview!;
    expect(preview.length).toBeLessThanOrEqual(RUN_FACT_LIMITS.previewChars);
    expect(preview.startsWith("Please reconcile the quarterly ledger entries")).toBe(true);
    expect(preview.endsWith("…")).toBe(true);
    expect(long.startsWith(`${preview.slice(0, -1)} `)).toBe(true);
    run("root-only"); span("root-only", "root", { type: "AGENT_ROOT", payload: JSON.stringify({ prompt: "  Find\nflights  to Lisbon " }) });
    expect(facts("root-only").inputPreview).toBe("Find flights to Lisbon");
  });

  test("error messages keep the first sentence of the first line", () => {
    expect(firstSentence("Expected status 401, got 200. Then more")).toBe("Expected status 401, got 200.");
    expect(firstSentence("\n  FAIL auth/middleware.test.ts > rejects\nnext")).toBe("FAIL auth/middleware.test.ts > rejects");
    expect(firstSentence("   ")).toBeNull();
    expect(clip("a".repeat(300), 10)).toBe(`${"a".repeat(9)}…`);
    run("errors"); span("errors", "root", { type: "AGENT_ROOT" });
    span("errors", "tool", { parent: "root", type: "TOOL_CALL", status: "ERROR", attributes: JSON.stringify({ "ai.toolCall.result": "Timed out after 30s! Retrying" }) });
    expect(facts("errors").errors).toEqual([{ spanId: "tool", name: "tool", spanType: "TOOL_CALL", startMs: 10, message: "Timed out after 30s!" }]);
    expect(facts("errors").toolCalls).toEqual({ tool: 1 });
  });
});
