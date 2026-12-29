import { PROMPT_RUN_ATTRIBUTE } from "../evaluations/prompt-run-evidence";
import type { Database } from "bun:sqlite";
import { parseJsonEvidence } from "../evaluations/json-evidence";
import { hasDuplicateJsonKeys } from "../json-keys";
import { shortAttributesSql } from "../pricing/attribute-projection";
import { generationCost, requestModel } from "../pricing/span-cost";
import { isPartOf, storedCountedElsewhere, withHighest, type CountedElsewhere } from "../pricing/repeated-calls";
import { normalizeUsage } from "../pricing/usage";
import { normalizeStoredSpan } from "../spans/normalize";
import { captureCompletion } from "../spans/normalized";
import { countedErrors, deriveRunStatus, rootFailed, type RunStatusSummary } from "../run-status";
import { recordedEndSql, stepDurationMs } from "../step-time";
import { selectRootAgentHints, type RootAgentHints } from "../run-agent";

export type CostSource = "reported" | "estimated" | "unknown";

export interface GenerationFact {
  readonly model: string | null;
  readonly provider: string | null;
  readonly durationMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
  readonly costSource: CostSource;
}

export interface ErrorFact {
  readonly spanId: string;
  readonly name: string;
  readonly spanType: string | null;
  readonly startMs: number | null;
  readonly message: string | null;
}

export interface ToolFailureFact {
  readonly failures: number;
  /** The latest failing call by start time; ties go to the later span in start order. */
  readonly last: ErrorFact;
}

/** Everything the overview and run list derive from a run's spans; cached per run. */
export interface RunFacts {
  readonly spanCount: number;
  readonly errorCount: number;
  /** Errored TOOL_CALL spans, as in the run list's legacy `tool_error_count`. */
  readonly toolErrorCount: number;
  readonly rootFailed: boolean;
  readonly toolCount: number;
  readonly finished: number;
  readonly durationMs: number | null;
  /** Null unless every counted model call reports it. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
  readonly costSource: CostSource;
  readonly llmCalls: number;
  /** Sums of the calls that report a value; null when none do. */
  readonly knownInputTokens: number | null;
  readonly knownOutputTokens: number | null;
  /** Model calls missing input or output tokens. */
  readonly tokenUnknownCalls: number;
  readonly knownCostUsd: number | null;
  /** Where knownCostUsd came from: every priced call reported it, every one was list-priced, or both; null when none. */
  readonly knownCostSource: "reported" | "estimated" | "mixed" | null;
  readonly costUnknownCalls: number;
  /** Normalized model of the first counted model call, else the first span model column in start order. */
  readonly primaryModel: string | null;
  readonly provider: string | null;
  readonly models: readonly string[];
  readonly inputPreview: string | null;
  readonly captureCompletion: "unavailable" | null;
  readonly generations: readonly GenerationFact[];
  /** The first RUN_FACT_LIMITS.errorsPerRun failing spans in start order; errorCount has the full count. */
  readonly errors: readonly ErrorFact[];
  readonly toolCalls: Readonly<Record<string, number>>;
  readonly toolFailures: Readonly<Record<string, ToolFailureFact>>;
  readonly agentHints: RootAgentHints;
}

export interface RunRow {
  readonly id: string;
  readonly event_id: string | null;
  readonly name: string | null;
  readonly event_name: string | null;
  readonly display_name: string | null;
  readonly user_id: string | null;
  readonly convo_id: string | null;
  readonly started_at: number;
  readonly last_updated_at: number;
  readonly metadata: string | null;
  readonly live_event_count: number;
  /** The legacy runs_with_hints `model`: the first span with a model column, in that view's lookup order. */
  readonly legacy_model: string | null;
  readonly facts: RunFacts;
}

/** Everything read from a run's spans, so an unchanged run needs no span read at all. */
interface CachedRun {
  readonly legacyModel: string | null;
  readonly facts: RunFacts;
}

/**
 * The shared `deriveRunStatus` for a loaded run. It depends on the clock (live, quiet, interrupted) and on
 * metadata (replay outcome), so it is derived per request and never cached with the facts.
 */
