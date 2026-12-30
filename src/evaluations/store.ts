import { parseCapturedAgentDefinitions } from "../agent-definitions";
import { randomUUID, createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, count, sql } from "drizzle-orm";
import { getDrizzleDb } from "../db";
import { evaluation_datasets as datasets, evaluation_revisions as revisions, evaluation_experiments as experiments, evaluation_reviews as reviews, evaluation_case_index as caseIndex, evaluation_baselines as baselines, evaluation_judge_index as judgeIndex } from "../db/schema";
import { canonicalCaseDefinitions, EvaluationError, parseDatasetExport } from "./validation";
import { EVALUATION_LIMITS as L, type Dataset, type DatasetCase, type DatasetRevision, type Experiment, type ExperimentSummary, type GatePolicy, type JudgeSpend, type Review, normalizeEvaluationInput } from "./protocol";
import { MAX_TRIAL_ACQUISITION_BYTES, parseTrialSelection, type TrialRatings } from "./trials";
import { parseDistributionIds } from "./distributions";
import type { PromotionRequest, PromotionReceipt } from "../review-queues/protocol";
import { parsePromotionRequest, canonicalReviewJson, reviewHash, compileReviewCase, ReviewQueueError } from "../review-queues/validation";
import { readReviewQueue, readReviewItem, assertReviewRetention, persistReviewMutation, findReviewPromotion } from "../review-queues/store";
import { markReviewPromoted } from "../review-queues/state";
import { activeLocalEvidenceAttachmentIds } from "./evidence-inventory";
import { removeDatasetExecutions } from "./execution-store";
import { keyMaker } from "./dataset-file";
import { gatePolicyProblem } from "./gate-policy";

export function listDatasets(): Dataset[] {
  return getDrizzleDb().select().from(datasets).orderBy(desc(datasets.created_at)).all()
    .map((row) => ({ id: row.id, name: row.name, latestVersion: row.latest_version, caseCount: row.case_count, createdAt: row.created_at }));
}

export function getRevision(id: string, version?: number): DatasetRevision {
  const db = getDrizzleDb();
  const dataset = db.select().from(datasets).where(eq(datasets.id, id)).get();
  if (!dataset) throw new EvaluationError("Dataset not found", 404);
  const row = db.select().from(revisions).where(and(eq(revisions.dataset_id, id), eq(revisions.version, version ?? dataset.latest_version))).get();
  if (!row) throw new EvaluationError("Dataset revision not found", 404);
  return { datasetId: id, datasetName: dataset.name, version: row.version, hash: row.hash,
    cases: JSON.parse(row.cases), createdAt: row.created_at };
}

export function datasetSettings(id: string): { key: string | null; gate: GatePolicy | null } {
  const row = getDrizzleDb().select({ key: datasets.dataset_key, gate: datasets.gate }).from(datasets).where(eq(datasets.id, id)).get();
  if (!row) throw new EvaluationError("Dataset not found", 404);
  if (row.gate === null) return { key: row.key, gate: null };
  let gate: unknown;
  try { gate = JSON.parse(row.gate); } catch { gate = null; }
  const problem = gatePolicyProblem(gate);
  if (problem !== null) throw new EvaluationError(`The saved gate of this dataset is not valid. ${problem}`, 409);
  return { key: row.key, gate: gate as GatePolicy };
}
export function approvedExperimentId(datasetId: string): string | null {
  return getDrizzleDb().select({ id: baselines.experiment_id }).from(baselines).where(and(eq(baselines.dataset_id, datasetId), isNull(baselines.ended_at))).get()?.id ?? null;
}
/** Existing keys stay, because a repository file refers to them. */
function withKeys(cases: DatasetCase[]): DatasetCase[] {
  const newKey = keyMaker(cases.flatMap(item => item.key ?? []));
  return cases.map(item => item.key === undefined ? { ...item, key: newKey(item.name) } : item);
}
export function createDataset(name: string, drafts: DatasetCase[] = [], settings: { key?: string; gate?: GatePolicy } = {}): DatasetRevision {
  const cases = settings.key === undefined ? drafts : withKeys(drafts);
  const id = randomUUID(), createdAt = Date.now();
  const hash = createHash("sha256").update(canonicalCaseDefinitions(cases)).digest("hex");
  getDrizzleDb().transaction((tx) => {
    if ((tx.select({ n: count() }).from(datasets).get()?.n ?? 0) >= L.MAX_DATASETS) throw new EvaluationError("Dataset limit reached", 409);
    if (settings.key !== undefined && tx.select({ id: datasets.id }).from(datasets).where(eq(datasets.dataset_key, settings.key)).get()) {
      throw new EvaluationError("Another dataset already uses this key", 409);
    }
    tx.insert(datasets).values({ id, name, latest_version: 1, case_count: cases.length, created_at: createdAt,
      dataset_key: settings.key ?? null, gate: settings.gate ? JSON.stringify(settings.gate) : null }).run();
    tx.insert(revisions).values({ dataset_id: id, version: 1, hash, cases: JSON.stringify(cases), created_at: createdAt }).run();
  });
  return { datasetId: id, datasetName: name, version: 1, hash, cases, createdAt };
}

