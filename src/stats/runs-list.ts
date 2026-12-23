import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { promptOnlySql } from "../evaluations/prompt-run-evidence";
import { queryString, queryTime, roundUsd, runAgent, runUsesModel, StatsRequestError } from "./common";
import { prepareRunWindow, readRunWindow, runRowStatus, type CostSource, type RunRow } from "./run-facts";
import { AGENT_FILTER_CHARS } from "../run-agent";
import { RUN_STATUS_FILTER_VALUES, runOutcome, runStatusFilterMembers, type RunOutcome, type RunStatus } from "../run-status";
import { isSampleRun } from "../sample-runs";

export const RUN_LIST_SORTS = ["last_updated_at", "started_at", "duration", "cost", "tokens", "errors"] as const;
export type RunListSort = typeof RUN_LIST_SORTS[number];
export const RUN_LIST_LIMITS = Object.freeze({ defaultLimit: 5000, maxLimit: 5000, queryChars: 256, ids: 100, idChars: 1024, idBytes: 32_768 });

/** Fields of GET /api/runs before metrics were added; kept identical for existing callers. */
export interface LegacyRunListRow {
  id: string;
  event_id: string | null;
  name: string | null;
  event_name: string | null;
  display_name: string | null;
  user_id: string | null;
  convo_id: string | null;
  started_at: number;
  last_updated_at: number;
  metadata: string | null;
  model: string | null;
  finished: number;
  span_count: number;
  live_event_count: number;
  capture_completion: "unavailable" | null;
  error_count: number;
  tool_error_count: number;
  root_failed: boolean;
  /** The shared deriveRunStatus status (src/run-status.ts); time-dependent, so derived per request. */
  run_status: RunStatus;
}

export interface RunListRow extends LegacyRunListRow {
  /** `runOutcome(run_status)`: the coarse bucket the status filter and the overview count by. */
  status: RunOutcome;
  agent: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  est_cost_usd: number | null;
  cost_source: CostSource;
  tool_count: number;
  primary_model: string | null;
  provider: string | null;
  models: string[];
  input_preview: string | null;
  llm_calls: number;
  known_input_tokens: number | null;
  known_output_tokens: number | null;
  token_unknown_calls: number;
  known_cost_usd: number | null;
  known_cost_source: "reported" | "estimated" | "mixed" | null;
  cost_unknown_calls: number;
}

export interface RunListPage {
  runs: RunListRow[];
  total: number;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface RunListQuery {
  limit: number;
  /** Accepted filter values (RUN_STATUS_FILTER_VALUES); each stands for the statuses in its group. */
  statuses: string[] | null;
  agent?: string;
  model?: string;
  q?: string;
  /** Exact run ids, for enriching rows another endpoint already chose (Search results). */
  ids?: string[];
  since?: number;
  until?: number;
  /** Leaves out the runs that Run Phantom made by sending a prompt itself. */
  agentsOnly: boolean;
  sort: RunListSort;
  order: "asc" | "desc";
  cursor?: { value: number | null; id: string };
  filterKey: string;
  envelope: boolean;
}

export function parseRunListQuery(query: Record<string, unknown>): RunListQuery {
  const rawLimit = queryString(query, "limit", 16);
  const parsedLimit = Number(rawLimit);
  // Legacy callers sent arbitrary limits and were clamped rather than rejected.
  const limit = rawLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), RUN_LIST_LIMITS.maxLimit) : RUN_LIST_LIMITS.defaultLimit;
  const rawStatus = queryString(query, "status", 128);
  let statuses: string[] | null = null;
  if (rawStatus && rawStatus !== "all") {
    statuses = rawStatus.split(",").map(item => item.trim());
    if (statuses.some(item => !RUN_STATUS_FILTER_VALUES.includes(item))) throw new StatsRequestError(`status must be all or a comma-separated list of ${RUN_STATUS_FILTER_VALUES.join(", ")}`);
  }
  const sort = (queryString(query, "sort", 32) || "last_updated_at") as RunListSort;
  if (!RUN_LIST_SORTS.includes(sort)) throw new StatsRequestError(`sort must be one of ${RUN_LIST_SORTS.join(", ")}`);
  const order = queryString(query, "order", 8) || "desc";
  if (order !== "asc" && order !== "desc") throw new StatsRequestError("order must be asc or desc");
  const agent = queryString(query, "agent", AGENT_FILTER_CHARS) || undefined;
  const model = queryString(query, "model") || undefined;
  const q = queryString(query, "q", RUN_LIST_LIMITS.queryChars)?.trim() || undefined;
  const ids = queryIds(query);
  const since = queryTime(query, "since");
  const until = queryTime(query, "until");
  if (since !== undefined && until !== undefined && until <= since) throw new StatsRequestError("until must be later than since");
  const rawAgentsOnly = queryString(query, "agentsOnly", 8);
  if (rawAgentsOnly !== undefined && rawAgentsOnly !== "0" && rawAgentsOnly !== "1") throw new StatsRequestError("agentsOnly must be 0 or 1");
  const agentsOnly = rawAgentsOnly === "1";
  const rawEnvelope = queryString(query, "envelope", 8);
  if (rawEnvelope !== undefined && rawEnvelope !== "0" && rawEnvelope !== "1") throw new StatsRequestError("envelope must be 0 or 1");
  const filterKey = createHash("sha256").update(JSON.stringify([statuses, agent ?? null, model ?? null, q ?? null, since ?? null, until ?? null, sort, order, ids ?? null, ...(agentsOnly ? ["agentsOnly"] : [])])).digest("base64url").slice(0, 16);
  const encoded = queryString(query, "cursor", 1024);
  let cursor: RunListQuery["cursor"];
  if (encoded) {
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("format");
      const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      if (!Array.isArray(parsed) || parsed.length !== 4 || parsed[0] !== 1 || parsed[1] !== filterKey) throw new Error("scope");
      const [, , value, id] = parsed as [number, string, unknown, unknown];
      if ((value !== null && (typeof value !== "number" || !Number.isFinite(value))) || typeof id !== "string" || !id) throw new Error("shape");
      cursor = { value, id };
    } catch { throw new StatsRequestError("cursor is invalid for these filters; request the first page again"); }
  }
  return { limit, statuses, agent, model, q, ids, since, until, agentsOnly, sort, order, cursor, filterKey, envelope: rawEnvelope === "1" };
}

