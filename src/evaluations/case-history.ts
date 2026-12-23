import { getDrizzleDb } from "../db";
import { foldPasses } from "./batch-fold";
import type { HistoryChange, MarkedCaseHistory, MarkedHistoryEntry } from "./experiments-protocol";
import { normalizeEvaluationInput, type BatchResult, type CaseHistoryEntry, type DatasetHistory, type Experiment, type ExperimentSummary, type Status } from "./protocol";
import * as store from "./store";
import { EvaluationError, parseId } from "./validation";

export const MAX_HISTORY = 50;
const INDEX_STEP = 20;

export function parseLimit(value: unknown, standard: number): number {
  if (value === undefined) return standard;
  if (typeof value !== "string" || !/^[1-9]\d?$/.test(value) || Number(value) > MAX_HISTORY) throw new EvaluationError(`limit must be between 1 and ${MAX_HISTORY}`);
  return Number(value);
}

/** Experiments saved before the index existed are added a few at a time. Returns how many are still left out. */
export function indexOlder(datasetId: string): number {
  const db = getDrizzleDb(), missing = `FROM evaluation_experiments e WHERE e.status='completed' AND json_extract(e.summary,'$.datasetId')=? AND NOT EXISTS(SELECT 1 FROM evaluation_case_index i WHERE i.experiment_id=e.id)`;
  for (const { id } of db.$client.query(`SELECT e.id ${missing} ORDER BY e.created_at DESC LIMIT ${INDEX_STEP}`).all(datasetId) as Array<{ id: string }>) {
    // A record that can no longer be read stays in the count, so the page never claims to be complete.
    try { const experiment = store.getExperiment(id); db.transaction(tx => { store.indexCases(tx, experiment); }); } catch (cause) { if (!(cause instanceof EvaluationError || cause instanceof SyntaxError || cause instanceof TypeError)) throw cause; }
  }
  return (db.$client.query(`SELECT count(*) n ${missing}`).get(datasetId) as { n: number }).n;
}

interface Row { experiment_id: string; created_at: number; version: number; status: Status; run_id: string; duration_ms: number | null; total_tokens: number | null; first_failure: string | null; evaluator_versions: string; origin: CaseHistoryEntry["origin"]; summary: string }

export function caseHistory(datasetId: string, caseId: string, limit: number): MarkedCaseHistory {
  const latest = store.getRevision(parseId(datasetId)); parseId(caseId);
  const db = getDrizzleDb().$client, notIndexed = indexOlder(datasetId);
  const rows = db.query(`SELECT i.*,e.summary FROM evaluation_case_index i JOIN evaluation_experiments e ON e.id=i.experiment_id
    WHERE i.dataset_id=? AND i.case_id=? AND i.status IS NOT NULL ORDER BY i.created_at DESC,i.pass DESC,i.experiment_id DESC LIMIT ?`).all(datasetId, caseId, limit + 1) as Row[];
  const definitions = new Map<number, { name: string; input: string | null; rules: string } | null>();
  const definition = (version: number) => {
    if (!definitions.has(version)) {
      const row = db.query(`SELECT json_extract(c.value,'$.name') name,json_extract(c.value,'$.input') input,json_extract(c.value,'$.rules') rules FROM evaluation_revisions r,json_each(r.cases) c
        WHERE r.dataset_id=? AND r.version=? AND json_extract(c.value,'$.id')=?`).get(datasetId, version, caseId) as { name: string; input: string | null; rules: string } | null;
      definitions.set(version, row && { ...row, input: row.input === null ? null : normalizeEvaluationInput(row.input) });
    }
    return definitions.get(version)!;
  };
  const known = latest.cases.find(item => item.id === caseId)?.name ?? (rows[0] ? definition(rows[0].version)?.name : undefined);
  if (known === undefined) throw new EvaluationError("Case not found", 404);
  const entries = rows.map((row, index): MarkedHistoryEntry => {
    const summary = JSON.parse(row.summary) as ExperimentSummary, older = rows[index + 1], changes: HistoryChange[] = [];
    if (older) {
      const now = definition(row.version), before = definition(older.version);
      if (now?.input !== before?.input) changes.push("input");
      if (now?.rules !== before?.rules) changes.push("checks");
      else if (row.evaluator_versions !== older.evaluator_versions) changes.push("versions");
    }
    return { experimentId: row.experiment_id, experimentName: summary.name, createdAt: row.created_at, version: row.version, status: row.status, runId: row.run_id,
      durationMs: row.duration_ms, totalTokens: row.total_tokens, firstFailure: row.first_failure, definitionChanged: changes.includes("input") || changes.includes("checks"),
      evaluatorVersions: JSON.parse(row.evaluator_versions) as string[], partial: !!summary.partial, derivedFrom: summary.derivedFrom?.experimentId ?? null, origin: row.origin, changes,
      ...(summary.batch && summary.batch.passes > 1 ? { batch: { pass: summary.batch.pass, passes: summary.batch.passes } } : {}) };
  });
  return { caseId, caseName: known, entries: entries.slice(0, limit), notIndexed, hasMore: rows.length > limit };
}

