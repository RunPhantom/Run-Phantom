import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { countRuns, foldPasses, MAX_PASSES, runsNeeded, runsVerdict } from "./batch-fold";
import type { CapturedCase } from "./execution-coordinator";
import { EXECUTION_LIMITS as L, type ExecutionRequest } from "./execution-protocol";
import type { AdmittedPass, ExecutionRuntime } from "./execution-runtime";
import { parseExecutionRequest, parseTraceWait } from "./executor";
import { getReplayTraces } from "../replay-map";
import { changedSince, withdrawResults, type GradedTrace } from "./late-steps";
import type { BatchRequest, DatasetCase, DatasetRevision, ExecutionBatch, Experiment, GatePolicy, JudgeConsent, MissingReason, Status } from "./protocol";
import { pendingCase, type EvaluationService } from "./service";
import { sanitizeSnapshotText } from "./snapshot";
import type { SpendLedger } from "./spend";
import { batchPasses, datasetSettings, getExperiment } from "./store";
import { boundedText, EvaluationError, fields, object, parseId, parseJudgeConsent } from "./validation";

interface Row { id: string; operation_key: string; request_digest: string; status: ExecutionBatch["status"]; execution_ids: string; experiment_ids: string; record: string | null; created_at: number }
/** Everything a clear must remove. The IDs and the digest stay in their own columns. */
interface BatchRecord {
  datasetId: string; version: number; datasetHash: string; endpointName: string; runsPerCase: number; minPassing: number; mustPassTags: string[];
  name: string; omittedCases: number; rerunOf: string | null; completedAt: number | null; problem: string | null;
  cases: Array<{ id: string; name: string; tags: string[] }>;
  /** What was graded: the pass, the case and its trace at that moment. `late` stays, also when the trace is deleted afterwards. */
  graded: Array<{ pass: number; caseId: string; late?: true } & GradedTrace>;
}
export interface BatchContext { database: Database; evaluations: EvaluationService; executions: ExecutionRuntime; spend: SpendLedger }

const FIELDS = ["datasetId", "version", "datasetHash", "endpointName", "policyDigest", "operationKey", "runsPerCase", "minPassing", "concurrency", "callTimeoutMs", "traceWaitMs",
  "allowSideEffects", "allowRepeatSideEffects", "judgeConsent", "caseIds", "rerunFailedFrom", "name"];
/** More batches than the profile keeps experiments of. */
const WATCHED_BATCHES = 200;
const SLOT_POLL_MS = 500, WITHDRAW_POLL_MS = 500, RECENT = 10;
export const BATCH_LIMITS = { MIN_CALL_MS: 100, MAX_CALL_MS: 120_000, BODY_BYTES: 16 * 1024 } as const;