/**
 * `ids` repeats once per run id (`?ids=a&ids=b`), so an id may hold commas; ids follow the import limit of 1024
 * characters. A present but empty list (`?ids=`) selects no runs rather than every run.
 */
function queryIds(query: Record<string, unknown>): string[] | undefined {
  const raw = query.ids;
  if (raw === undefined) return undefined;
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
  const problem = `ids must repeat once per run id: at most ${RUN_LIST_LIMITS.ids} ids of at most ${RUN_LIST_LIMITS.idChars} characters`;
  if (!values || values.length > RUN_LIST_LIMITS.ids || values.some(value => typeof value !== "string" || value.length > RUN_LIST_LIMITS.idChars || value.includes("\0"))) {
    throw new StatsRequestError(problem);
  }
  const ids = [...new Set((values as string[]).filter(Boolean))];
  if (ids.reduce((sum, id) => sum + Buffer.byteLength(id), 0) > RUN_LIST_LIMITS.idBytes) throw new StatsRequestError(`ids must total at most ${RUN_LIST_LIMITS.idBytes} bytes`);
  return ids;
}

function sortValue(row: RunRow, sort: RunListSort): number | null {
  const facts = row.facts;
  switch (sort) {
    case "last_updated_at": return row.last_updated_at;
    case "started_at": return row.started_at;
    case "duration": return facts.durationMs;
    case "cost": return facts.costUsd ?? facts.knownCostUsd;
    case "tokens": return facts.inputTokens === null || facts.outputTokens === null ? null : facts.inputTokens + facts.outputTokens;
    case "errors": return facts.errorCount;
  }
}

/** Total order: known values by direction, unknown values last, then id in the same direction. */
function compare(a: { value: number | null; id: string }, b: { value: number | null; id: string }, order: "asc" | "desc"): number {
  const direction = order === "asc" ? 1 : -1;
  if (a.value !== b.value) {
    if (a.value === null) return 1;
    if (b.value === null) return -1;
    return (a.value - b.value) * direction;
  }
  return a.id === b.id ? 0 : (a.id < b.id ? -1 : 1) * direction;
}

export function toRunListRow(row: RunRow, now: number = Date.now(), runStatus: RunStatus = runRowStatus(row, now).status): RunListRow {
  const facts = row.facts;
  return {
    id: row.id, event_id: row.event_id, name: row.name, event_name: row.event_name, display_name: row.display_name, user_id: row.user_id, convo_id: row.convo_id,
    started_at: row.started_at, last_updated_at: row.last_updated_at, metadata: row.metadata, model: row.legacy_model, finished: facts.finished,
    span_count: facts.spanCount, live_event_count: row.live_event_count, capture_completion: facts.captureCompletion, error_count: facts.errorCount,
    tool_error_count: facts.toolErrorCount, root_failed: facts.rootFailed, run_status: runStatus,
    status: runOutcome(runStatus), agent: runAgent(row), duration_ms: facts.durationMs, input_tokens: facts.inputTokens, output_tokens: facts.outputTokens,
    est_cost_usd: facts.costUsd === null ? null : roundUsd(facts.costUsd), cost_source: facts.costSource, tool_count: facts.toolCount,
    primary_model: facts.primaryModel, provider: facts.provider, models: [...facts.models], input_preview: facts.inputPreview,
    llm_calls: facts.llmCalls, known_input_tokens: facts.knownInputTokens, known_output_tokens: facts.knownOutputTokens, token_unknown_calls: facts.tokenUnknownCalls,
    known_cost_usd: facts.knownCostUsd === null ? null : roundUsd(facts.knownCostUsd), known_cost_source: facts.knownCostSource, cost_unknown_calls: facts.costUnknownCalls,
  };
}