export function runRowStatus(row: RunRow, now: number): RunStatusSummary {
  const facts = row.facts;
  return deriveRunStatus({ last_updated_at: row.last_updated_at, finished: facts.finished, span_count: facts.spanCount, metadata: row.metadata,
    capture_completion: facts.captureCompletion, error_count: facts.errorCount, tool_error_count: facts.toolErrorCount, root_failed: facts.rootFailed }, now);
}

export const RUN_FACT_LIMITS = Object.freeze({
  previewChars: 140,
  errorMessageChars: 200,
  errorsPerRun: 20,
  /** About 2 KB each. Runs beyond it are computed again on every read that needs the whole history. */
  cacheEntries: 100_000,
  windowRows: 10_000,
  windowMetadataChars: 4_000_000,
  idsPerQuery: 400,
  ancestryDepth: 256,
  /** Longer attributes are read through their short values (pricing/attribute-projection.ts). */
  attributeChars: 64 * 1024,
  previewSourceBytes: 64 * 1024,
});

type StoredRun = Omit<RunRow, "legacy_model" | "facts">;

interface Aggregate {
  id: string; legacy_model: string | null;
  span_count: number; error_count: number; tool_error_count: number; tool_count: number; root_count: number; ended_root_count: number; root_error_count: number;
  agent_root_count: number; agent_root_error_count: number;
  min_start: number | null; max_end: number | null; timed_root_count: number;
}

interface SpanRow {
  run_id: string; id: string; parent_span_id: string | null; name: string; span_type: string | null; status: string | null;
  start_time_ms: number | null; end_time_ms: number | null; duration_ms: number | null; model: string | null; provider: string | null;
  input_tokens: number | null; output_tokens: number | null; attributes: string | null; attributes_bytes: number | null; short_attributes: string | null;
  input_payload: string | null; output_payload: string | null;
}

const AGGREGATE_COLUMNS = `
  COUNT(s.id) AS span_count,
  COALESCE(SUM(s.status = 'ERROR'), 0) AS error_count,
  COALESCE(SUM(s.span_type = 'TOOL_CALL'), 0) AS tool_count,
  COALESCE(SUM(s.id IS NOT NULL AND s.parent_span_id IS NULL), 0) AS root_count,
  COALESCE(SUM(s.parent_span_id IS NULL AND s.status IN ('OK', 'ERROR')), 0) AS ended_root_count,
  COALESCE(SUM(s.parent_span_id IS NULL AND s.status = 'ERROR'), 0) AS root_error_count,
  COALESCE(SUM(s.status = 'ERROR' AND s.span_type = 'TOOL_CALL'), 0) AS tool_error_count,
  COALESCE(SUM(s.parent_span_id IS NULL AND s.span_type = 'AGENT_ROOT'), 0) AS agent_root_count,
  COALESCE(SUM(s.parent_span_id IS NULL AND s.span_type = 'AGENT_ROOT' AND s.status = 'ERROR'), 0) AS agent_root_error_count,
  MIN(s.start_time_ms) AS min_start,
  MAX(${recordedEndSql("s")}) AS max_end,
  COALESCE(SUM(s.parent_span_id IS NULL AND ${recordedEndSql("s")} IS NOT NULL), 0) AS timed_root_count`;

function selectRuns(db: Database, where: string, params: readonly (string | number)[], order: string): StoredRun[] {
  return db.query(`SELECT r.id, r.event_id, r.name, r.event_name, r.display_name, r.user_id, r.convo_id, r.started_at, r.last_updated_at, r.metadata,
      (SELECT COUNT(*) FROM live_events e WHERE e.trace_id = r.id) AS live_event_count
    FROM runs r WHERE ${where} ORDER BY ${order}`).all(...params) as StoredRun[];
}

