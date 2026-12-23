import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { EvaluationError } from "./validation";
import { EVALUATION_LIMITS } from "./protocol";
import { EXECUTION_LIMITS as L, type DatasetExecution, type ExecutionHistory, type ExecutionSummary, type RetainedExecutions } from "./execution-protocol";

export interface ExecutionAuthority { assertCurrent(): void }
export interface ExecutionAccountingPolicy { costAccount: string; policyDigest: string; maximumAttemptMicrousd: number; maximumTotalMicrousd: number }
interface Receipt { scope_key: string; operation_key: string; execution_id: string; request_digest: string; cost_account: string; endpoint_name: string;
  endpoint_policy_digest: string; job_token: string; status: string; created_at: number }
const { MAX_RESULT_BYTES } = EVALUATION_LIMITS;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const RETAINED_CAP = 32 * 1024 * 1024;
const HISTORY_LIMIT = 20;
const FREE_SPACE = "Delete a dataset that has saved executions, or clear all runs, and try again.";
function encoded(value: DatasetExecution): string {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > L.MAX_RECORD_BYTES) throw new EvaluationError("Execution exceeds its retained bound", 413);
  return data;
}
/** Connection and native authority stay private; callers cannot choose scope or execution lease. */
export class ExecutionStore {
  readonly #db: Database; readonly #authority: ExecutionAuthority;
  constructor(database: Database, authority: ExecutionAuthority) { this.#db = database; this.#authority = authority; }
  /** Capture helpers use the global native connection; a different profile cannot supply evidence. */
  assertDatabase(database: Database): void {
    this.#authority.assertCurrent();
    if (database !== this.#db) throw new EvaluationError("Execution capture database does not match its owner", 409);
  }
  private transaction<T>(work: () => T): T { return this.#db.transaction(() => { this.#authority.assertCurrent(); return work(); }).immediate(); }
  private receipt(id: string): Receipt {
    const row = this.#db.query("SELECT * FROM dataset_execution_receipts WHERE execution_id=? AND scope_key='local:local'").get(id) as Receipt | null;
    if (!row) throw new EvaluationError("Execution not found", 404); return row;
  }
  private read(id: string): DatasetExecution {
    const row = this.#db.query("SELECT CASE WHEN length(cast(data AS BLOB))<=4194304 THEN data END data,digest FROM dataset_execution_content WHERE execution_id=?").get(id) as { data: string | null; digest: string } | null;
    if (!row) throw new EvaluationError("Execution content was removed; operation identity is retained", 410);
    if (row.data === null || digest(row.data) !== row.digest) throw new EvaluationError("Execution integrity is unavailable", 409);
    return JSON.parse(row.data) as DatasetExecution;
  }
  /** The most this active execution can still grow to, so that finishing it never depends on space another run took. */
  private finalReserve(execution: DatasetExecution): number {
    const final = structuredClone(execution);
    // Longer than any status reason the daemon writes, and as long as the longest valid run ID.
    const text = "x".repeat(128), time = Number.MAX_SAFE_INTEGER;
    final.status = "interrupted"; final.completedAt = time;
    let checks = 0;
    for (const item of final.cases) {
      checks += item.case.rules.length * (MAX_RESULT_BYTES + 16);
      item.grading = { status: "inconclusive", checks: [], runId: text, reason: text, evidence: { spanCount: time, digest: text.slice(0, 64) } };
      for (const attempt of item.attempts) {
        attempt.runId = text;
        if (["not_started","running"].includes(attempt.status)) Object.assign(attempt, { status: "transport_success", startedAt: time, completedAt: time, sideEffects: "may_have_occurred", reason: text });
      }
    }
    const outcome = Buffer.byteLength(JSON.stringify(final));
    // A record near its own limit may lose check details when it finishes, but never its outcomes.
    return Math.max(outcome, Math.min(outcome + checks, L.MAX_RECORD_BYTES));
  }
  private fitsRetention(execution: DatasetExecution, data: string, reserveActive = true): boolean {
    const bytes = Buffer.byteLength(data); if (bytes > L.MAX_RECORD_BYTES) return false;
    const retained = (this.#db.query("SELECT coalesce(sum(length(cast(data AS BLOB))),0) bytes FROM dataset_execution_content").get() as { bytes: number }).bytes;
    const prior = this.#db.query("SELECT length(cast(data AS BLOB)) bytes FROM dataset_execution_content WHERE execution_id=?").get(execution.id) as { bytes: number } | null;
    let projected = retained - (prior?.bytes ?? 0) + bytes;
    if (reserveActive) {
      const pending = this.#db.query("SELECT r.execution_id id,length(cast(c.data AS BLOB)) bytes FROM dataset_execution_receipts r JOIN dataset_execution_content c ON c.execution_id=r.execution_id WHERE r.status IN ('queued','running') AND r.execution_id<>? LIMIT 3").all(execution.id) as Array<{id:string;bytes:number}>;
      if (pending.length > L.MAX_ACTIVE) throw new EvaluationError("Execution active capacity is unavailable",409);
      for (const row of pending) {
        const value = this.read(row.id), reserve = this.finalReserve(value);
        if (reserve > L.MAX_RECORD_BYTES) return false;
        projected += Math.max(0,reserve-row.bytes);
      }
      if (["queued","running"].includes(execution.status)) {
        const reserve = this.finalReserve(execution); if (reserve > L.MAX_RECORD_BYTES) return false;
        projected += Math.max(0,reserve-bytes);
      }
    }
    return Number.isSafeInteger(projected) && projected <= RETAINED_CAP;
  }
  private assertRetention(execution: DatasetExecution, data: string): void {
    if (!this.fitsRetention(execution,data)) throw new EvaluationError(`This run could exceed the 32 MiB retention limit for saved executions. ${FREE_SPACE}`,409);
  }
  get(id: string): DatasetExecution { return this.transaction(() => { this.receipt(id); return this.read(id); }); }
  history(datasetId: string, version: number, hash: string): ExecutionHistory {
    this.#authority.assertCurrent();
    // A slow active job must remain cancellable even after many newer jobs finish.
    const rows = this.#db.query(`SELECT r.execution_id AS id,r.endpoint_name AS endpointName,
        r.created_at AS createdAt,c.completed_at AS completedAt,r.status
      FROM dataset_execution_receipts r JOIN dataset_execution_content c USING(execution_id)
      WHERE r.scope_key='local:local' AND r.status<>'deleted'
        AND c.dataset_id=? AND c.dataset_version=? AND c.dataset_hash=?
      ORDER BY (r.status IN ('queued','running')) DESC,r.created_at DESC,r.execution_id
      LIMIT ?`).all(datasetId, version, hash, HISTORY_LIMIT + 1) as ExecutionSummary[];
    return { items: rows.slice(0, HISTORY_LIMIT).sort((a, b) => b.createdAt - a.createdAt), truncated: rows.length > HISTORY_LIMIT };
  }
  /** Receipts of removed executions stay to block a repeated operation key, so counting them would make each limit permanent. */
  retained(): RetainedExecutions {
    this.#authority.assertCurrent();
    const executions = this.#db.query("SELECT count(*) used FROM dataset_execution_content").get() as { used: number };
    // A finished execution can no longer send the retries that it did not need.
    const attempts = this.#db.query(`SELECT count(*) used FROM dataset_execution_attempts a JOIN dataset_execution_receipts r USING(execution_id)
      WHERE r.status IN ('queued','running') OR r.status<>'deleted' AND a.status<>'not_started'`).get() as { used: number };
    return { executions: { ...executions, limit: L.MAX_OPERATIONS }, attempts: { ...attempts, limit: L.MAX_RETAINED_ATTEMPTS } };
  }
  /**
   * Removes the content of finished executions, oldest first, until this one fits. Results of a running batch stay, because
   * the batch has not saved its experiments yet. Nothing is removed when even that would not be enough.
   */
  private makeRoom(execution: DatasetExecution, data: string, planned: number): void {
    const fits = () => {
      const { executions, attempts } = this.retained();
      return executions.used < executions.limit && attempts.used + planned <= attempts.limit && this.fitsRetention(execution, data);
    };
    if (fits()) return;
    const finished = this.#db.query(`SELECT r.execution_id id FROM dataset_execution_receipts r JOIN dataset_execution_content c USING(execution_id)
      WHERE r.status NOT IN ('queued','running','deleted') AND NOT EXISTS(
        SELECT 1 FROM dataset_execution_batches b, json_each(b.execution_ids) e WHERE b.status='running' AND e.value=r.execution_id)
      ORDER BY coalesce(c.completed_at,r.created_at),r.created_at,r.execution_id`).all() as Array<{ id: string }>;
    for (const { id } of finished) {
      this.#db.query("DELETE FROM dataset_execution_content WHERE execution_id=?").run(id);
      this.#db.query("UPDATE dataset_execution_receipts SET status='deleted' WHERE execution_id=?").run(id);
      if (fits()) break;
    }
    releaseFreeAttempts(this.#db);
  }
  /** `makeRoom` is for a batch, which would otherwise stop halfway. A single run is refused, so that a person chooses what to delete. */
  admit(execution: DatasetExecution, policy: ExecutionAccountingPolicy, options: { makeRoom?: boolean } = {}): { execution: DatasetExecution; token: string; reused: boolean } {
    const data = encoded(execution);
    return this.transaction(() => {
      const prior = this.#db.query("SELECT * FROM dataset_execution_receipts WHERE scope_key='local:local' AND operation_key=?").get(execution.request.operationKey) as Receipt | null;
      if (prior) {
        if (prior.request_digest !== execution.requestDigest || prior.endpoint_policy_digest !== policy.policyDigest) throw new EvaluationError("Operation key conflicts with a frozen request", 409);
        return { execution: this.read(prior.execution_id), token: prior.job_token, reused: true };
      }
      const { active } = this.#db.query("SELECT count(*) active FROM dataset_execution_receipts WHERE status IN ('queued','running')").get() as { active: number };
      if (active >= L.MAX_ACTIVE) throw new EvaluationError("Two executions are already active. Wait for one to finish or cancel it.", 409);
      const planned = execution.cases.flatMap(item => item.attempts);
      if (options.makeRoom) this.makeRoom(execution, data, planned.length);
      const { executions, attempts } = this.retained();
      if (executions.used >= executions.limit) throw new EvaluationError(`This profile already keeps its limit of ${executions.limit} saved executions. ${FREE_SPACE}`, 409);
      if (attempts.used + planned.length > attempts.limit) throw new EvaluationError(`This run could exceed the limit of ${attempts.limit.toLocaleString("en-US")} saved attempts. ${FREE_SPACE}`, 409);
      if (this.finalReserve(execution) > L.MAX_RECORD_BYTES) throw new EvaluationError("This dataset leaves no room for results within the 4 MiB limit for one execution. Use fewer or smaller cases.", 413);
      this.assertRetention(execution,data);
      const reserve = Math.ceil(execution.request.maxCostPerAttemptUsd * 1_000_000);
      if (!policy.costAccount || Buffer.byteLength(policy.costAccount) > 128 || !/^[a-f0-9]{64}$/.test(policy.policyDigest) || reserve !== policy.maximumAttemptMicrousd ||
        !Number.isSafeInteger(policy.maximumTotalMicrousd) || policy.maximumTotalMicrousd < 0 || policy.maximumTotalMicrousd > 30_000_000) throw new EvaluationError("Native cost authority is unavailable", 409);
      const renamed = this.#db.query("SELECT count(*) n,coalesce(sum(a.hold_microusd+a.charged_or_uncertain_microusd),0) amount FROM dataset_execution_receipts r LEFT JOIN dataset_execution_attempts a USING(execution_id) WHERE r.endpoint_name=? AND r.cost_account<>?").get(execution.request.endpointName, policy.costAccount) as { n: number; amount: number };
      // A new label must not restart a spending limit. An endpoint that never cost anything has no limit to restart.
      if (renamed.amount > 0 || renamed.n > 0 && policy.maximumTotalMicrousd > 0) throw new EvaluationError("Native endpoint cost account cannot reset lifetime accounting", 409);
      const used = (this.#db.query("SELECT coalesce(sum(a.hold_microusd+a.charged_or_uncertain_microusd),0) amount FROM dataset_execution_attempts a JOIN dataset_execution_receipts r ON r.execution_id=a.execution_id WHERE r.cost_account=?").get(policy.costAccount) as { amount: number }).amount;
      if (!Number.isSafeInteger(used) || used + reserve * planned.length > policy.maximumTotalMicrousd) throw new EvaluationError("Native cost account admission ceiling reached", 409);
      const token = randomUUID();
      this.#db.query("INSERT INTO dataset_execution_receipts VALUES('local:local',?,?,?,?,?,?,?,'queued',?)").run(execution.request.operationKey, execution.id, execution.requestDigest, policy.costAccount, execution.request.endpointName, policy.policyDigest, token, execution.createdAt);
      for (const [caseIndex, item] of execution.cases.entries()) for (const attempt of item.attempts) this.#db.query("INSERT INTO dataset_execution_attempts VALUES(?,?,?,?, 'not_started',?,?,0,?)").run(execution.id, attempt.id, caseIndex, attempt.index, reserve, reserve, execution.createdAt + execution.request.timeoutMs);
      this.#db.query("INSERT INTO dataset_execution_content VALUES(?,?,?,?,?,?,NULL)").run(execution.id, execution.dataset.id, execution.dataset.version, execution.dataset.hash, data, digest(data));
      return { execution: structuredClone(execution), token, reused: false };
    });
  }
  begin(id: string, attemptId: string, token: string): boolean {
    return this.transaction(() => {
      const receipt = this.receipt(id); if (receipt.job_token !== token || !["queued", "running"].includes(receipt.status)) return false;
      const running = (this.#db.query("SELECT count(*) n FROM dataset_execution_attempts WHERE status='running'").get() as { n: number }).n;
      if (running >= L.MAX_CONCURRENCY) return false;
      const changed = this.#db.query("UPDATE dataset_execution_attempts SET status='running',charged_or_uncertain_microusd=reserve_microusd,hold_microusd=0 WHERE execution_id=? AND attempt_id=? AND status='not_started' AND deadline_at>?").run(id, attemptId, Date.now()).changes;
      if (changed) {
        this.#db.query("UPDATE dataset_execution_receipts SET status='running' WHERE execution_id=?").run(id);
        const content = this.read(id), attempt = content.cases.flatMap(item => item.attempts).find(item => item.id === attemptId);
        if (!attempt) throw new EvaluationError("Attempt identity is unavailable", 409);
        attempt.status = "running"; attempt.startedAt = Date.now(); attempt.sideEffects = "may_have_occurred"; content.status = "running";
        const data = encoded(content); this.assertRetention(content,data);
        this.#db.query("UPDATE dataset_execution_content SET data=?,digest=? WHERE execution_id=?").run(data,digest(data),id);
      }
      return changed === 1;
    });
  }
  /** Terminal check details may be dropped to fit retention. Read the record back for what was kept. */
  publish(execution: DatasetExecution, token: string): boolean {
    return this.transaction(() => {
      const receipt = this.receipt(execution.id); if (receipt.job_token !== token || !["queued", "running"].includes(receipt.status)) return false;
      const prior = this.read(execution.id);
      const identity = (value: DatasetExecution) => JSON.stringify([value.id,value.requestDigest,value.request,value.dataset,value.createdAt,value.cases.map(item => [item.case,item.attempts.map(attempt => [attempt.id,attempt.index])])]);
      if (identity(prior) !== identity(execution)) throw new EvaluationError("Execution frozen identity changed", 409);
      if (!["queued","running"].includes(execution.status) && !this.fitsRetention(execution,JSON.stringify(execution))) {
        // The agent has already acted, so a grade cannot be earned again. Keep every outcome without its evidence.
        execution = { ...execution, cases: execution.cases.map(item => item.grading.checks.length
          ? { ...item, grading: { ...item.grading, checks: [], reason: "Check details were omitted to stay within the retention limit" } } : item) };
      }
      const data = encoded(execution);
      this.assertRetention(execution,data);
      for (const item of execution.cases) for (const attempt of item.attempts) {
        if (attempt.status === "running" || attempt.status === "not_started") continue; // Only begin() authorizes dispatch; queued work retains its hold.
        this.#db.query("UPDATE dataset_execution_attempts SET status=?,hold_microusd=0 WHERE execution_id=? AND attempt_id=? AND status IN ('not_started','running')").run(attempt.status, execution.id, attempt.id);
      }
      if (execution.status === "completed") {
        this.#db.query("UPDATE dataset_execution_attempts SET hold_microusd=0 WHERE execution_id=? AND status='not_started'").run(execution.id);
      }
      this.#db.query("UPDATE dataset_execution_content SET data=?,digest=?,completed_at=? WHERE execution_id=?").run(data,digest(data),execution.completedAt,execution.id);
      this.#db.query("UPDATE dataset_execution_receipts SET status=? WHERE execution_id=?").run(execution.status,execution.id);
      return true;
    });
  }
  private stop(id: string, status: "cancelled" | "interrupted"): DatasetExecution {
    const receipt = this.receipt(id), execution = this.read(id);
    if (!["queued", "running"].includes(receipt.status)) return execution;
    const pending = new Set(execution.cases.flatMap(item => item.attempts.filter(attempt => ["not_started","running"].includes(attempt.status)).map(attempt => attempt.id)));
    for (const item of execution.cases) for (const attempt of item.attempts) if (pending.has(attempt.id)) { attempt.status = status; attempt.reason = status === "cancelled" ? "Cancelled; possible external side effects are retained" : "Interrupted; no automatic execution on restart"; attempt.completedAt = Date.now(); }
    execution.status = status; execution.completedAt = Date.now();
    let data = JSON.stringify(execution);
    // Old records may predate lifecycle reservations. Preserve identity/charges while making any omission explicit.
    if (!this.fitsRetention(execution,data,false)) {
      execution.completedAt = null;
      for (const item of execution.cases) if (item.attempts.some(attempt => pending.has(attempt.id))) {
        for (const attempt of item.attempts) if (pending.has(attempt.id)) {
          attempt.completedAt = null; attempt.reason = `${status === "cancelled" ? "Cancelled" : "Interrupted"}; retention omitted times`;
        }
        item.grading = {status:"inconclusive",checks:[],runId:null,reason:"retention omitted grading"};
      }
      data = JSON.stringify(execution);
      if (!this.fitsRetention(execution,data,false)) throw new EvaluationError("Execution retention cannot represent its stop metadata",409);
    }
    this.#db.query("UPDATE dataset_execution_content SET data=?,digest=?,completed_at=? WHERE execution_id=?").run(data,digest(data),execution.completedAt,id);
    this.revoke(id,status); return execution;
  }
  private revoke(id: string, status: "cancelled" | "interrupted"): void {
    this.#db.query("UPDATE dataset_execution_attempts SET status=?,hold_microusd=0 WHERE execution_id=? AND status IN ('not_started','running')").run(status,id);
    this.#db.query("UPDATE dataset_execution_receipts SET status=?,job_token=? WHERE execution_id=?").run(status,randomUUID(),id);
  }
  cancel(id: string): DatasetExecution { return this.transaction(() => this.stop(id,"cancelled")); }
  interrupt(id: string): DatasetExecution { return this.transaction(() => this.stop(id,"interrupted")); }
  /** Authority closure must already hold the exclusive kernel owner lease. Never called by construction. */
  recover(): void {
    const unfinished = this.transaction(() => this.#db.query("SELECT execution_id id FROM dataset_execution_receipts WHERE status IN ('queued','running')").all() as Array<{id:string}>);
    const failures: unknown[] = [];
    // One transaction per record: a record that cannot stop must not undo the recovery of the others.
    for (const { id } of unfinished) try {
      this.transaction(() => {
        try { this.read(id); } catch (error) {
          if (!(error instanceof EvaluationError)) throw error;
          // Unreadable content keeps reporting its own integrity error; only its authority to run ends here.
          this.revoke(id,"interrupted"); return;
        }
        this.stop(id,"interrupted");
      });
    } catch (error) { failures.push(error); }
    if (failures.length) throw failures[0];
  }
  clear(): void { this.transaction(() => clearExecutionContent(this.#db)); }
}

/** Keep a live operation reachable until it has stopped. Delete finished results with the dataset. */
export function removeDatasetExecutions(db: Database, datasetId: string): void {
  if (!db.inTransaction) throw new EvaluationError("Dataset deletion requires a transaction", 409);
  const active = db.query(`SELECT dataset_version AS version FROM dataset_execution_receipts JOIN dataset_execution_content USING(execution_id)
    WHERE dataset_id=? AND status IN ('queued','running') ORDER BY dataset_version LIMIT 1`).get(datasetId) as { version: number } | null;
  if (active) throw new EvaluationError(`Open Execution history for revision ${active.version} and cancel or finish the active job before deleting this dataset. Tool side effects may already have occurred.`, 409);
  // Between two passes a batch has no active execution, but it is about to start one.
  const batch = db.query("SELECT 1 FROM dataset_execution_batches WHERE status='running' AND json_extract(record,'$.datasetId')=?").get(datasetId);
  if (batch) throw new EvaluationError("Cases of this dataset are being run. Open Run and compare to stop them, or wait, before deleting the dataset. Tool side effects may already have occurred.", 409);
  db.query(`UPDATE dataset_execution_receipts SET status='deleted'
    WHERE execution_id IN (SELECT execution_id FROM dataset_execution_content WHERE dataset_id=?)`).run(datasetId);
  db.query("DELETE FROM dataset_execution_content WHERE dataset_id=?").run(datasetId);
  releaseFreeAttempts(db);
}

/** Attempts that reserved money remain as the spending record. The receipt alone keeps a free operation from running twice. */
function releaseFreeAttempts(db: Database): void {
  db.exec(`DELETE FROM dataset_execution_attempts WHERE reserve_microusd=0
    AND execution_id IN (SELECT execution_id FROM dataset_execution_receipts WHERE status='deleted')`);
}

/** Run inside the same transaction as the rest of a privacy clear, retaining only the accounting ledger. */
export function clearExecutionContent(db: Database): void {
  if (!db.inTransaction) throw new EvaluationError("Execution clear requires a transaction", 409);
  for (const row of db.query("SELECT execution_id id FROM dataset_execution_receipts WHERE status IN ('queued','running')").all() as Array<{ id: string }>) {
    db.query("UPDATE dataset_execution_attempts SET status='cancelled',hold_microusd=0 WHERE execution_id=? AND status IN ('not_started','running')").run(row.id);
    db.query("UPDATE dataset_execution_receipts SET status='cancelled',job_token=? WHERE execution_id=?").run(randomUUID(), row.id);
  }
  db.exec("DELETE FROM dataset_execution_content");
  db.exec("UPDATE dataset_execution_receipts SET status='deleted' WHERE status<>'deleted'");
  releaseFreeAttempts(db);
}
