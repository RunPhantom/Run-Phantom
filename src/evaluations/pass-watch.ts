import type { Database } from "bun:sqlite";
import { getReplayTraces } from "../replay-map";
import { idsNamedIn, type TurnEvidence } from "./turn-evidence";
import { EvaluationError } from "./validation";

interface Watched { conversationId: string; runIds: ReadonlySet<string>; turnIds: ReadonlySet<string>; carriers: Set<string>; passed: boolean }
const ownEvents = (evidence: readonly TurnEvidence[]) => evidence.flatMap(item => item.eventId ?? []);
/** A growing trace is read again after every batch of its steps, so that may take only this part of the time. */
const RETRY_MS = 1000, REST = 20;
/** Stored runs read in one go after a start, so that a large history does not hold up a request. */
const SLICE_MS = 20;

/**
 * Looks at a saved pass again as soon as a trace that concerns it changes. Without this, a change that nobody saw would be
 * lost when its run is deleted.
 */
export class PassWatch {
  readonly #watched = new Map<string, Watched>();
  readonly #updated = new Set<string>();
  readonly #waiting = new Set<string>();
  /** Runs stored since the first pass. What the last daemon knew about them is gone. Earlier ones were known when the pass was made. */
  #stored: string[] = [];
  #searchStored = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #restUntil = 0;

  /**
   * `look` withdraws the result when its evidence no longer stands and says whether it is still a pass. `carriers` are the
   * runs that name its conversation or a turn in any step, which the run itself does not always show.
   */
  constructor(private readonly db: Database, private readonly look: (id: string, carriers: readonly string[], write?: boolean) => boolean) {}