function selectAggregates(db: Database, runIds: readonly string[]): Aggregate[] {
  return db.query(`SELECT r.id, (SELECT s2.model FROM spans s2 WHERE s2.run_id = r.id AND s2.model IS NOT NULL LIMIT 1) AS legacy_model, ${AGGREGATE_COLUMNS}
    FROM runs r LEFT JOIN spans s ON s.run_id = r.id
    WHERE r.id IN (${runIds.map(() => "?").join(",")}) GROUP BY r.id`).all(...runIds) as Aggregate[];
}

interface ReadWindow {
  readonly key: string;
  readonly rows: readonly RunRow[];
}

interface ConnectionCache {
  readonly path: string;
  /** Changes when another connection commits or the schema changes; neither can be attributed to a run. */
  readonly epoch: string;
  /** total_changes() of this connection when the cache was last brought up to date. */
  changes: number;
  /** Least recently used first. */
  readonly facts: Map<string, CachedRun>;
  windows: readonly ReadWindow[];
}
let caches = new WeakMap<Database, ConnectionCache>();

// Not OR IGNORE: an ingest upsert overrides a trigger's conflict clause with ABORT, so the write itself would fail.
const noteRun = (row: "OLD" | "NEW") => `INSERT INTO run_fact_changes SELECT ${row}.run_id WHERE NOT EXISTS (SELECT 1 FROM run_fact_changes WHERE run_id = ${row}.run_id);`;

/**
 * Logs the runs whose spans this connection changed. Several ingest paths write
 * spans with raw SQL, so there is no single write hook to invalidate from.
 * Lengths and totals cannot replace the log: same-size edits and reused trace
 * IDs leave them equal and would show a deleted prompt or a stale price.
 * TEMP objects need no migration, live as long as the cache they serve, and a
 * rolled-back write also rolls back its log entry. Bun includes these trigger
 * rows in `run().changes`, so do not rely on that count for span writes.
 */
const TRACK_SPAN_CHANGES = `
  CREATE TEMP TABLE IF NOT EXISTS run_fact_changes(run_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TRIGGER IF NOT EXISTS run_fact_span_insert AFTER INSERT ON main.spans BEGIN ${noteRun("NEW")} END;
  CREATE TEMP TRIGGER IF NOT EXISTS run_fact_span_update AFTER UPDATE ON main.spans BEGIN ${noteRun("OLD")} ${noteRun("NEW")} END;
  CREATE TEMP TRIGGER IF NOT EXISTS run_fact_span_delete AFTER DELETE ON main.spans BEGIN ${noteRun("OLD")} END;`;

function revision(db: Database): { changes: number; epoch: string } {
  // total_changes covers writes on this connection. data_version covers
  // commits by other connections, such as the coding hook commands.
  return db.query("SELECT total_changes() AS changes, data_version || ':' || schema_version AS epoch FROM pragma_data_version, pragma_schema_version").get() as { changes: number; epoch: string };
}

/** Must run inside the transaction that reads the rows, so the epoch and the change log describe the same snapshot. */
function currentCache(db: Database, path: string): ConnectionCache {
  const { changes, epoch } = revision(db);
  let cache = caches.get(db);
  if (cache?.path !== path || cache.epoch !== epoch) {
    db.run(TRACK_SPAN_CHANGES);
    cache = { path, epoch, changes: -1, facts: new Map(), windows: [] };
  }
  if (cache.changes !== changes) {
    const changed = db.query("SELECT run_id FROM temp.run_fact_changes").all() as { run_id: string }[];
    for (const { run_id } of changed) cache.facts.delete(run_id);
    if (changed.length) db.run("DELETE FROM temp.run_fact_changes");
    cache.windows = [];
    cache.changes = revision(db).changes;
  }
  return cache;
}

/**
 * Rows for the selected runs. Unchanged selections are returned as they are;
 * after a write, only the runs whose spans changed are computed again. Status,
 * live cutoffs, sorting and totals are time-dependent, so callers derive them.
 * `order` is the SQL after ORDER BY and may end in a LIMIT, so that one page of
 * a long history reads only its own runs.
 */