type DatasetTransaction = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];
function appendRevisionInTransaction(tx: DatasetTransaction, id: string, expectedVersion: number, drafts: DatasetCase[]): DatasetRevision {
  const dataset = tx.select().from(datasets).where(eq(datasets.id, id)).get();
  if (!dataset) throw new EvaluationError("Dataset not found", 404);
  if (dataset.latest_version !== expectedVersion) throw new EvaluationError("Dataset changed; reload the latest revision before saving", 409);
  if (dataset.latest_version >= L.MAX_REVISIONS) throw new EvaluationError("Dataset revision limit reached", 409);
  const cases = dataset.dataset_key === null ? drafts : withKeys(drafts), data = JSON.stringify(cases);
  const stored = tx.select({ bytes: sql<number>`coalesce(sum(length(cast(${revisions.cases} as blob))), 0)` }).from(revisions).where(eq(revisions.dataset_id, id)).get()!.bytes;
  if (stored + Buffer.byteLength(data) > L.MAX_REVISION_BYTES) throw new EvaluationError("Dataset revision limit reached", 409);
  const version = dataset.latest_version + 1, createdAt = Date.now();
  const hash = createHash("sha256").update(canonicalCaseDefinitions(cases)).digest("hex");
  tx.insert(revisions).values({ dataset_id: id, version, hash, cases: data, created_at: createdAt }).run();
  tx.update(datasets).set({ latest_version: version, case_count: cases.length }).where(eq(datasets.id, id)).run();
  return { datasetId: id, datasetName: dataset.name, version, hash, cases, createdAt };
}
export function appendRevision(id: string, expectedVersion: number, cases: DatasetCase[]): DatasetRevision {
  return getDrizzleDb().transaction(tx => appendRevisionInTransaction(tx, id, expectedVersion, cases));
}

export function deleteDataset(id: string): void {
  const db = getDrizzleDb();
  db.transaction(tx => {
    removeDatasetExecutions(db.$client, id);
    if (!tx.delete(datasets).where(eq(datasets.id, id)).returning({ id: datasets.id }).get()) throw new EvaluationError("Dataset not found", 404);
  }, { behavior: "immediate" });
}

function summarize(experiment: Experiment): ExperimentSummary {
  const { results: _results, ...summary } = experiment;
  return summary;
}
function validateFrozenDefinitions(experiment: Experiment): void {
  for (const result of experiment.results) if (result.snapshot.agentDefinitions !== undefined) {
    try { parseCapturedAgentDefinitions(result.snapshot.agentDefinitions); }
    catch { throw new EvaluationError("Frozen definition provenance is invalid", 409); }
  }
}
function encoded(experiment: Experiment): string {
  validateFrozenDefinitions(experiment);
  const data = JSON.stringify(experiment);
  if (Buffer.byteLength(data) > L.MAX_EXPERIMENT) throw new EvaluationError("Experiment exceeds the retained result size limit", 413);
  return data;
}

