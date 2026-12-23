import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { CodingHookOwnerLease } from "../coding-hooks/owner";
import { getDrizzleDb } from "../db";
import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import { coordinateExecution, type CapturedCase } from "./execution-coordinator";
import { executionCapabilities, registeredExecutionDispatcher } from "./execution-endpoint";
import { EXECUTION_LIMITS, type DatasetExecution, type DispatchResult, type ExecutionCapabilities, type ExecutionRequest, type TraceState } from "./execution-protocol";
import { ExecutionStore } from "./execution-store";
import { freezeExecution, parseExecutionRequest, type EndpointDispatch } from "./executor";
import type { DatasetCase, DatasetRevision } from "./protocol";
import { createTraceWait, type WaitForTraces } from "./trace-wait";
import { canonicalCaseDefinitions, EvaluationError } from "./validation";

type RevisionRef = Pick<ExecutionRequest, "datasetId" | "version" | "datasetHash">;
function loadFrozenRevision(db: Database, request: RevisionRef): DatasetRevision {
  // Bound the SQLite read before parsing and verify the stored definition, even for an older revision.
  const row = db.query(`SELECT d.name, r.hash, r.created_at,
      CASE WHEN length(cast(r.cases AS BLOB))<=? THEN r.cases END AS cases
    FROM evaluation_revisions r JOIN evaluation_datasets d ON d.id=r.dataset_id
    WHERE r.dataset_id=? AND r.version=?`).get(EXECUTION_LIMITS.MAX_RECORD_BYTES, request.datasetId, request.version) as
    { name: string; hash: string; cases: string | null; created_at: number } | null;
  if (!row) throw new EvaluationError("Dataset revision not found", 404);
  if (row.cases === null) throw new EvaluationError("Dataset revision exceeds the execution limit", 413);
  try {
    const cases = strictEvidenceJson(row.cases, readerLimits({ maxDepth: 32 })) as DatasetCase[];
    if (request.datasetHash === row.hash && Array.isArray(cases) && cases.length <= EXECUTION_LIMITS.MAX_CASES &&
        createHash("sha256").update(canonicalCaseDefinitions(cases)).digest("hex") === row.hash) {
      return { datasetId: request.datasetId, datasetName: row.name, version: request.version, createdAt: row.created_at, cases, hash: row.hash };
    }
  } catch { /* A corrupt stored revision cannot authorize execution. */ }
  throw new EvaluationError("Dataset revision changed or its integrity could not be verified", 409);
}

type Job = { controller: AbortController; done: Promise<void> };
export interface PassOptions { callTimeoutMs: number; captured: (cases: CapturedCase[]) => void }
/** `launch` sends the first request and settles once nothing more will be written. It never rejects. */
export interface AdmittedPass { id: string; launch: () => Promise<void> }

/** One daemon lease, database and generation for all registered executions. */
export class ExecutionRuntime {
  readonly #store: ExecutionStore;
  readonly #jobs = new Map<string, Job>();
  readonly #dispatches = new Set<Promise<DispatchResult>>();
  #generation: symbol | null = Symbol();
  #closed = false;

  readonly #waitForTraces: WaitForTraces;

  constructor(private readonly db: Database, private readonly lease: CodingHookOwnerLease) {
    this.#waitForTraces = createTraceWait(() => db);
    this.#store = new ExecutionStore(db, { assertCurrent: () => this.#assertOwner() });
    try { this.#store.recover(); } catch (error) {
      // Saved traces must stay reachable when an old execution cannot record that it stopped.
      this.#assertOwner();
      console.error("[runphantom] An unfinished dataset execution could not be recovered. It will not run again. Clear the workspace to remove it.", error);
    }
  }