export function readRunWindow(db: Database, path: string, where: string, params: readonly (number | string)[], order = "r.id"): readonly RunRow[] {
  // A caller's uncommitted state must neither reuse nor populate shared facts.
  if (db.inTransaction) return loadRunRows(db, selectRuns(db, where, params, order), new Map());
  const key = JSON.stringify([where, params, order]);
  // One SQLite snapshot for the epoch, aggregates, spans and agent hints.
  const { cache, rows } = db.transaction(() => {
    const cache = currentCache(db, path);
    const hit = cache.windows.find(item => item.key === key);
    if (hit) return { cache, rows: hit.rows };
    const rows = loadRunRows(db, selectRuns(db, where, params, order), cache.facts);
    // Raw row text is unbounded, so keep at most two small selections; larger ones still reuse their facts.
    if (fitsWindow(rows)) cache.windows = [{ key, rows }, ...cache.windows.slice(0, 1)];
    return { cache, rows };
  })();
  // Only after the commit: a rolled-back read also rolls back the triggers a new cache depends on.
  caches.set(db, cache);
  return rows;
}

const SLICE_RUNS = 20;

/**
 * Computes the facts a later readRunWindow of the same selection will need, a
 * few runs at a time, so that the first read of a long history after a start
 * does not hold up captures and other requests for seconds. The later read is
 * still one snapshot and computes whatever changed or is missing by then.
 */
export async function prepareRunWindow(db: Database, path: string, where: string, params: readonly (number | string)[], cancelled: () => boolean = () => false): Promise<void> {
  // A commit by another connection drops every fact, also those of the first slices. Two rounds are enough, because the later read is right either way.
  for (let round = 0; round < 2; round++) {
    readRunWindow(db, path, "0 = 1", []);
    const cache = caches.get(db);
    await prepareSlices(db, path, where, params, cancelled);
    if (caches.get(db) === cache || cancelled()) return;
  }
}