type Transaction = Pick<DatasetTransaction, "select">;
const batchOf = sql<string | null>`json_extract(${experiments.summary}, '$.batch.id')`;
const daemonStarted = ({ batch, derivedFrom, origin }: Pick<Experiment, "batch" | "derivedFrom" | "origin">) => !!(batch || derivedFrom || origin);
/** Active experiments that a person started. Those of the daemon wait in its own queue. */
export function activeStarts(db: Transaction = getDrizzleDb()): number {
  return db.select({ summary: experiments.summary }).from(experiments).where(inArray(experiments.status, ["queued", "running"])).all()
    .filter(row => !daemonStarted(JSON.parse(row.summary))).length;
}
/**
 * The oldest finished experiments to remove, or null when too few may go. An approved baseline and its newest regrade
 * stay, and the passes of one batch leave together, because a batch without one of its passes decides nothing.
 */
function evictable(tx: Transaction, needed: number, newBatch: string | undefined): string[] | null {
  const kept = new Set<string>(activeLocalEvidenceAttachmentIds(getDrizzleDb().$client, "experiment"));
  const rows = tx.select({ id: experiments.id, status: experiments.status, batch: batchOf, source: sql<string | null>`json_extract(${experiments.summary}, '$.derivedFrom.experimentId')` })
    .from(experiments).orderBy(asc(experiments.created_at)).all();
  for (const { experimentId } of tx.select({ experimentId: baselines.experiment_id }).from(baselines).where(isNull(baselines.ended_at)).all()) {
    kept.add(experimentId);
    const regrade = rows.filter(row => row.source === experimentId && row.status === "completed").at(-1);
    if (regrade) kept.add(regrade.id);
  }
  const groups = new Map<string, typeof rows>();
  for (const row of rows) { const group = row.batch ?? row.id; groups.set(group, [...groups.get(group) ?? [], row]); }
  const victims: string[] = [];
  for (const [group, passes] of groups) {
    if (victims.length >= needed) break;
    if (group === newBatch || passes.some(row => kept.has(row.id) || row.status !== "completed" && row.status !== "cancelled")) continue;
    victims.push(...passes.map(row => row.id));
  }
  return victims.length < needed ? null : victims;
}
/** Every saved pass of one batch, in pass order. */
export function batchPasses(batchId: string): Experiment[] {
  return getDrizzleDb().select({ data: experiments.data }).from(experiments).where(eq(batchOf, batchId)).all()
    .map(row => { const experiment = JSON.parse(row.data) as Experiment; validateFrozenDefinitions(experiment); return corrected(experiment); })
    .sort((a, b) => (a.batch?.pass ?? 0) - (b.batch?.pass ?? 0));
}
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export function indexCases(tx: DatasetTransaction, experiment: Experiment): void {
  const shared = { experiment_id: experiment.id, dataset_id: experiment.datasetId, version: experiment.datasetVersion, created_at: experiment.createdAt,
    batch_id: experiment.batch?.id ?? null, pass: experiment.batch?.pass ?? null };
  const rows = [...experiment.results.map((result): typeof caseIndex.$inferInsert => {
    const { snapshot: { metrics, origin }, checks, status } = result;
    return { ...shared, case_id: result.caseId, status, missing_reason: null, run_id: result.runId, origin: experiment.origin ?? origin ?? "agentRun",
      definition_digest: sha256(canonicalCaseDefinitions([result.case])), input_digest: result.case.input === null ? null : sha256(normalizeEvaluationInput(result.case.input)),
      duration_ms: metrics.durationMs, total_tokens: metrics.totalTokens, first_failure: checks.find(check => check.status === "fail")?.reason ?? null,
      evaluator_versions: JSON.stringify([...new Set(checks.map(check => check.evaluatorVersion))]) };
  }), ...(experiment.partial?.missing ?? []).map(({ caseId, reason }): typeof caseIndex.$inferInsert => ({ ...shared, case_id: caseId, status: null, missing_reason: reason,
    origin: experiment.origin ?? "agentRun", evaluator_versions: "[]" }))];
  if (rows.length) tx.insert(caseIndex).values(rows).onConflictDoNothing().run();
  // A reused answer keeps the date of its original, so reusing one never extends how long it counts.
  const judged = experiment.results.flatMap(({ caseId, checks }) => checks.flatMap((check, index) => check.judgeKey && !check.reusedFrom && check.status !== "inconclusive"
    ? { judge_key: check.judgeKey, experiment_id: experiment.id, case_id: caseId, check_index: index, judged_at: experiment.completedAt ?? experiment.createdAt } : []));
  if (judged.length) tx.insert(judgeIndex).values(judged).onConflictDoNothing().run();
}