  /** Called before each message, because another trace can arrive before the last turn is checked. */
  playing(id: string, conversationId: string, turnIds: readonly string[], evidence: readonly TurnEvidence[]): void {
    this.#watched.set(id, { conversationId, runIds: new Set(evidence.map(item => item.runId)), turnIds: new Set([...turnIds, ...ownEvents(evidence)]), carriers: this.#watched.get(id)?.carriers ?? new Set(), passed: false });
  }
  /** Everything that arrived until now, because a result must not be made from less. */
  carriersOf(id: string): string[] { this.#sort(); return [...this.#watched.get(id)?.carriers ?? []]; }
  passed(id: string, conversationId: string, evidence: readonly TurnEvidence[]): void {
    const carriers = this.#watched.get(id)?.carriers ?? new Set<string>();
    this.#watched.set(id, { conversationId, runIds: new Set(evidence.map(item => item.runId)), turnIds: new Set([...evidence.map(item => item.turnId), ...ownEvents(evidence)]), carriers, passed: true });
    this.#lookAt(id);
  }
  /** For the passes of an earlier daemon, after they were added. */
  recall(): void { if (this.#watched.size) { this.#searchStored = true; this.#schedule(0); } }
  /** Forgets results whose transcript was removed. */
  retain(ids: ReadonlySet<string>): void { for (const id of this.#watched.keys()) if (!ids.has(id)) this.#watched.delete(id); }
  /** A conversation that ended without a pass has nothing to lose. */
  ended(id: string): void { if (!this.#watched.get(id)?.passed) this.#watched.delete(id); }
  /** Only takes note, because the caller is still answering whoever sent the steps. */
  runsUpdated(runIds: readonly string[]): void {
    if (!this.#watched.size) return;
    for (const id of runIds) this.#updated.add(id);
    this.#schedule(Math.max(0, this.#restUntil - performance.now()));
  }
  /** Called before runs are deleted. Throws when a result that they concern could not be written, so that they stay. */
  settle(runIds: readonly string[]): void {
    for (const runId of runIds) for (const id of this.#note(runId)) this.#lookNow(id);
  }
  /**
   * Called before a result is read, so that it knows every step that arrived. After a start it also reads the newest of the
   * stored runs, because the last daemon most likely missed those.
   */
  catchUp(): void {
    try { this.#sort(); this.#sortStored(); for (const id of this.#waiting) this.#lookNow(id); }
    catch { this.#remember(); this.#schedule(RETRY_MS); }
  }
  /** Nothing would remember what is still to be looked at. What cannot be written now is found again at the next start. */
  close(): void {
    try {
      this.#sort();
      for (const id of this.#waiting) this.#lookNow(id);
    } catch { /* The database is busy or gone. */ }
    this.forget();
  }
  forget(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null; this.#watched.clear(); this.#updated.clear(); this.#waiting.clear(); this.#stored = []; this.#searchStored = false;
  }

  #lookAt(id: string): void { this.#waiting.add(id); this.#schedule(0); }
  #schedule(ms: number): void { this.#timer ??= setTimeout(() => { this.#timer = null; this.#work(); }, ms); }
  #work(): void {
    try {
      this.#sort();
      const [id] = this.#waiting;
      // One at a time, so that many saved results do not hold up a request after a start.
      if (id !== undefined) this.#lookNow(id);
      else this.#sortStored();
    } catch { this.#remember(); return this.#schedule(RETRY_MS); }
    if (this.#waiting.size || this.#searchStored || this.#stored.length) this.#schedule(0);
  }
  /** The evidence can be gone before the next try, so what is known now is kept until it can be written. */
  #remember(): void {
    for (const id of this.#waiting) try { this.look(id, [...this.#watched.get(id)?.carriers ?? []], false); } catch { /* It is looked at again. */ }
  }
  #lookNow(id: string): void {
    const watched = this.#watched.get(id);
    try { if (watched?.passed && !this.look(id, [...watched.carriers])) this.#watched.delete(id); }
    catch (error) {
      if (!(error instanceof EvaluationError)) throw error;
      // The transcript was removed or cannot be read, so it can no longer show a pass.
      this.#watched.delete(id);
    }
    this.#waiting.delete(id);
  }
  #sort(): void {
    if (!this.#updated.size) return;
    const started = performance.now();
    for (const id of this.#updated) this.#note(id);
    this.#updated.clear();
    const ended = performance.now(); this.#restUntil = ended + Math.min(RETRY_MS, (ended - started) * REST);
  }
  #sortStored(): void {
    if (this.#searchStored) {
      const runIds = [...this.#watched.values()].flatMap(item => [...item.runIds]);
      const { runs, first } = this.db.query("SELECT count(DISTINCT s.run_id) runs,min(s.rowid) first FROM json_each(?) r JOIN spans s ON s.run_id=r.value").get(JSON.stringify(runIds)) as { runs: number; first: number | null };
      // When a checked run is gone, nothing says where to begin.
      this.#stored = (this.db.query("SELECT run_id id FROM spans WHERE rowid>=? GROUP BY run_id ORDER BY max(rowid)").all(runs === runIds.length ? first ?? 0 : 0) as Array<{ id: string }>).map(run => run.id);
      // A live message has no step and no place among them.
      const listed = new Set(this.#stored);
      this.#stored.push(...(this.db.query("SELECT DISTINCT trace_id id FROM live_events").all() as Array<{ id: string }>).map(run => run.id).filter(id => !listed.has(id)));
      this.#searchStored = false;
    }
    for (const until = performance.now() + SLICE_MS; this.#stored.length && performance.now() < until; this.#stored.pop()) this.#note(this.#stored.at(-1)!, false);
  }
  /** Finds the results that this run concerns. After a start, their own runs were looked at already. */
  #note(runId: string, own = true): string[] {
    const names = idsNamedIn(this.db, runId), concerned: string[] = [];
    for (const [id, { conversationId, runIds, turnIds, carriers }] of this.#watched) {
      if (!runIds.has(runId) && (names.has(conversationId) || [...turnIds].some(turnId => names.has(turnId) || getReplayTraces(turnId).includes(runId)))) carriers.add(runId);
      if (own && runIds.has(runId) || carriers.has(runId)) { this.#waiting.add(id); concerned.push(id); }
    }
    return concerned;
  }
}