async function prepareSlices(db: Database, path: string, where: string, params: readonly (number | string)[], cancelled: () => boolean): Promise<void> {
  const absent = (id: string) => !caches.get(db)?.facts.has(id);
  const ids = (db.query(`SELECT r.id FROM runs r WHERE ${where} ORDER BY r.last_updated_at DESC`).all(...params) as { id: string }[]).map(row => row.id).filter(absent);
  for (let offset = 0; offset < ids.length && !cancelled(); offset += SLICE_RUNS) {
    // Another request may have computed these while this one waited its turn.
    const slice = ids.slice(offset, offset + SLICE_RUNS).filter(absent);
    if (!slice.length) continue;
    readRunWindow(db, path, `r.id IN (${slice.map(() => "?").join(",")})`, slice);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function fitsWindow(rows: readonly RunRow[]): boolean {
  if (rows.length > RUN_FACT_LIMITS.windowRows) return false;
  let chars = 0;
  for (const row of rows) {
    chars += row.id.length + (row.metadata?.length ?? 0) + (row.name?.length ?? 0) + (row.display_name?.length ?? 0)
      + (row.event_name?.length ?? 0) + (row.user_id?.length ?? 0) + (row.convo_id?.length ?? 0)
      + (row.event_id?.length ?? 0) + (row.legacy_model?.length ?? 0);
    if (chars > RUN_FACT_LIMITS.windowMetadataChars) return false;
  }
  return true;
}

export function clearRunFactsCache(): void {
  caches = new WeakMap();
}

function loadRunRows(db: Database, runs: readonly StoredRun[], cached: Map<string, CachedRun>): RunRow[] {
  const loaded = new Map<string, CachedRun>();
  const missing: string[] = [];
  for (const { id } of runs) {
    const hit = cached.get(id);
    if (!hit) { missing.push(id); continue; }
    cached.delete(id);
    cached.set(id, hit);
    loaded.set(id, hit);
  }
  for (let offset = 0; offset < missing.length; offset += RUN_FACT_LIMITS.idsPerQuery) {
    const ids = missing.slice(offset, offset + RUN_FACT_LIMITS.idsPerQuery);
    const aggregates = selectAggregates(db, ids);
    const spans = selectSpans(db, ids);
    const hints = selectRootAgentHints(db, ids);
    for (const aggregate of aggregates) {
      const computed = { legacyModel: aggregate.legacy_model, facts: computeRunFacts(aggregate, spans.get(aggregate.id) ?? [], hints.get(aggregate.id)!) };
      loaded.set(aggregate.id, computed);
      remember(cached, aggregate.id, computed, loaded);
    }
  }
  return runs.map(run => {
    const { legacyModel, facts } = loaded.get(run.id)!;
    return { ...run, legacy_model: legacyModel, facts };
  });
}

/** A full cache never evicts a run the same read uses: a store above the limit would otherwise displace its own rows on every full read and reuse none. */
function remember(cached: Map<string, CachedRun>, runId: string, computed: CachedRun, inUse: ReadonlyMap<string, CachedRun>): void {
  if (cached.size >= RUN_FACT_LIMITS.cacheEntries) {
    const oldest = cached.keys().next().value!;
    if (inUse.has(oldest)) return;
    cached.delete(oldest);
  }
  cached.set(runId, computed);
}

function selectSpans(db: Database, runIds: readonly string[]): Map<string, SpanRow[]> {
  const rows = db.query(`SELECT run_id, id, parent_span_id, name, span_type, status, start_time_ms, end_time_ms, duration_ms, model, provider, input_tokens, output_tokens,
      octet_length(attributes) AS attributes_bytes,
      CASE WHEN (span_type = 'LLM_GENERATION' OR status = 'ERROR' OR (parent_span_id IS NULL AND span_type = 'AGENT_ROOT')) AND octet_length(attributes) <= ${3 * RUN_FACT_LIMITS.attributeChars} THEN attributes END AS attributes,
      CASE WHEN span_type = 'LLM_GENERATION' AND octet_length(attributes) > ${RUN_FACT_LIMITS.attributeChars} THEN ${shortAttributesSql("attributes")} END AS short_attributes,
      CASE WHEN (span_type = 'LLM_GENERATION' OR parent_span_id IS NULL) AND octet_length(input_payload) <= ${RUN_FACT_LIMITS.previewSourceBytes} THEN input_payload END AS input_payload,
      CASE WHEN status = 'ERROR' THEN substr(output_payload, 1, 4000) END AS output_payload
    FROM spans WHERE run_id IN (${runIds.map(() => "?").join(",")})
    ORDER BY run_id, start_time_ms IS NULL, start_time_ms, id`).all(...runIds) as SpanRow[];
  const grouped = new Map<string, SpanRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.run_id);
    if (list) list.push(row); else grouped.set(row.run_id, [row]);
  }
  return grouped;
}