function statusMatches(status: RunStatus, filters: readonly string[]): boolean {
  return filters.some(filter => runStatusFilterMembers(filter).includes(status));
}

/** Each row's derived status, computed at most once per request with one `now`. */
function statusCache(now: number): (row: RunRow) => RunStatus {
  const statuses = new Map<RunRow, RunStatus>();
  return row => {
    let status = statuses.get(row);
    if (status === undefined) statuses.set(row, status = runRowStatus(row, now).status);
    return status;
  };
}

/** The filter half of GET /api/runs: everything except sort, cursor and limit. Status is checked last because deriving it parses metadata. */
export function runMatchesQuery(row: RunRow, query: Pick<RunListQuery, "statuses" | "agent" | "model" | "q" | "since" | "until"> & { ids?: readonly string[] }, statusOf: (row: RunRow) => RunStatus): boolean {
  const needle = query.q?.toLowerCase();
  return (!query.ids || query.ids.includes(row.id))
    && (query.since === undefined || row.started_at >= query.since)
    && (query.until === undefined || row.started_at < query.until)
    && (!query.agent || runAgent(row) === query.agent)
    && (!query.model || runUsesModel(row, query.model))
    && (!needle || [row.id, row.display_name, row.name, row.event_name, runAgent(row), row.facts.inputPreview].some(field => field?.toLowerCase().includes(needle)))
    && (!query.statuses || statusMatches(statusOf(row), query.statuses));
}

/** When every view is time-bounded (the common "last 24 hours" kind), only runs inside the widest bound are read. */
function countSelection(queries: readonly RunListQuery[]): RunSelection {
  const where: string[] = ["1 = 1"];
  const params: number[] = [];
  if (queries.every(query => query.since !== undefined)) { where.push("r.started_at >= ?"); params.push(Math.min(...queries.map(query => query.since!))); }
  if (queries.every(query => query.until !== undefined)) { where.push("r.started_at < ?"); params.push(Math.max(...queries.map(query => query.until!))); }
  return { where: where.join(" AND "), params };
}

/**
 * X-Total-Count for several GET /api/runs filter sets at once. Run facts are loaded once for the whole store,
 * so N saved views cost one aggregate pass instead of N.
 */
export function countRuns(db: Database, dbPath: string, rawQueries: readonly Record<string, unknown>[]): number[] {
  const queries = rawQueries.map(parseRunListQuery);
  if (queries.length === 0) return [];
  const { where, params } = countSelection(queries);
  const rows = readRunWindow(db, dbPath, where, params);
  const statusOf = statusCache(Date.now());
  return queries.map(query => rows.reduce((count, row) => count + (runMatchesQuery(row, query, statusOf) ? 1 : 0), 0));
}

interface RunSelection { where: string; params: (string | number)[] }

function listSelection(query: RunListQuery): RunSelection {
  const where: string[] = ["1 = 1"];
  const params: (string | number)[] = [];
  if (query.ids) {
    where.push(query.ids.length ? `r.id IN (${query.ids.map(() => "?").join(", ")})` : "0 = 1");
    params.push(...query.ids);
  }
  if (query.since !== undefined) { where.push("r.started_at >= ?"); params.push(query.since); }
  if (query.until !== undefined) { where.push("r.started_at < ?"); params.push(query.until); }
  if (query.agentsOnly) where.push(`NOT ${promptOnlySql("r")}`);
  return { where: where.join(" AND "), params };
}

/** Whether choosing the page takes more than the stored start and update times. */
function needsFacts(query: RunListQuery): boolean {
  return !!(query.statuses || query.agent || query.model || query.q) || (query.sort !== "last_updated_at" && query.sort !== "started_at");
}

/** Await before listRuns with the same query, so that a filter over a long history does not block the daemon. */
export async function prepareRunList(db: Database, dbPath: string, rawQuery: Record<string, unknown>, cancelled?: () => boolean): Promise<void> {
  const query = parseRunListQuery(rawQuery);
  if (!needsFacts(query)) return;
  const { where, params } = listSelection(query);
  await prepareRunWindow(db, dbPath, where, params, cancelled);
}