function whole(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new EvaluationError(`${label} must be a whole number from ${min} to ${max.toLocaleString("en-US")}`);
  return value;
}
export function parseBatchRequest(body: unknown): BatchRequest {
  const value = object(body, "Batch request");
  fields(value, FIELDS, "Batch request");
  if (Object.values(value).some(item => item === null)) throw new EvaluationError("Batch settings cannot be null");
  const { runsPerCase: runs, minPassing, callTimeoutMs, traceWaitMs, allowRepeatSideEffects, judgeConsent, caseIds, rerunFailedFrom, name, ...rest } = value;
  // The shared parser checks the identity, the policy and the consent exactly as it does for a single execution.
  const { datasetId, version, datasetHash, endpointName, policyDigest, operationKey, concurrency } = parseExecutionRequest({ ...rest });
  const runsPerCase = whole(runs, "Runs per case", 1, MAX_PASSES), wait = parseTraceWait(traceWaitMs);
  if (runsPerCase > 1 ? allowRepeatSideEffects !== true : allowRepeatSideEffects !== undefined) {
    throw new EvaluationError("Separate permission to repeat side effects is required to run a case more than once");
  }
  if (caseIds !== undefined && rerunFailedFrom !== undefined) throw new EvaluationError("Choose cases or an experiment to run again, not both");
  if (caseIds !== undefined && (!Array.isArray(caseIds) || !caseIds.length || caseIds.length > L.MAX_CASES)) throw new EvaluationError(`Choose 1 to ${L.MAX_CASES} cases`);
  const chosen = caseIds === undefined ? undefined : (caseIds as unknown[]).map(parseId);
  if (chosen && new Set(chosen).size !== chosen.length) throw new EvaluationError("Each case can be chosen once");
  return { datasetId, version, datasetHash, endpointName, policyDigest, operationKey, concurrency, runsPerCase,
    ...(minPassing === undefined ? {} : { minPassing: whole(minPassing, "Runs that must pass", 1, runsPerCase) }),
    callTimeoutMs: whole(callTimeoutMs, "Time for one call in milliseconds", BATCH_LIMITS.MIN_CALL_MS, BATCH_LIMITS.MAX_CALL_MS), ...(wait === undefined ? {} : { traceWaitMs: wait }),
    allowSideEffects: true, ...(allowRepeatSideEffects === true ? { allowRepeatSideEffects } : {}),
    ...(judgeConsent === undefined ? {} : { judgeConsent: parseJudgeConsent(judgeConsent) }),
    ...(chosen ? { caseIds: chosen } : {}), ...(rerunFailedFrom === undefined ? {} : { rerunFailedFrom: parseId(rerunFailedFrom) }),
    ...(name === undefined ? {} : { name: boundedText(name, "Experiment name", 100) }) };
}

/** Every pass of the source decides, so a case that failed in pass 3 of 5 is not missed because pass 1 was clean. */
function unfinishedCases(experimentId: string, revision: DatasetRevision): Set<string> {
  const source = getExperiment(experimentId);
  if (source.datasetId !== revision.datasetId || source.datasetVersion !== revision.version || source.datasetHash !== revision.hash) {
    throw new EvaluationError("That experiment used another revision. Choose one from this revision, or run all cases.", 409);
  }
  if (source.origin === "promptRun") throw new EvaluationError("A prompt run never ran your agent, so none of its cases can be run again", 409);
  if (source.status !== "completed") throw new EvaluationError("That experiment has not finished", 409);
  const { cases } = foldPasses(source.batch ? batchPasses(source.batch.id) : [source]);
  const passed = new Set(cases.filter(item => item.status === "pass").map(item => item.caseId)), asked = new Set(cases.map(item => item.caseId));
  // A case that an earlier rerun left out on purpose says nothing about itself, so it is not called failed.
  return new Set(revision.cases.map(item => item.id).filter(id => asked.has(id) && !passed.has(id)));
}

const hasRubric = (cases: readonly DatasetCase[]) => cases.some(item => item.rules.some(rule => rule.kind === "rubric"));
const when = () => new Date().toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).replace(",", "");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Job { row: string; generation: symbol; abort: AbortController; done: Promise<void>; execution: string | null; experiment: string | null; pass: number }
interface Plan { id: string; request: BatchRequest; revision: DatasetRevision; chosen: DatasetCase[]; missing: Array<{ caseId: string; caseName: string; reason: MissingReason }>; gate: GatePolicy | null; name: string; minPassing: number }

/**
 * Runs every chosen case several times. Each pass over the cases is its own execution and becomes its own experiment,
 * and only one batch runs at a time. There are no automatic retries, because a retry would hide an unreliable agent.
 */
