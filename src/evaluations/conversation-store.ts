import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { CONVERSATION_LIMITS as C, type ConversationHistory, type ConversationRecord, type ConversationSummary } from "./conversation-protocol";
import { brokenEvidence, type TurnEvidence } from "./turn-evidence";
import { EvaluationError } from "./validation";

interface Saved { run: ConversationRecord; evidence: TurnEvidence[] }
interface Receipt { id: string; request_digest: string; policy_digest: string; job_token: string; status: ConversationRecord["status"] | "deleted" }
export interface HistoryFilter { scenarioId?: string; kind?: ConversationRecord["kind"] }
export interface Admission { operationKey: string; requestDigest: string; policyDigest: string }

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const isActive = (status: string) => status === "queued" || status === "running";
const BUSY_MS = 900;
const REMOVED = "The transcript of this conversation was removed";

/** Ends a run that will not continue. It never has a verdict, whatever its earlier turns said. */
export function stopRun(run: ConversationRecord, status: "cancelled" | "interrupted"): ConversationRecord {
  return { ...run, status, stopReason: status, verdict: null, completedAt: Date.now(), turns: run.turns.map(turn =>
    turn.status !== "notPlayed" ? turn : turn.sideEffects === "not_dispatched" ? { ...turn, reason: "Not sent" }
      : { ...turn, status: "inconclusive", reason: "Stopped while the agent was working on this turn. It may have acted." }) };
}

export class ConversationStore {
  readonly #unwritten = new Map<string, ConversationRecord>();
  #busyUntil = 0;
  constructor(private readonly db: Database) {}