export function insertExperiment(experiment: Experiment, token: string): void {
  const data = encoded(experiment);
  getDrizzleDb().transaction((tx) => {
    if (!daemonStarted(experiment) && activeStarts(tx) >= L.MAX_ACTIVE_JOBS) throw new EvaluationError("Two experiments are already queued or running", 409);
    const total = tx.select({ n: count() }).from(experiments).get()?.n ?? 0;
    if (total >= L.MAX_EXPERIMENTS) {
      const victims = evictable(tx, total - L.MAX_EXPERIMENTS + 1, experiment.batch?.id);
      if (!victims) throw new EvaluationError("Experiment retention is full", 409);
      tx.delete(experiments).where(inArray(experiments.id, victims)).run();
    }
    tx.insert(experiments).values({ id: experiment.id, status: experiment.status, job_token: token, completed_checks: 0,
      data, summary: JSON.stringify(summarize(experiment)), created_at: experiment.createdAt, completed_at: null }).run();
  });
}

export function getExperimentRecord(id: string) {
  const row = getDrizzleDb().select().from(experiments).where(eq(experiments.id, id)).get();
  if (!row) throw new EvaluationError("Experiment not found", 404);
  const experiment = JSON.parse(row.data) as Experiment; validateFrozenDefinitions(experiment);
  return { experiment, token: row.job_token, completedChecks: row.completed_checks };
}
/** What is known about saved results before it could be written. Every reader of a result goes through it. */
export interface ReadCorrection { runIds: () => string[]; correct: (experiment: Experiment) => void }
let correction: ReadCorrection | null = null;
export function correctReads(value: ReadCorrection | null): void { correction = value; }
function corrected(experiment: Experiment): Experiment { correction?.correct(experiment); return experiment; }
export function getExperiment(id: string): Experiment { return corrected(getExperimentRecord(id).experiment); }
export function readExperimentSelection(ids: string[], consume: (experiment: Experiment) => void): TrialRatings {
  parseTrialSelection({ experimentIds: ids });
  const ratings: TrialRatings = new Map();
  readFrozenSelection(ids, consume, ratings);
  return ratings;
}
export function readDistributionSelection(ids: string[], consume: (experiment: Experiment) => void): void {
  readFrozenSelection(parseDistributionIds(ids), consume);
}
function readFrozenSelection(ids: string[], consume: (experiment: Experiment) => void, ratings?: TrialRatings): void {
  getDrizzleDb().transaction(tx => {
    const bound = tx.select({ count: count(), bytes: sql<number>`coalesce(sum(length(cast(${experiments.data} as blob))), 0)`, largest: sql<number>`coalesce(max(length(cast(${experiments.data} as blob))), 0)` })
      .from(experiments).where(inArray(experiments.id, ids)).get()!;
    if (bound.count !== ids.length) throw new EvaluationError("Experiment not found", 404);
    if (bound.bytes > MAX_TRIAL_ACQUISITION_BYTES) throw new EvaluationError("Selected experiment evidence exceeds 64 MiB", 413);
    if (!Number.isSafeInteger(bound.bytes) || bound.largest > L.MAX_EXPERIMENT) throw new EvaluationError("Individual experiment evidence exceeds 4 MiB", 413);
    for (const id of ids) {
      const row = tx.select({ data: experiments.data }).from(experiments).where(eq(experiments.id, id)).get()!;
      let experiment: Experiment;
      try { experiment = JSON.parse(row.data) as Experiment; }
      catch { throw new EvaluationError("Frozen experiment evidence is invalid", 409); }
      validateFrozenDefinitions(experiment);
      consume(corrected(experiment));
    }
    if (!ratings) return;
    // Read only the ratings in the same snapshot, using the review history's tie breaker.
    const rows = tx.select({ experimentId: reviews.experiment_id, caseId: reviews.case_id, rating: reviews.rating })
      .from(reviews).where(inArray(reviews.experiment_id, ids)).orderBy(desc(reviews.created_at), desc(reviews.id)).limit(L.MAX_REVIEWS + 1).all();
    if (rows.length > L.MAX_REVIEWS) throw new EvaluationError("Review population exceeds retention limits", 413);
    for (const { experimentId, caseId, rating } of rows) {
      if (rating !== "pass" && rating !== "fail") throw new EvaluationError("Stored review rating is invalid", 409);
      const latest = ratings.get(experimentId) ?? new Map<string, Review["rating"]>();
      if (!latest.has(caseId)) latest.set(caseId, rating);
      ratings.set(experimentId, latest);
    }
  });
}
export function listExperiments(): ExperimentSummary[] {
  const runIds = correction?.runIds() ?? [];
  const doubted = new Set(!runIds.length ? [] : (getDrizzleDb().$client.query("SELECT DISTINCT experiment_id id FROM evaluation_case_index WHERE run_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(runIds)) as Array<{ id: string }>).map(row => row.id));
  return getDrizzleDb().select({ summary: experiments.summary }).from(experiments).orderBy(desc(experiments.created_at)).limit(L.MAX_EXPERIMENTS).all()
    .map((row) => { const summary = JSON.parse(row.summary) as ExperimentSummary; if (!doubted.has(summary.id)) return summary;
      // A damaged record must not take the whole list with it.
      try { return summarize(getExperiment(summary.id)); } catch { return { ...summary, verdict: "inconclusive" as const }; } });
}
/** Totals across every stored experiment summary; summaries frozen before judge usage recording are counted, not guessed. */
export function judgeSpendTotals(): { experiments: number; experimentsWithJudgeCalls: number; experimentsWithoutUsageRecord: number; spend: JudgeSpend | null } {
  const rows = getDrizzleDb().select({ summary: experiments.summary }).from(experiments).all();
  const spends: JudgeSpend[] = [];
  let withoutRecord = 0;
  for (const row of rows) {
    let summary: { summary?: { judgeSpend?: unknown } };
    try { summary = JSON.parse(row.summary); } catch { withoutRecord++; continue; }
    const spend = summary.summary?.judgeSpend;
    if (spend && typeof spend === "object" && typeof (spend as JudgeSpend).calls === "number") spends.push(spend as JudgeSpend); else withoutRecord++;
  }
  if (!spends.length) return { experiments: rows.length, experimentsWithJudgeCalls: 0, experimentsWithoutUsageRecord: withoutRecord, spend: null };
  const sum = (pick: (spend: JudgeSpend) => number | null): number | null => {
    const known = spends.map(pick).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return known.length ? known.reduce((total, value) => total + value, 0) : null;
  };
  return { experiments: rows.length, experimentsWithJudgeCalls: spends.length, experimentsWithoutUsageRecord: withoutRecord, spend: {
    calls: sum(spend => spend.calls) ?? 0, costKnownCalls: sum(spend => spend.costKnownCalls) ?? 0, costUnavailableCalls: sum(spend => spend.costUnavailableCalls) ?? 0,
    costUsd: sum(spend => spend.costUsd), inputTokens: sum(spend => spend.inputTokens), outputTokens: sum(spend => spend.outputTokens),
    cacheReadTokens: sum(spend => spend.cacheReadTokens), cacheWriteTokens: sum(spend => spend.cacheWriteTokens), reasoningTokens: sum(spend => spend.reasoningTokens) } };
}
export function activeExperiments() {
  return getDrizzleDb().select({ id: experiments.id }).from(experiments).where(inArray(experiments.status, ["queued", "running"])).all();
}

/** All progress and terminal writes compare the job token and require a nonterminal row. */
export function updateExperiment(experiment: Experiment, token: string, completedChecks: number): boolean {
  const data = encoded(experiment);
  return getDrizzleDb().transaction(tx => {
    const updated = tx.update(experiments).set({ data, summary: JSON.stringify(summarize(experiment)), status: experiment.status,
      completed_checks: completedChecks, completed_at: experiment.completedAt })
      .where(and(eq(experiments.id, experiment.id), eq(experiments.job_token, token), inArray(experiments.status, ["queued", "running"])))
      .returning({ id: experiments.id }).all().length === 1;
    if (updated && experiment.status === "completed") indexCases(tx, experiment);
    return updated;
  });
}

/** For finished work only, when what it was decided on turned out not to be everything. Call it inside a transaction. */
export function amendExperiment(experiment: Experiment): void {
  const data = encoded(experiment);
  getDrizzleDb().transaction(tx => {
    tx.update(experiments).set({ data, summary: JSON.stringify(summarize(experiment)) }).where(eq(experiments.id, experiment.id)).run();
    if (experiment.status !== "completed") return;
    tx.delete(caseIndex).where(eq(caseIndex.experiment_id, experiment.id)).run();
    indexCases(tx, experiment);
  });
}

export function listReviews(experimentId: string): Review[] {
  getExperiment(experimentId);
  return getDrizzleDb().select().from(reviews).where(eq(reviews.experiment_id, experimentId)).orderBy(desc(reviews.created_at), desc(reviews.id)).all()
    .map((row) => ({ id: row.id, experimentId: row.experiment_id, caseId: row.case_id, rating: row.rating as Review["rating"], note: row.note, createdAt: row.created_at }));
}
export function addReview(experimentId: string, draft: { caseId: string; rating: Review["rating"]; note: string }): Review {
  const experiment = getExperiment(experimentId);
  if (!experiment.results.some((result) => result.caseId === draft.caseId)) throw new EvaluationError("Review case is not part of this experiment", 400);
  return getDrizzleDb().transaction((tx) => {
    const previous = tx.select({ createdAt: reviews.created_at }).from(reviews).orderBy(desc(reviews.created_at)).limit(1).get();
    const review: Review = { id: randomUUID(), experimentId, ...draft, createdAt: Math.max(Date.now(), (previous?.createdAt ?? 0) + 1) };
    tx.insert(reviews).values({ id: review.id, experiment_id: experimentId, case_id: review.caseId, rating: review.rating, note: review.note, created_at: review.createdAt }).run();
    const old = tx.select({ id: reviews.id }).from(reviews).orderBy(desc(reviews.created_at), desc(reviews.id)).limit(L.MAX_REVIEWS).offset(L.MAX_REVIEWS).all();
    if (old.length) tx.delete(reviews).where(inArray(reviews.id, old.map((row) => row.id))).run();
    return review;
  });
}

/** Local curation is one publication: dataset revision, terminal items, and retry receipt. */
export function promoteApprovedReviewItems(rawRequest: PromotionRequest): PromotionReceipt {
  const request = parsePromotionRequest(rawRequest);
  return getDrizzleDb().transaction(tx => {
    const previous = findReviewPromotion(request.queueId, request.idempotencyKey);
    if (previous) {
      if (reviewHash(previous.request) !== reviewHash(request)) throw new ReviewQueueError("idempotency_conflict", "Promotion identity changed; use the original request for retry", 409);
      return previous.receipt;
    }
    const queue = readReviewQueue(request.queueId);
    const dataset = tx.select().from(datasets).where(eq(datasets.id, request.datasetId)).get();
    if (!dataset) throw new EvaluationError("Dataset not found", 404);
    if (dataset.latest_version !== request.expectedDatasetVersion) throw new ReviewQueueError("revision_conflict", "Dataset changed; retain selection and reload the latest revision", 409);
    const row = tx.all<{ cases: string | null; hash: string }>(sql`SELECT CASE WHEN length(CAST(cases AS BLOB))<=${L.MAX_REQUEST} THEN cases END AS cases,hash
      FROM evaluation_revisions WHERE dataset_id=${request.datasetId} AND version=${request.expectedDatasetVersion}`)[0];
    if (!row || row.cases === null) throw new ReviewQueueError("integrity_conflict", "Dataset revision is unavailable within its byte limit", 409);
    const priorCases: DatasetCase[] = JSON.parse(row.cases);
    if (!Array.isArray(priorCases) || priorCases.length > L.MAX_CASES || priorCases.length + request.items.length > L.MAX_CASES
      || createHash("sha256").update(canonicalCaseDefinitions(priorCases)).digest("hex") !== row.hash) throw new ReviewQueueError("integrity_conflict", "Dataset revision or case budget is invalid", 409);
    const items = request.items.map(ref => {
      const item = readReviewItem(request.queueId, ref.itemId, queue.schema);
      if (item.revision !== ref.expectedRevision || item.state !== "approved") throw new ReviewQueueError("revision_conflict", "Approved review item changed before promotion", 409);
      return item;
    });
    const additions = items.map(item => compileReviewCase(queue.id, item.id, queue.schema, item.draft, item.source));
    if (additions.some(item => priorCases.some(prior => prior.id === item.id))) throw new ReviewQueueError("revision_conflict", "A curated case already exists in this dataset", 409);
    const cases = [...priorCases, ...additions];
    const portable = { format: "runphantom-evaluations/v1", name: dataset.name,
      cases: cases.map(({ name, input, tags, rules }) => ({ name, ...(input === null ? {} : { input }), tags, rules })) };
    parseDatasetExport(portable);
    if (Buffer.byteLength(JSON.stringify(portable, null, 2)) > L.MAX_REQUEST || Buffer.byteLength(JSON.stringify(cases)) > L.MAX_REQUEST) throw new EvaluationError("Dataset exceeds the portable size limit", 413);
    const requestJson = canonicalReviewJson(request);
    assertReviewRetention(Buffer.byteLength(requestJson), 0, 0, 1);
    const revision = appendRevisionInTransaction(tx, dataset.id, request.expectedDatasetVersion, cases);
    const receipt: PromotionReceipt = { promotionId: reviewHash([queue.id, request.idempotencyKey]), datasetId: dataset.id,
      datasetVersion: revision.version, datasetHash: revision.hash, itemIds: items.map(item => item.id), caseIds: additions.map(item => item.id), createdAt: revision.createdAt };
    const resultJson = canonicalReviewJson(receipt);
    assertReviewRetention(Buffer.byteLength(requestJson) + Buffer.byteLength(resultJson), 0, 0, 1);
    for (const item of items) persistReviewMutation(markReviewPromoted(item, queue.schema, item.revision,
      { datasetId: dataset.id, datasetVersion: revision.version }, Math.max(revision.createdAt, item.updatedAt)), item.revision);
    tx.run(sql`INSERT INTO review_queue_promotions(id,queue_id,idempotency_key,request_hash,request_json,dataset_id,dataset_version,dataset_hash,result_json,created_at)
      VALUES(${receipt.promotionId},${queue.id},${request.idempotencyKey},${reviewHash(request)},${requestJson},${receipt.datasetId},${receipt.datasetVersion},${receipt.datasetHash},${resultJson},${receipt.createdAt})`);
    return receipt;
  }, { behavior: "immediate" });
}