export class BatchRunner {
  readonly #db: Database; readonly #evaluations: EvaluationService; readonly #executions: ExecutionRuntime; readonly #spend: SpendLedger;
  #job: Job | null = null;
  /** The batches that graded a run or sent an attempt, by the ID of either. */
  readonly #byRun = new Map<string, Set<string>>(); readonly #byAttempt = new Map<string, Set<string>>();
  readonly #updated = new Set<string>(); readonly #withdrawing = new Set<string>();
  #settling: ReturnType<typeof setTimeout> | ReturnType<typeof setImmediate> | null = null;
  constructor({ database, evaluations, executions, spend }: BatchContext) {
    this.#db = database; this.#evaluations = evaluations; this.#executions = executions; this.#spend = spend;
    // A batch of an earlier daemon stays stopped. Its agent may have acted, so nothing is sent again.
    for (const { id } of database.query("SELECT id FROM dataset_execution_batches WHERE status='running'").all() as Array<{ id: string }>) {
      this.#finish(id, "interrupted", "Run Phantom restarted during this batch. Nothing was sent again.");
    }
    for (const row of database.query("SELECT * FROM dataset_execution_batches WHERE record IS NOT NULL ORDER BY created_at DESC,rowid DESC LIMIT ?").all(WATCHED_BATCHES) as Row[]) {
      const { graded } = this.#record(row);
      for (const item of graded) this.#watch(row.id, item);
      // The last daemon may have ended before it could take these results back.
      if (graded.some(item => item.late)) this.#withdrawing.add(row.id);
    }
    this.#settle();
  }