  #assertOwner() {
    if (this.lease.databasePath !== this.db.filename || !this.lease.isActive({ checkDatabase: true }) || getDrizzleDb().$client !== this.db) {
      throw new EvaluationError("The local database owner changed", 409);
    }
  }

  /** For recording that work has stopped. It also holds while the workspace is cleared or closed. */
  assertOwner(): void { this.#assertOwner(); }

  capture(): symbol {
    if (this.#closed || !this.#generation) throw new EvaluationError("Execution is unavailable during a workspace transition", 409);
    this.#assertOwner();
    return this.#generation;
  }

  assertCurrent(generation: symbol) {
    if (generation !== this.capture()) throw new EvaluationError("Workspace changed. Reload before executing.", 409);
  }

  capabilities(): ExecutionCapabilities { this.capture(); return { ...executionCapabilities(), retained: this.#store.retained() }; }
  history(datasetId: string, version: number, hash: string) { this.capture(); return this.#store.history(datasetId, version, hash); }
  /** A graded trace can still grow. The record keeps what was graded and says when that is no longer everything. */
  get(id: string): DatasetExecution {
    this.capture();
    const execution = this.#store.get(id);
    for (const { grading } of execution.cases) if (grading.runId !== null && grading.evidence && this.changed(grading.runId, grading.evidence)) grading.lateSteps = true;
    return execution;
  }
  /** False for a deleted run, which leaves nothing newer to look at. */
  changed(runId: string, graded: TraceState): boolean {
    const row = this.db.query("SELECT last_updated_at updatedAt,(SELECT count(*) FROM spans WHERE run_id=runs.id) spanCount FROM runs WHERE id=?").get(runId) as TraceState | null;
    return row !== null && (row.updatedAt !== graded.updatedAt || row.spanCount !== graded.spanCount);
  }
  revision(ref: RevisionRef): DatasetRevision { this.capture(); return loadFrozenRevision(this.db, ref); }

  start(body: unknown, generation: symbol): DatasetExecution {
    this.assertCurrent(generation);
    const request = parseExecutionRequest(body);
    const { receipt, launch } = this.db.transaction(() => this.#admit(loadFrozenRevision(this.db, request), request, generation)).immediate();
    if (!receipt.reused) void launch();
    return receipt.execution;
  }

  /**
   * One pass of a batch. Call it inside the transaction that records its ID, because that record protects its results
   * from being removed. Each call has its own time limit, so the whole pass may take longer than a single execution.
   */
  admitPass(revision: DatasetRevision, request: ExecutionRequest, generation: symbol, options: PassOptions): AdmittedPass {
    this.assertCurrent(generation);
    const { receipt, launch } = this.#admit(revision, request, generation, options);
    return { id: receipt.execution.id, launch };
  }

  #admit(revision: DatasetRevision, request: ExecutionRequest, generation: symbol, pass?: PassOptions) {
    const frozen = freezeExecution(revision, request);
    let endpoint: ReturnType<typeof registeredExecutionDispatcher>;
    try { endpoint = registeredExecutionDispatcher(request.endpointName, frozen.id); }
    catch { throw new EvaluationError("The selected free local endpoint is unavailable. Review the local policy.", 409); }
    if (endpoint.policyDigest !== request.policyDigest) throw new EvaluationError("The endpoint policy changed. Review it before executing.", 409);
    const { costAccount, maximumAttemptMicrousd, maximumTotalMicrousd } = endpoint.policy;
    const receipt = this.#store.admit(frozen, { policyDigest: endpoint.policyDigest, costAccount, maximumAttemptMicrousd, maximumTotalMicrousd }, { makeRoom: !!pass });
    return { receipt, launch: () => this.#launch(receipt, endpoint, generation, request.traceWaitMs, pass) };
  }

  #launch(receipt: ReturnType<ExecutionStore["admit"]>, endpoint: ReturnType<typeof registeredExecutionDispatcher>, generation: symbol, waitMs = 0, pass?: PassOptions): Promise<void> {
    const id = receipt.execution.id, controller = new AbortController();
    const authority = { assertCurrent: () => this.assertCurrent(generation) };
    const dispatch: EndpointDispatch = async (...args) => {
      authority.assertCurrent();
      const pending = endpoint.dispatch(...args);
      this.#dispatches.add(pending);
      try { return await pending; } finally { this.#dispatches.delete(pending); }
    };
    const done = coordinateExecution(id, receipt.token, this.#store, authority, { signal: controller.signal, dispatch, refusal: endpoint.refusal,
      wait: { waitMs, waitForTraces: this.#waitForTraces }, ...pass })
      .then(() => {}, () => {
        controller.abort();
        // Recovery under a future lease handles authority loss. Never replay a failed job.
        if (this.#generation === generation) {
          try { this.#store.interrupt(id); } catch { /* The owner may have changed during dispatch. */ }
        }
      }).finally(() => { this.#jobs.delete(id); });
    this.#jobs.set(id, { controller, done });
    return done;
  }

  cancel(id: string, generation: symbol): DatasetExecution {
    this.assertCurrent(generation);
    const execution = this.#store.cancel(id);
    this.#jobs.get(id)?.controller.abort();
    return execution;
  }

  async #drain() {
    this.#generation = null;
    for (const job of this.#jobs.values()) job.controller.abort();
    // An aborted observation may finish before the socket. Wait for both before releasing the owner.
    await Promise.allSettled([...Array.from(this.#jobs.values(), job => job.done), ...this.#dispatches]);
  }

  beginClear(): Promise<void> {
    // A failed clear leaves admission fenced. The next clear may still retry under this lease.
    if (this.#closed) throw new EvaluationError("Workspace is closing", 409);
    this.#assertOwner();
    return this.#drain();
  }

  finishClear(clear: () => void) {
    if (this.#closed || this.#generation) throw new EvaluationError("Workspace transition changed", 409);
    this.#assertOwner();
    clear();
    this.#generation = Symbol();
  }

  async close() {
    this.#closed = true;
    const active = Array.from(this.#jobs.keys());
    await this.#drain();
    for (const id of active) {
      try { this.#store.interrupt(id); } catch { /* A new owner will recover abandoned receipts. */ }
    }
  }
}