function computeRunFacts(aggregate: Aggregate, spans: readonly SpanRow[], agentHints: RootAgentHints): RunFacts {
  const runRootFailed = rootFailed({ roots: aggregate.root_count, rootErrors: aggregate.root_error_count, agentRoots: aggregate.agent_root_count, agentRootErrors: aggregate.agent_root_error_count });
  const finished = aggregate.root_count > 0 && aggregate.ended_root_count === aggregate.root_count ? 1 : 0;
  const durationMs = finished && aggregate.timed_root_count === aggregate.root_count && aggregate.min_start !== null && aggregate.max_end !== null && aggregate.max_end >= aggregate.min_start
    ? aggregate.max_end - aggregate.min_start : null;
  const byId = new Map(spans.map(span => [span.id, span]));
  const hasRoot = spans.some(span => !span.parent_span_id);
  const elsewhere = storedCountedElsewhere(spans, span => parsedAttributes(span).values);
  const generations: GenerationFact[] = [];
  let firstGeneration: SpanRow | null = null;
  for (const span of spans) {
    if (span.span_type !== "LLM_GENERATION" || elsewhere.skipped.has(span.id)) continue;
    const generation = evaluateGeneration(span, byId, hasRoot, elsewhere);
    if (!generation) continue;
    firstGeneration ??= span;
    generations.push(generation);
  }
  const known = (values: Array<number | null>) => values.length && values.every(value => value !== null) ? (values as number[]).reduce((sum, value) => sum + value, 0) : null;
  const partial = (values: Array<number | null>) => values.some(value => value !== null) ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
  const inputTokens = known(generations.map(item => item.inputTokens));
  const outputTokens = known(generations.map(item => item.outputTokens));
  const costUsd = known(generations.map(item => item.costUsd));
  const priced = generations.filter(item => item.costUsd !== null);
  const knownCostSource = !priced.length ? null : priced.every(item => item.costSource === "reported") ? "reported" : priced.some(item => item.costSource === "reported") ? "mixed" : "estimated";
  const costSource: CostSource = costUsd === null ? "unknown" : generations.every(item => item.costSource === "reported") ? "reported" : "estimated";
  const models: string[] = [];
  for (const generation of generations) if (generation.model && !models.includes(generation.model)) models.push(generation.model);
  const lead = generations.find(item => item.model) ?? null;
  const fallbackModel = spans.find(span => span.model)?.model ?? null;
  const errors: ErrorFact[] = [];
  const toolCalls: Record<string, number> = Object.create(null);
  const toolFailureSpans = new Map<string, { failures: number; last: SpanRow }>();
  const errorFact = (span: SpanRow): ErrorFact => ({ spanId: span.id, name: span.name, spanType: span.span_type, startMs: span.start_time_ms, message: errorMessage(span) });
  for (const span of spans) {
    if (span.span_type === "TOOL_CALL") toolCalls[span.name] = (toolCalls[span.name] ?? 0) + 1;
    if (span.status !== "ERROR") continue;
    if (errors.length < RUN_FACT_LIMITS.errorsPerRun) errors.push(errorFact(span));
    if (span.span_type !== "TOOL_CALL") continue;
    const tool = toolFailureSpans.get(span.name);
    if (!tool) toolFailureSpans.set(span.name, { failures: 1, last: span });
    else {
      tool.failures++;
      if ((span.start_time_ms ?? -Infinity) >= (tool.last.start_time_ms ?? -Infinity)) tool.last = span;
    }
  }
  const toolFailures: Record<string, ToolFailureFact> = Object.create(null);
  for (const [name, tool] of toolFailureSpans) toolFailures[name] = Object.freeze({ failures: tool.failures, last: errorFact(tool.last) });
  const root = spans.find(span => span.parent_span_id === null && span.span_type === "AGENT_ROOT") ?? null;
  return Object.freeze({
    spanCount: aggregate.span_count, errorCount: countedErrors(aggregate.error_count, aggregate.agent_root_error_count), toolErrorCount: aggregate.tool_error_count, rootFailed: runRootFailed, toolCount: aggregate.tool_count, finished, durationMs,
    inputTokens, outputTokens, costUsd, costSource,
    llmCalls: generations.length,
    knownInputTokens: partial(generations.map(item => item.inputTokens)), knownOutputTokens: partial(generations.map(item => item.outputTokens)),
    tokenUnknownCalls: generations.filter(item => item.inputTokens === null || item.outputTokens === null).length,
    knownCostUsd: partial(generations.map(item => item.costUsd)), knownCostSource, costUnknownCalls: generations.filter(item => item.costUsd === null).length,
    primaryModel: lead?.model ?? fallbackModel, provider: lead?.provider ?? spans.find(span => span.provider)?.provider ?? null, models: Object.freeze(models),
    inputPreview: inputPreview(firstGeneration, spans.find(span => span.parent_span_id === null) ?? null),
    captureCompletion: rootCaptureCompletion(root),
    generations: Object.freeze(generations), errors: Object.freeze(errors), toolCalls: Object.freeze(toolCalls), toolFailures: Object.freeze(toolFailures),
    agentHints: Object.freeze(agentHints),
  });
}