  #watch(id: string, { runId, attemptId }: GradedTrace): void {
    for (const [map, key] of [[this.#byRun, runId], [this.#byAttempt, attemptId]] as const) map.set(key, (map.get(key) ?? new Set()).add(id));
  }
  /** Only notes which runs changed, because the caller is still answering whoever sent the steps. */
  runsUpdated(runIds: readonly string[]): void {
    if (!this.#byAttempt.size) return;
    for (const id of runIds) this.#updated.add(id);
    this.#settling ??= setImmediate(() => { this.#settling = null; this.#settle(); });
  }
  /** Marks every graded trace that has changed since, and takes its result back in what was saved. */
  #settle(): void {
    try {
      this.#executions.assertOwner();
      const batches = new Set<string>();
      for (const runId of this.#updated) {
        for (const id of this.#byRun.get(runId) ?? []) batches.add(id);
        const { event } = this.#db.query("SELECT event_id event FROM runs WHERE id=?").get(runId) as { event: string | null } | null ?? { event: null };
        for (const id of event === null ? [] : this.#byAttempt.get(event) ?? []) batches.add(id);
      }
      if (this.#updated.size) for (const [attemptId, ids] of this.#byAttempt) if (getReplayTraces(attemptId).some(id => this.#updated.has(id))) for (const id of ids) batches.add(id);
      this.#updated.clear();
      for (const id of batches) if (this.#mark(id)) this.#withdrawing.add(id);
      for (const id of this.#withdrawing) if (this.#withdraw(id)) this.#withdrawing.delete(id);
      if (!this.#withdrawing.size || this.#settling) return;
      this.#settling = setTimeout(() => { this.#settling = null; this.#settle(); }, WITHDRAW_POLL_MS);
      this.#settling.unref();
    } catch (error) { console.error("[runphantom] Late steps of a graded trace could not be recorded.", error); }
  }
  #mark(id: string): boolean {
    return this.#db.transaction(() => {
      const row = this.#db.query("SELECT * FROM dataset_execution_batches WHERE id=? AND record IS NOT NULL").get(id) as Row | null;
      if (!row) return false;
      const record = this.#record(row), changed = record.graded.filter(item => !item.late && changedSince(this.#db, item));
      for (const item of changed) item.late = true;
      if (changed.length) this.#db.query("UPDATE dataset_execution_batches SET record=? WHERE id=?").run(JSON.stringify(record), id);
      return changed.length > 0;
    }).immediate();
  }
  /** False while a result is still being graded, so that it is taken back afterwards. */
  #withdraw(id: string): boolean {
    const row = this.#db.query("SELECT * FROM dataset_execution_batches WHERE id=? AND record IS NOT NULL").get(id) as Row | null;
    if (!row) return true;
    const { graded } = this.#record(row), experiments = JSON.parse(row.experiment_ids) as string[];
    return experiments.map((experimentId, index) => {
      const cases = new Set(graded.filter(item => item.late && item.pass === index + 1).map(item => item.caseId));
      return !cases.size || withdrawResults(this.#db, experimentId, cases);
    }).every(Boolean);
  }
  #forget(): void {
    if (this.#settling) { clearTimeout(this.#settling as ReturnType<typeof setTimeout>); clearImmediate(this.#settling as ReturnType<typeof setImmediate>); this.#settling = null; }
    for (const list of [this.#byRun, this.#byAttempt, this.#updated, this.#withdrawing]) list.clear();
  }

  #row(id: string): Row {
    const row = this.#db.query("SELECT * FROM dataset_execution_batches WHERE id=?").get(id) as Row | null;
    if (!row) throw new EvaluationError("Batch not found", 404);
    return row;
  }
  #record(row: Row): BatchRecord {
    if (row.record === null) throw new EvaluationError("The results of this batch were removed. Its identity stays, so it cannot run twice.", 410);
    return JSON.parse(row.record) as BatchRecord;
  }
  /** Writes nothing once the batch has ended or its content was cleared. */
  #update(id: string, change: (record: BatchRecord, row: Row) => { status?: ExecutionBatch["status"]; executionId?: string; experimentId?: string }): void {
    this.#db.transaction(() => {
      const row = this.#row(id);
      if (row.status !== "running" || row.record === null) return;
      const record = this.#record(row), { status = row.status, executionId, experimentId } = change(record, row);
      const add = (list: string, value: string | undefined) => value === undefined ? list : JSON.stringify([...JSON.parse(list) as string[], value]);
      this.#db.query("UPDATE dataset_execution_batches SET status=?,record=?,execution_ids=?,experiment_ids=? WHERE id=?")
        .run(status, JSON.stringify(record), add(row.execution_ids, executionId), add(row.experiment_ids, experimentId), id);
    }).immediate();
  }
  #finish(id: string, status: Exclude<ExecutionBatch["status"], "running">, problem: string | null): void {
    this.#update(id, record => { record.completedAt = Date.now(); record.problem = problem; return { status }; });
  }

  start(body: unknown, generation: symbol): ExecutionBatch {
    this.#executions.assertCurrent(generation);
    const request = parseBatchRequest(body), requestDigest = digest(request);
    const prior = this.#db.query("SELECT * FROM dataset_execution_batches WHERE operation_key=?").get(request.operationKey) as Row | null;
    if (prior) {
      if (prior.request_digest !== requestDigest) throw new EvaluationError("Operation key conflicts with an earlier batch", 409);
      return this.#view(prior);
    }
    if (this.#job) throw new EvaluationError("Another batch is running. Wait for it to finish, or stop it.", 409);
    const revision = this.#executions.revision(request), { gate } = datasetSettings(request.datasetId);
    const wanted = request.rerunFailedFrom === undefined ? request.caseIds && new Set(request.caseIds) : unfinishedCases(request.rerunFailedFrom, revision);
    if (request.caseIds && request.caseIds.some(id => !revision.cases.some(item => item.id === id))) throw new EvaluationError("A chosen case is not in this dataset revision");
    const chosen = wanted ? revision.cases.filter(item => wanted.has(item.id)) : revision.cases;
    if (!chosen.length) throw new EvaluationError(request.rerunFailedFrom === undefined ? "This dataset has no cases" : "Every case of that experiment passed, so there is nothing to run again", 409);
    const id = randomUUID();
    // The judge comes last, but a refusal must come before the agent has done anything.
    if (hasRubric(chosen)) {
      if (!request.judgeConsent) throw new EvaluationError("Some chosen cases use a model judge. Set a limit for its calls and cost first.");
      this.#evaluations.chooseJudge(id, chosen, { judgeConsent: request.judgeConsent });
    }
    const selected = new Set(chosen.map(item => item.id)), minPassing = request.minPassing ?? request.runsPerCase;
    const plan: Plan = { id, request, revision, chosen, gate, minPassing, name: sanitizeSnapshotText(request.name ?? `${request.endpointName} · ${when()}`).value ?? request.endpointName,
      missing: revision.cases.filter(item => !selected.has(item.id)).map(item => ({ caseId: item.id, caseName: item.name, reason: "notSelected" })) };
    const record: BatchRecord = { datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash, endpointName: request.endpointName, runsPerCase: request.runsPerCase, minPassing,
      mustPassTags: gate?.mustPassTags ?? [], name: plan.name, omittedCases: plan.missing.length, rerunOf: request.rerunFailedFrom ?? null, completedAt: null, problem: null,
      cases: chosen.map(({ id, name, tags }) => ({ id, name, tags })), graded: [] };
    let captured: CapturedCase[] | null = null;
    // The first pass is admitted here, so a full profile or a changed policy is an answer to this request.
    const first = this.#db.transaction(() => {
      this.#db.query("INSERT INTO dataset_execution_batches VALUES(?,?,?,'running','[]','[]',?,?)").run(id, request.operationKey, requestDigest, JSON.stringify(record), Date.now());
      return this.#admit(plan, generation, cases => { captured = cases; });
    }).immediate();
    const job: Job = { row: id, generation, abort: new AbortController(), done: Promise.resolve(), execution: first.id, experiment: null, pass: 1 };
    this.#job = job;
    job.done = this.#run(plan, job, first, () => captured).finally(() => { if (this.#job === job) this.#job = null; });
    return this.get(id);
  }