/** A result of running the agent on every case. Regrades look at old runs again, so they are no new point in time. The proof of a fix is about one failure, also when the dataset has no other case. */
export const isFullRun = ({ status, error, partial, derivedFrom, origin, batch }: Pick<Experiment, "status" | "error" | "partial" | "derivedFrom" | "origin" | "batch">): boolean =>
  status === "completed" && error === null && !partial && !derivedFrom && !origin && !batch?.proof;

/** Newest first, one entry per batch. A batch is listed only when every pass is there and finished. */
export function fullRuns(datasetId: string, summaries: readonly ExperimentSummary[] = store.listExperiments()): ExperimentSummary[] {
  const own = summaries.filter(item => item.datasetId === datasetId), seen = new Set<string>();
  return own.filter(item => {
    if (!isFullRun(item)) return false;
    if (!item.batch) return true;
    if (seen.has(item.batch.id)) return false;
    seen.add(item.batch.id);
    return own.filter(other => other.batch?.id === item.batch!.id && isFullRun(other)).length === item.batch.passes;
  });
}

/** Marks a case that was asked for and never started, because the run stopped before it. */
export const NOT_STARTED = "The run stopped before this case.";
/**
 * The newest run that was meant for every case and is not running any more, also one that broke or was stopped. It is newer than any
 * result before it, so it must not hide behind one that passed. Runs that a person picked for some cases say nothing about the
 * others, so they count only with a failure. `summaries` come from `listWithBatches`.
 */
export function latestRun(datasetId: string, summaries: readonly ExperimentSummary[]): ExperimentSummary | undefined {
  const active = ({ status }: ExperimentSummary) => status === "queued" || status === "running";
  return summaries.find(item => item.datasetId === datasetId && !item.derivedFrom && !item.origin && !item.batch?.proof && !active(item) && item.batchResult?.state !== "running"
    && !item.partial?.missing.some(({ reason, detail }) => reason === "notSelected" && detail !== NOT_STARTED) && (!item.partial || !!item.batch || item.summary.fail > 0));
}

/** Steps that arrive after the grading take a finished result back, and that always changes the counts of its pass. */
export const passState = (batchId: string, summaries: readonly ExperimentSummary[]): string => JSON.stringify([batchId, ...summaries.filter(item => item.batch?.id === batchId).map(({ id, summary }) => [id, summary])]);
type Verdicts = Map<string, Status>;
/** Folding ten passes means reading them all, so the answer is kept until a count of one of them changes. */
const folded = new Map<string, Verdicts>();
const MAX_FOLDED = 200;
export function forgetHistory(): void { folded.clear(); }
function batchVerdicts(batchId: string, summaries: readonly ExperimentSummary[]): Verdicts {
  const key = passState(batchId, summaries);
  let verdicts = folded.get(key);
  if (!verdicts) {
    const fold = foldPasses(store.batchPasses(batchId));
    verdicts = new Map(fold.cases.map(item => [item.caseId, fold.problem ? "inconclusive" : item.status]));
    if (folded.size >= MAX_FOLDED) folded.delete(folded.keys().next().value!);
    folded.set(key, verdicts);
  }
  return verdicts;
}