const MODEL_KEYS = ["gen_ai.response.model", "ai.response.model", "llm.response.model_name", "gen_ai.request.model", "ai.model.id", "llm.request.model", "llm.model_name"];
const INPUT_KEYS = ["gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "ai.usage.inputTokens", "ai.usage.promptTokens", "ai.usage.prompt_tokens", "llm.token_count.prompt"];
const OUTPUT_KEYS = ["gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "ai.usage.outputTokens", "ai.usage.completionTokens", "ai.usage.completion_tokens", "llm.token_count.completion"];
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function parsedAttributes(span: SpanRow): { values: Record<string, unknown>; unavailable: boolean } {
  if (span.attributes_bytes === null) return { values: {}, unavailable: false };
  const text = span.short_attributes ?? span.attributes;
  if (text === null || text.length > RUN_FACT_LIMITS.attributeChars) return { values: {}, unavailable: true };
  try {
    if (hasDuplicateJsonKeys(text)) return { values: {}, unavailable: true };
    const value = parseJsonEvidence(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { values: {}, unavailable: true };
    return { values: { ...(value as Record<string, unknown>) }, unavailable: false };
  } catch { return { values: {}, unavailable: true }; }
}

/**
 * Mirrors aggregateCostAnalytics (pricing/analytics.ts) for one generation so
 * run totals agree with the Cost page: nested generations are counted once
 * through their outermost model call, after countedElsewhere has left out
 * second records and the sums that the AI SDK adds, and a broken ancestry makes the call's
 * usage unknown. In a run without any root step, a parent that is missing has
 * not ended, so its own usage is in no total and the call counts.
 * tests/run-facts.test.ts pins the two against each other.
 */
function evaluateGeneration(span: SpanRow, byId: ReadonlyMap<string, SpanRow>, hasRoot: boolean, elsewhere: CountedElsewhere): GenerationFact | null {
  const structure = ancestry(span, byId, hasRoot, elsewhere);
  if (structure === "nested") return null;
  const captured = parsedAttributes(span);
  const values = withHighest(captured.values, elsewhere.highest.get(span.id));
  if (!MODEL_KEYS.some(key => hasOwn(values, key)) && span.model !== null) values["gen_ai.response.model"] = span.model;
  if (!INPUT_KEYS.some(key => hasOwn(values, key)) && span.input_tokens !== null) values["gen_ai.usage.input_tokens"] = span.input_tokens;
  if (!OUTPUT_KEYS.some(key => hasOwn(values, key)) && span.output_tokens !== null) values["gen_ai.usage.output_tokens"] = span.output_tokens;
  if (captured.unavailable) values["runphantom.usage.unit"] = "unavailable";
  const usage = normalizeUsage(values, span.provider);
  const model = usage.model ?? span.model;
  const provider = usage.provider ?? span.provider;
  const durationMs = stepDurationMs(span);
  if (structure === "unavailable") return { model, provider, durationMs, inputTokens: null, outputTokens: null, costUsd: null, costSource: "unknown" };
  const inputTokens = usage.categories.input.count, outputTokens = usage.categories.output.count;
  const cost = generationCost({ values: captured.unavailable ? null : values, models: [model, requestModel(values)], provider: span.provider, inputTokens, outputTokens, at: span.start_time_ms, normalized: captured.unavailable ? undefined : usage });
  return { model, provider, durationMs, inputTokens, outputTokens, costUsd: cost.usd, costSource: cost.source === "reported" ? "reported" : cost.source === "list-price" ? "estimated" : "unknown" };
}

function ancestry(span: SpanRow, byId: ReadonlyMap<string, SpanRow>, hasRoot: boolean, elsewhere: CountedElsewhere): "root" | "nested" | "unavailable" {
  const seen = new Set<string>();
  let current: SpanRow | undefined = span;
  const above: { id: string; kind: string | null }[] = [], ends = () => isPartOf(above, elsewhere) ? "nested" as const : "root" as const;
  while (current) {
    if (seen.size >= RUN_FACT_LIMITS.ancestryDepth || seen.has(current.id)) return "unavailable";
    seen.add(current.id);
    if (current !== span) above.push({ id: current.id, kind: current.span_type });
    if (!current.parent_span_id) return ends();
    current = byId.get(current.parent_span_id);
  }
  return hasRoot ? "unavailable" : ends();
}

function rootCaptureCompletion(root: SpanRow | null): "unavailable" | null {
  if (!root?.attributes || root.attributes_bytes === null || root.attributes_bytes > 16384) return null;
  try {
    return captureCompletion(normalizeStoredSpan({ name: "", span_type: "AGENT_ROOT", input_payload: null, output_payload: null, attributes: root.attributes }).normalized.capture);
  } catch { return null; }
}

/** Collapse whitespace and cut at a word boundary so previews never end mid-word when avoidable. */
export function clip(text: string, max: number): string | null {
  const flat = text.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, /[\uD800-\uDBFF]/.test(flat[max - 2]) ? max - 2 : max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function messageText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = content.map(part => typeof part === "string" ? part : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "").join(" ");
  return text.trim() ? text : null;
}

/** Plain text, a JSON string, `{prompt|input|...}`, or a `messages` array (bare or wrapped). */
function payloadPrompt(raw: string): string | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return raw; }
  if (typeof value === "string") return value;
  const messages = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as { messages?: unknown }).messages) ? (value as { messages: unknown[] }).messages : null;
  if (messages) {
    for (const message of messages) {
      if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "user") continue;
      const text = messageText((message as { content?: unknown }).content);
      if (text) return text;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const key of ["prompt", "input", "message", "query", "question", "task"]) {
      const field = (value as Record<string, unknown>)[key];
      if (typeof field === "string") return field;
    }
  }
  return null;
}