  #receipt(id: string): Receipt {
    const row = this.db.query("SELECT id,request_digest,policy_digest,job_token,status FROM conversation_receipts WHERE id=?").get(id) as Receipt | null;
    if (!row) throw new EvaluationError("Conversation run not found", 404);
    return row;
  }
  #read(id: string): Saved {
    const row = this.db.query("SELECT record,digest FROM conversation_content WHERE conversation_id=?").get(id) as { record: string; digest: string } | null;
    if (!row) throw new EvaluationError(REMOVED, 410);
    if (sha256(row.record) !== row.digest) throw new EvaluationError("The saved transcript could not be verified", 409);
    return JSON.parse(row.record) as Saved;
  }
  #write(saved: Saved): void {
    const record = JSON.stringify(saved);
    if (Buffer.byteLength(record) > C.RECORD_BYTES) throw new EvaluationError("The transcript is too large to save", 413);
    this.db.query("UPDATE conversation_content SET record=?,digest=?,completed_at=? WHERE conversation_id=?").run(record, sha256(record), saved.run.completedAt, saved.run.id);
  }

  /** A pass must not outlive the evidence it was made from. A deleted run leaves nothing newer to look at. */
  #corrected({ run, evidence }: Saved, carriers: readonly string[] = []): ConversationRecord {
    if (run.status !== "completed") return run;
    const broken = brokenEvidence(this.db, run.conversationId, evidence, carriers, run.verdict === "pass"), changed = run.turns.some(turn => broken.get(turn.turnId) && turn.status !== "inconclusive" && turn.reason !== broken.get(turn.turnId));
    if (!changed) return run;
    const turns = run.turns.map(turn => {
      const reason = broken.get(turn.turnId);
      return !reason || turn.status === "inconclusive" ? turn : { ...turn, reason, status: turn.status === "fail" ? turn.status : "inconclusive" as const };
    });
    return { ...run, turns, verdict: run.verdict === "pass" ? "inconclusive" : run.verdict };
  }
  /** Written down at once, because the evidence against it can be deleted later. Until that works, it is kept here. */
  #withdraw(saved: Saved, carriers: readonly string[] = []): ConversationRecord {
    const { id } = saved.run, run = this.#corrected({ ...saved, run: this.#unwritten.get(id) ?? saved.run }, carriers);
    if (run === saved.run) return run;
    this.#unwritten.set(id, run);
    // Each try can wait a second for a locked database, and nothing else is answered meanwhile. One try stands for all.
    if (performance.now() < this.#busyUntil) throw new Error("The database is busy");
    try { this.#write({ ...saved, run }); } catch (error) { this.#busyUntil = performance.now() + BUSY_MS; throw error; }
    this.#unwritten.delete(id);
    return run;
  }
  #current(saved: Saved): ConversationRecord {
    try { return this.#withdraw(saved); } catch (error) {
      const waiting = this.#unwritten.get(saved.run.id);
      if (waiting) return waiting;
      throw error;
    }
  }
  /**
   * Withdraws a pass for good when its evidence no longer stands. Throws when that could not be written down. Without
   * `write` it is only remembered, because every try on a busy database takes a while.
   */
  stillPasses(id: string, carriers: readonly string[], write = true): boolean {
    if (!write) {
      const saved = this.#read(id), run = this.#corrected({ ...saved, run: this.#unwritten.get(id) ?? saved.run }, carriers);
      if (run !== saved.run) this.#unwritten.set(id, run);
      return true;
    }
    return this.#withdraw(this.#read(id), carriers).verdict === "pass";
  }
  /** What to watch for each saved pass. */
  passes(): Array<{ run: ConversationRecord; evidence: TurnEvidence[] }> {
    return (this.db.query("SELECT conversation_id id FROM conversation_content WHERE completed_at IS NOT NULL").all() as Array<{ id: string }>).flatMap(({ id }) => {
      try { const saved = this.#read(id); return saved.run.verdict === "pass" ? [saved] : []; } catch { return []; }
    });
  }
  /** Whether another saved conversation used one of these IDs. An agent can have IDs of its own, so an unknown one says nothing. */
  usedElsewhere(names: Iterable<string>, id: string): boolean {
    const ids = [...names].filter(name => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name));
    return ids.length > 0 && this.db.query("SELECT 1 FROM conversation_content c WHERE conversation_id<>? AND EXISTS(SELECT 1 FROM json_each(?) n WHERE instr(c.record,n.value)) LIMIT 1").get(id, JSON.stringify(ids)) !== null;
  }
  /** Conversations whose transcript is still there. */
  ids(): Set<string> { return new Set((this.db.query("SELECT conversation_id id FROM conversation_content").all() as Array<{ id: string }>).map(row => row.id)); }
  get(id: string): ConversationRecord { this.#receipt(id); return this.#current(this.#read(id)); }

  history({ scenarioId, kind }: HistoryFilter = {}): ConversationHistory {
    const rows = this.db.query(`SELECT c.conversation_id id FROM conversation_content c JOIN conversation_receipts r ON r.id=c.conversation_id
      WHERE (?1 IS NULL OR c.scenario_id=?1) AND (?2 IS NULL OR r.kind=?2) ORDER BY r.status IN ('queued','running') DESC,r.created_at DESC,r.rowid DESC LIMIT ?3`).all(scenarioId ?? null, kind ?? null, C.HISTORY + 1) as Array<{ id: string }>;
    const items: ConversationSummary[] = [];
    let unreadable = 0;
    for (const { id } of rows.slice(0, C.HISTORY)) {
      try {
        const { turns, setup: _setup, ...run } = this.#current(this.#read(id));
        items.push({ ...run, turnCount: turns.length, playedTurns: turns.filter(turn => turn.sideEffects === "may_have_occurred").length });
      } catch { unreadable++; }
    }
    return { items, hasMore: rows.length > C.HISTORY, unreadable };
  }

  /** The operation key outlives the transcript, so a repeated request can never send anything again. */
  find({ operationKey, requestDigest, policyDigest }: Admission): ConversationRecord | null {
    const prior = this.db.query("SELECT id,request_digest,policy_digest FROM conversation_receipts WHERE operation_key=?").get(operationKey) as Receipt | null;
    if (!prior) return null;
    if (prior.request_digest !== requestDigest || prior.policy_digest !== policyDigest) throw new EvaluationError("This operation key belongs to another request", 409);
    return this.get(prior.id);
  }
  assertIdle(): void {
    if (this.db.query("SELECT 1 FROM conversation_receipts WHERE status IN ('queued','running')").get()) {
      throw new EvaluationError("Another conversation is being played. Wait for it to finish or stop it.", 409);
    }
  }
  admit(run: ConversationRecord, admission: Admission): { run: ConversationRecord; token: string; reused: boolean } {
    return this.db.transaction(() => {
      const prior = this.find(admission);
      if (prior) return { run: prior, token: "", reused: true };
      this.assertIdle();
      this.#makeRoom();
      const token = randomUUID(), record = JSON.stringify({ run, evidence: [] } satisfies Saved);
      this.db.query("INSERT INTO conversation_receipts VALUES(?,?,?,?,?,?,?,?)").run(run.id, admission.operationKey, admission.requestDigest, admission.policyDigest, run.kind, token, run.status, run.createdAt);
      this.db.query("INSERT INTO conversation_content VALUES(?,?,?,?,NULL)").run(run.id, run.scenario?.id ?? null, record, sha256(record));
      return { run, token, reused: false };
    }).immediate();
  }
  /** Leaves room for one record of the largest size, so that a running conversation never stops for lack of space. */
  #makeRoom(): void {
    const used = () => this.db.query("SELECT count(*) runs,coalesce(sum(length(cast(record AS BLOB))),0) bytes FROM conversation_content").get() as { runs: number; bytes: number };
    for (let { runs, bytes } = used(); runs >= C.RUNS || bytes > C.RUN_BYTES - C.RECORD_BYTES; { runs, bytes } = used()) {
      const oldest = this.db.query(`SELECT r.id FROM conversation_receipts r JOIN conversation_content c ON c.conversation_id=r.id
        WHERE r.status NOT IN ('queued','running') ORDER BY coalesce(c.completed_at,r.created_at),r.rowid LIMIT 1`).get() as { id: string } | null;
      if (!oldest) return;
      this.db.query("DELETE FROM conversation_content WHERE conversation_id=?").run(oldest.id);
      this.db.query("UPDATE conversation_receipts SET status='deleted' WHERE id=?").run(oldest.id);
    }
  }
  /** False when the run was stopped meanwhile. The caller must then send and write nothing more. */
  publish(run: ConversationRecord, token: string, evidence: readonly TurnEvidence[]): boolean {
    return this.db.transaction(() => {
      const { changes } = this.db.query("UPDATE conversation_receipts SET status=? WHERE id=? AND job_token=? AND status IN ('queued','running')").run(run.status, run.id, token);
      if (changes) this.#write({ run, evidence: [...evidence] });
      return changes > 0;
    }).immediate();
  }
  stop(id: string, status: "cancelled" | "interrupted"): ConversationRecord {
    return this.db.transaction(() => {
      const receipt = this.#receipt(id);
      if (!isActive(receipt.status)) return this.get(id);
      this.db.query("UPDATE conversation_receipts SET status=?,job_token=? WHERE id=?").run(status, randomUUID(), id);
      const saved = this.#read(id);
      this.#write({ ...saved, run: stopRun(saved.run, status) });
      return this.get(id);
    }).immediate();
  }
  /** A daemon that starts owns no job, so whatever still says it is running was cut off. */
  recover(): void {
    for (const { id } of this.db.query("SELECT id FROM conversation_receipts WHERE status IN ('queued','running')").all() as Array<{ id: string }>) {
      try { this.stop(id, "interrupted"); }
      catch { this.db.query("UPDATE conversation_receipts SET status='interrupted',job_token=? WHERE id=?").run(randomUUID(), id); }
    }
  }
}