/** The verdicts of one result. A batch counts each case once, and a case without a run is unknown. */
export function verdictCounts(item: ExperimentSummary, summaries: readonly ExperimentSummary[]): Record<Status, number> & { total: number } {
  if (!item.batch) { const { pass, fail, inconclusive, total } = item.summary; return { pass, fail, inconclusive, total }; }
  const counts = { pass: 0, fail: 0, inconclusive: 0, total: 0 };
  for (const status of batchVerdicts(item.batch.id, summaries).values()) { counts[status]++; counts.total++; }
  return counts;
}

/** The saved experiments, with the state of its whole batch on every pass. One finished pass must not read as a finished batch. */
export function listWithBatches(): ExperimentSummary[] {
  const summaries = store.listExperiments(), results = new Map<string, BatchResult>();
  const ids = new Set(summaries.flatMap(({ batch }) => batch && batch.passes > 1 ? [batch.id] : []));
  if (!ids.size) return summaries;
  const running = new Set((getDrizzleDb().$client.query("SELECT id FROM dataset_execution_batches WHERE status='running' AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...ids])) as Array<{ id: string }>).map(row => row.id));
  for (const id of ids) {
    const own = summaries.filter(item => item.batch?.id === id), saved = own.filter(item => item.status === "completed" && item.error === null).length;
    const state = running.has(id) || own.some(item => item.status === "queued" || item.status === "running") ? "running" : saved === own[0].batch!.passes ? "finished" : "stopped";
    // A batch that is not finished decides nothing, so its passes are not read.
    results.set(id, { state, saved, ...(state === "finished" ? verdictCounts(own[0], summaries) : { pass: 0, fail: 0, inconclusive: own[0].summary.total, total: own[0].summary.total }) });
  }
  return summaries.map(item => { const batchResult = item.batch && results.get(item.batch.id); return batchResult ? { ...item, batchResult } : item; });
}

/**
 * What stands for a full run now: the newest finished result on the current checks among the run and its regrades. When none
 * covers them, the newest finished one, which is then what is out of date. Regrades of the approved baseline stand for the
 * baseline and never for a newer result.
 */
export function currentResult(run: ExperimentSummary, summaries: readonly ExperimentSummary[], baselineId: string | null, isOutdated: (item: ExperimentSummary) => boolean): ExperimentSummary {
  const passes = ({ id, batch }: ExperimentSummary) => batch ? summaries.filter(item => item.batch?.id === batch.id) : summaries.filter(item => item.id === id);
  const family = new Set(passes(run).map(item => item.id)), whole = [run];
  // Oldest first, so a regrade of a regrade finds its source.
  for (const item of [...summaries].reverse()) {
    const source = item.derivedFrom?.experimentId;
    if (source === undefined || source === baselineId || !family.has(source)) continue;
    family.add(item.id);
    const own = passes(item);
    if (own.length === (item.batch?.passes ?? 1) && own.every(pass => pass.status === "completed" && pass.error === null)) whole.push(item);
  }
  whole.reverse();
  // All of these grade the same captured runs, so none of them can be compared with a baseline among them.
  const approved = whole.find(item => item.id === baselineId);
  return approved && !isOutdated(approved) ? approved : whole.find(item => !isOutdated(item)) ?? whole[0];
}

export function datasetHistory(datasetId: string, limit: number, summaries: readonly ExperimentSummary[] = store.listExperiments()): DatasetHistory {
  store.datasetSettings(parseId(datasetId));
  const chosen = fullRuns(datasetId, summaries).slice(0, limit), columns = chosen.map((item): Verdicts => {
    if (item.batch) return batchVerdicts(item.batch.id, summaries);
    const rows = getDrizzleDb().$client.query("SELECT case_id,status FROM evaluation_case_index WHERE experiment_id=? AND status IS NOT NULL").all(item.id) as Array<{ case_id: string; status: Status }>;
    // Not indexed yet. The record itself has the same answer.
    return new Map(rows.length ? rows.map(row => [row.case_id, row.status]) : store.getExperiment(item.id).results.map(result => [result.caseId, result.status]));
  });
  const ids = new Set(columns.flatMap(column => [...column.keys()]));
  return { experiments: chosen.map(({ id, name, datasetVersion: version, createdAt }, index) => ({ id, name, version, createdAt, pass: [...columns[index].values()].filter(status => status === "pass").length, total: columns[index].size })),
    cases: [...ids].map(caseId => ({ caseId, statuses: columns.map(column => column.get(caseId) ?? null) })) };
}