function inputPreview(generation: SpanRow | null, root: SpanRow | null): string | null {
  // Its model call begins with the filled prompt, which is the same for every case.
  if (root?.input_payload && root.attributes?.includes(`"${PROMPT_RUN_ATTRIBUTE}"`)) return clip(root.input_payload, RUN_FACT_LIMITS.previewChars);
  if (generation) {
    try {
      const normalized = normalizeStoredSpan({ name: generation.name, span_type: generation.span_type, input_payload: generation.input_payload, output_payload: null, attributes: generation.attributes }).normalized;
      const user = normalized.kind === "llm" ? normalized.messages.find(message => message.role === "user" && message.content.trim()) : undefined;
      if (user) return clip(user.content, RUN_FACT_LIMITS.previewChars);
    } catch { /* An unrecognised model input falls back to the raw payloads below. */ }
    const prompt = generation.input_payload ? payloadPrompt(generation.input_payload) : null;
    if (prompt) return clip(prompt, RUN_FACT_LIMITS.previewChars);
  }
  const prompt = root?.input_payload ? payloadPrompt(root.input_payload) : null;
  return prompt ? clip(prompt, RUN_FACT_LIMITS.previewChars) : null;
}

export const ERROR_KEYS = ["error.message", "exception.message", "ai.response.error", "otel.status.message"] as const;

export function firstSentence(text: string, max: number = RUN_FACT_LIMITS.errorMessageChars): string | null {
  const line = text.split(/\r?\n/).map(part => part.trim()).find(Boolean);
  if (!line) return null;
  const end = /[.!?](?=\s|$)/.exec(line);
  return clip(end ? line.slice(0, end.index + 1) : line, max);
}

export function errorMessage(span: Pick<SpanRow, "attributes" | "output_payload">): string | null {
  let attributes: Record<string, unknown> | null = null;
  if (span.attributes) { try { const parsed = JSON.parse(span.attributes); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) attributes = parsed; } catch { attributes = null; } }
  for (const key of ERROR_KEYS) {
    const value = attributes?.[key];
    if (typeof value === "string" && value.trim()) return firstSentence(value);
  }
  if (span.output_payload) {
    let value: unknown = span.output_payload;
    try { value = JSON.parse(span.output_payload); } catch { /* Plain-text output is the message itself. */ }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const nested = record.error && typeof record.error === "object" ? (record.error as Record<string, unknown>).message : record.error;
      value = typeof nested === "string" ? nested : typeof record.message === "string" ? record.message : null;
    }
    if (typeof value === "string" && value.trim()) return firstSentence(value);
  }
  const result = attributes?.["ai.toolCall.result"];
  if (typeof result === "string" && result.trim()) return firstSentence(result);
  const type = attributes?.["error.type"];
  return typeof type === "string" && type.trim() ? firstSentence(type) : null;
}