/** Await before countRuns with the same queries. */
export async function prepareRunCounts(db: Database, dbPath: string, rawQueries: readonly Record<string, unknown>[], cancelled?: () => boolean): Promise<void> {
  if (!rawQueries.length) return;
  const { where, params } = countSelection(rawQueries.map(parseRunListQuery));
  await prepareRunWindow(db, dbPath, where, params, cancelled);
}

/** Await before runFacets. */
export async function prepareRunFacets(db: Database, dbPath: string, cancelled?: () => boolean): Promise<void> {
  await prepareRunWindow(db, dbPath, "1 = 1", [], cancelled);
}

export function listRuns(db: Database, dbPath: string, rawQuery: Record<string, unknown>): RunListPage & { envelope: boolean } {
  const query = parseRunListQuery(rawQuery);
  const now = Date.now();
  const statusOf = statusCache(now);
  const { where, params } = listSelection(query);
  const page = needsFacts(query)
    ? pageByFacts(readRunWindow(db, dbPath, where, params), query, statusOf)
    : pageByTime(db, dbPath, where, params, query, query.sort === "started_at" ? "started_at" : "last_updated_at");
  const { rows, total, hasMore, last } = page;
  return {
    runs: rows.map(row => toRunListRow(row, now, statusOf(row))),
    total,
    hasMore,
    nextCursor: hasMore && last ? Buffer.from(JSON.stringify([1, query.filterKey, last.value, last.id])).toString("base64url") : null,
    envelope: query.envelope,
  };
}

interface RunPage { rows: readonly RunRow[]; total: number; hasMore: boolean; last: { value: number | null; id: string } | undefined }

/** Status, agent, model, text and the computed sorts come from run facts, so every candidate run is considered. */
function pageByFacts(candidates: readonly RunRow[], query: RunListQuery, statusOf: (row: RunRow) => RunStatus): RunPage {
  const matching = candidates.filter(row => runMatchesQuery(row, query, statusOf));
  const keyed = matching.map(row => ({ row, value: sortValue(row, query.sort), id: row.id }));
  keyed.sort((a, b) => compare(a, b, query.order));
  const start = query.cursor ? keyed.findIndex(item => compare(item, query.cursor!, query.order) > 0) : 0;
  const remaining = start < 0 ? [] : keyed.slice(start);
  const page = remaining.slice(0, query.limit);
  return { rows: page.map(item => item.row), total: matching.length, hasMore: remaining.length > page.length, last: page[page.length - 1] };
}

/** The default view needs only stored columns to choose its rows, so SQLite picks the page and a long history is not read. */
function pageByTime(db: Database, dbPath: string, where: string, params: readonly (string | number)[], query: RunListQuery, column: "last_updated_at" | "started_at"): RunPage {
  const { total } = db.query(`SELECT COUNT(*) AS total FROM runs r WHERE ${where}`).get(...params) as { total: number };
  const past = query.order === "asc" ? ">" : "<";
  const bounded: (string | number)[] = [...params];
  let page = where;
  if (query.cursor) {
    if (query.cursor.value === null) return { rows: [], total, hasMore: false, last: undefined };
    page += ` AND r.${column} ${past}= ? AND (r.${column} ${past} ? OR r.id ${past} ?)`;
    bounded.push(query.cursor.value, query.cursor.value, query.cursor.id);
  }
  // The limit is written into the statement: SQLite plans a bound one as if every run were wanted, and scans them all.
  const found = readRunWindow(db, dbPath, page, bounded, `r.${column} ${query.order}, r.id ${query.order} LIMIT ${query.limit + 1}`);
  const rows = found.slice(0, query.limit);
  const last = rows[rows.length - 1];
  return { rows, total, hasMore: found.length > rows.length, last: last && { value: last[column], id: last.id } };
}

export interface RunFacets {
  /** Distinct agent names over every run, sorted. */
  agents: string[];
  /** Distinct model ids over every run, sorted. */
  models: string[];
  /** Whether any run is not a sample run, so the first-run setup can be put away. */
  hasOwnRuns: boolean;
}

/** The Runs table's filter choices without sending every run row to the browser. */
export function runFacets(db: Database, dbPath: string): RunFacets {
  const agents = new Set<string>(), models = new Set<string>();
  let hasOwnRuns = false;
  for (const row of readRunWindow(db, dbPath, "1 = 1", [])) {
    const agent = runAgent(row);
    if (agent) agents.add(agent);
    for (const model of row.facts.models) models.add(model);
    if (!hasOwnRuns && !isSampleRun(row)) hasOwnRuns = true;
  }
  return { agents: [...agents].sort(), models: [...models].sort(), hasOwnRuns };
}