  /** Runs inside a transaction together with the row of the batch, which keeps the results of this pass from being removed. */
  #admit({ id, request, revision, chosen }: Plan, generation: symbol, captured: (cases: CapturedCase[]) => void): AdmittedPass {
    const { datasetId, version, datasetHash, endpointName, policyDigest, concurrency, callTimeoutMs, traceWaitMs = L.DEFAULT_TRACE_WAIT_MS } = request;
    const timeoutMs = Math.min(L.MAX_BATCH_TIMEOUT_MS, Math.ceil(chosen.length / concurrency) * callTimeoutMs + 30_000);
    const execution: ExecutionRequest = { datasetId, version, datasetHash, endpointName, policyDigest, operationKey: randomUUID(), concurrency, timeoutMs, maxAttempts: 1, maxTotalCostUsd: 0,
      maxCostPerAttemptUsd: 0, allowSideEffects: true, traceWaitMs };
    const pass = this.#executions.admitPass({ ...revision, cases: chosen }, execution, generation, { callTimeoutMs, captured });
    this.#update(id, () => ({ executionId: pass.id }));
    return pass;
  }
  /** A person may use both places for single executions between two passes. The batch then waits its turn. */
  async #admitWhenFree(plan: Plan, job: Job, captured: (cases: CapturedCase[]) => void): Promise<AdmittedPass> {
    for (;;) {
      job.abort.signal.throwIfAborted();
      this.#executions.assertCurrent(job.generation);
      const { active } = this.#db.query("SELECT count(*) active FROM dataset_execution_receipts WHERE status IN ('queued','running')").get() as { active: number };
      if (active < L.MAX_ACTIVE) return this.#db.transaction(() => this.#admit(plan, job.generation, captured)).immediate();
      await stopOr(job.abort.signal, Bun.sleep(SLOT_POLL_MS));
    }
  }

  async #run(plan: Plan, job: Job, first: AdmittedPass, firstCases: () => CapturedCase[] | null): Promise<void> {
    const { signal } = job.abort, { id, request } = plan;
    // The caller gets its answer before the first request goes out.
    await Promise.resolve();
    try {
      let left = request.judgeConsent;
      for (let pass = 1; pass <= request.runsPerCase; pass++) {
        let cases: CapturedCase[] | null = null;
        const admitted = pass === 1 ? first : await this.#admitWhenFree(plan, job, value => { cases = value; });
        job.pass = pass; job.execution = admitted.id;
        if (signal.aborted) this.#stopExecution(job);
        await admitted.launch();
        const captured = pass === 1 ? firstCases() : cases;
        signal.throwIfAborted();
        this.#executions.assertCurrent(job.generation);
        job.execution = null;
        if (!captured) throw new EvaluationError(`Pass ${pass} of ${request.runsPerCase} did not finish`, 409);
        left = await this.#grade(plan, job, pass, captured, left);
      }
      this.#finish(id, "completed", null);
    } catch (cause) {
      if (signal.aborted) return;
      // After a clear or a lost owner this daemon may not write any more. The next start marks the batch as interrupted.
      try {
        this.#executions.assertCurrent(job.generation);
        this.#finish(id, "interrupted", cause instanceof EvaluationError ? cause.message : "The batch stopped after an internal error");
      } catch { /* See above. */ }
    }
  }

  /** Saves one pass as an experiment and waits for its checks. Returns what the judge may still use. */
  async #grade({ id, request, revision, chosen, missing, gate, name, minPassing }: Plan, job: Job, pass: number, captured: CapturedCase[], consent: JudgeConsent | undefined): Promise<JudgeConsent | undefined> {
    const byCase = new Map(captured.map(item => [item.caseId, item])), judged = hasRubric(chosen);
    const { experiment, finished } = this.#db.transaction(() => {
      const queued = this.#evaluations.enqueue({ name: request.runsPerCase > 1 ? `${name} · pass ${pass} of ${request.runsPerCase}` : name, revision, gate,
        results: chosen.flatMap(item => { const run = byCase.get(item.id); return run ? [pendingCase(item, run.graded.runId, run.snapshot)] : []; }),
        missing: revision.cases.flatMap(item => missing.find(left => left.caseId === item.id) ?? (byCase.has(item.id) ? [] : [{ caseId: item.id, caseName: item.name, reason: "noRun" as const }])),
        origin: { batch: { id, pass, passes: request.runsPerCase, minPassing } }, ...(judged && consent ? { judgeConsent: consent } : {}) });
      this.#update(id, record => {
        record.graded.push(...captured.map(({ caseId, graded }) => ({ pass, caseId, ...graded })));
        return { experimentId: queued.experiment.id };
      });
      return queued;
    }).immediate();
    for (const { graded } of captured) this.#watch(id, graded);
    if (this.#mark(id)) this.#withdrawing.add(id);
    job.experiment = experiment.id;
    // Steps can arrive while the checks still run, and the result can be read as soon as they end.
    void finished.then(() => { if (!job.abort.signal.aborted) this.#settle(); });
    await stopOr(job.abort.signal, finished);
    job.experiment = null;
    if (!judged || !consent) return consent;
    // One limit covers every pass, so each one gets only what the passes before it left.
    const spent = getExperiment(experiment.id).summary.judgeSpend, { chargedMicrousd, heldMicrousd } = this.#spend.operation(experiment.id);
    const calls = consent.maxCalls - (spent?.calls ?? 0), cost = consent.maxCostUsd - Math.max((chargedMicrousd + heldMicrousd) / 1_000_000, spent?.costUsd ?? 0);
    if (pass < request.runsPerCase && calls < 1) throw new EvaluationError("The limit for judge calls was reached before the last pass", 409);
    return { maxCalls: Math.max(1, calls), maxCostUsd: Math.max(0, cost) };
  }

  #stopExecution(job: Job): void {
    try { if (job.execution) this.#executions.cancel(job.execution, job.generation); if (job.experiment) this.#evaluations.cancel(job.experiment); }
    catch { /* It ended by itself, or a clear is already stopping it. */ }
  }
  cancel(id: string, generation: symbol): ExecutionBatch {
    this.#executions.assertCurrent(generation);
    const job = this.#job;
    if (this.#row(id).status === "running" && job?.row === id) {
      this.#finish(id, "cancelled", null);
      job.abort.abort();
      this.#stopExecution(job);
    }
    return this.get(id);
  }

  get(id: string): ExecutionBatch { this.#executions.capture(); this.#settle(); return this.#view(this.#row(id)); }
  /** The newest first, so a page that was closed can find its batch again. */
  list(datasetId: string): { items: ExecutionBatch[] } {
    this.#executions.capture(); this.#settle();
    return { items: (this.#db.query("SELECT * FROM dataset_execution_batches WHERE json_extract(record,'$.datasetId')=? ORDER BY (status='running') DESC,created_at DESC,rowid DESC LIMIT ?").all(datasetId, RECENT) as Row[]).map(row => this.#view(row)) };
  }

  #view(row: Row): ExecutionBatch {
    const record = this.#record(row), { runsPerCase, minPassing } = record, running = row.status === "running";
    const changed = record.graded.filter(item => item.late), late = new Set(changed.map(item => `${item.pass}:${item.caseId}`)), lateCases = new Set(changed.map(item => item.caseId));
    // A run whose trace grew afterwards was graded on part of the evidence, so it proves nothing either way.
    const passes = batchPasses(row.id).filter(experiment => experiment.status !== "queued" && experiment.status !== "running").map((experiment): Experiment => ({ ...experiment,
      results: experiment.results.map(result => late.has(`${experiment.batch!.pass}:${result.caseId}`) ? { ...result, status: "inconclusive", checks: [] } : result) }));
    const folded = new Map(passes.length ? foldPasses(passes).cases.map(item => [item.caseId, item]) : []);
    const cases = record.cases.map(({ id, name, tags }) => {
      const runs = folded.get(id)?.runs ?? [], needed = runsNeeded(tags, record.mustPassTags, { passes: runsPerCase, minPassing });
      const status: Status = runsVerdict({ ...countRuns(runs, runsPerCase), needed });
      return { caseId: id, caseName: name, ...countRuns(runs, running ? passes.length : runsPerCase), needed, status, ...(lateCases.has(id) ? { lateSteps: true as const } : {}) };
    });
    return { id: row.id, datasetId: record.datasetId, version: record.version, datasetHash: record.datasetHash, endpointName: record.endpointName, runsPerCase, minPassing,
      status: row.status, createdAt: row.created_at, completedAt: record.completedAt, executionIds: JSON.parse(row.execution_ids) as string[], experimentIds: JSON.parse(row.experiment_ids) as string[],
      omittedCases: record.omittedCases, rerunOf: record.rerunOf, cases, name: record.name, problem: record.problem, ...(running ? { progress: this.#progress(row.id, record.cases.length) } : {}) };
  }
  #progress(id: string, total: number): NonNullable<ExecutionBatch["progress"]> {
    const job = this.#job?.row === id ? this.#job : null;
    if (!job?.execution) return { pass: job?.pass ?? 1, answered: total, total, waiting: false };
    const { pending } = this.#db.query("SELECT count(*) pending FROM dataset_execution_attempts WHERE execution_id=? AND status IN ('not_started','running')").get(job.execution) as { pending: number };
    return { pass: job.pass, answered: total - pending, total, waiting: pending === 0 };
  }

  async #drain(): Promise<void> {
    const job = this.#job;
    if (!job) return;
    job.abort.abort();
    await job.done;
  }
  /** Records the stop only after nothing else here writes any more. A clear then removes that record too. */
  async #stop(problem: string): Promise<void> {
    const id = this.#job?.row;
    await this.#drain();
    if (id === undefined) return;
    try { this.#executions.assertOwner(); this.#finish(id, "interrupted", problem); }
    catch { /* A new owner marks it at its own start. */ }
  }
  async beginClear(): Promise<void> { await this.#stop("The workspace was cleared during this batch."); this.#forget(); }
  async close(): Promise<void> { await this.#stop("Run Phantom was closed during this batch. Nothing was sent again."); this.#settle(); this.#forget(); }
}

/** Rejects as soon as the signal fires, because the work may only end after whoever aborted it has moved on. */
function stopOr<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Stopped"));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
