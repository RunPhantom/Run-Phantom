import type { Database } from "bun:sqlite";
import { getReplayTraces } from "../replay-map";
import { conversationOf, type TurnEvidence } from "./turn-evidence";
import { EvaluationError } from "./validation";

interface Watched { conversationId: string; runIds: ReadonlySet<string>; turnIds: ReadonlySet<string>; carriers: Set<string>; passed: boolean }
const RETRY_MS = 1000;

/**
 * Looks at a saved pass again as soon as a trace that concerns it changes. Without this, a change that nobody saw would be
 * lost when its run is deleted.
 */
export class PassWatch {
  readonly #watched = new Map<string, Watched>();
  readonly #updated = new Set<string>();
  readonly #waiting = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * `look` withdraws the result when its evidence no longer stands and says whether it is still a pass. `carriers` are the
   * runs that reported its conversation ID in any step, which the run itself does not always show.
   */
  constructor(private readonly db: Database, private readonly look: (id: string, carriers: readonly string[]) => boolean) {}

  /** Traces are noted from the first message on, because one can arrive before the last turn is checked. */
  begin(id: string, conversationId: string): void {
    this.#watched.set(id, { conversationId, runIds: new Set(), turnIds: new Set(), carriers: new Set(), passed: false });
  }
  passed(id: string, conversationId: string, evidence: readonly TurnEvidence[]): void {
    const carriers = this.#watched.get(id)?.carriers ?? new Set<string>();
    this.#watched.set(id, { conversationId, runIds: new Set(evidence.map(item => item.runId)), turnIds: new Set(evidence.map(item => item.turnId)), carriers, passed: true });
    this.#lookAt(id);
  }
  /** A conversation that ended without a pass has nothing to lose. */
  ended(id: string): void { if (!this.#watched.get(id)?.passed) this.#watched.delete(id); }
  /** Only takes note, because the caller is still answering whoever sent the steps. */
  runsUpdated(runIds: readonly string[]): void {
    if (!this.#watched.size) return;
    for (const id of runIds) this.#updated.add(id);
    this.#schedule(0);
  }
  forget(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null; this.#watched.clear(); this.#updated.clear(); this.#waiting.clear();
  }

  #lookAt(id: string): void { this.#waiting.add(id); this.#schedule(0); }
  #schedule(ms: number): void { this.#timer ??= setTimeout(() => { this.#timer = null; this.#work(); }, ms); }
  #work(): void {
    try { this.#sort(); } catch { return this.#schedule(RETRY_MS); }
    for (const id of this.#waiting) {
      const watched = this.#watched.get(id);
      try { if (watched?.passed && !this.look(id, [...watched.carriers])) this.#watched.delete(id); }
      catch (error) {
        if (!(error instanceof EvaluationError)) return this.#schedule(RETRY_MS);
        // The transcript was removed or cannot be read, so it can no longer show a pass.
        this.#watched.delete(id);
      }
      this.#waiting.delete(id);
      // One at a time after a start, so that many saved results do not hold up a request.
      if (this.#waiting.size) return this.#schedule(0);
    }
  }
  /** Finds the results that the updated runs concern. */
  #sort(): void {
    if (!this.#updated.size) return;
    const updated = [...this.#updated].map(id => ({ id, event: (this.db.query("SELECT event_id event FROM runs WHERE id=?").get(id) as { event: string | null } | null)?.event, conversation: conversationOf(this.db, id) }));
    for (const [id, { conversationId, runIds, turnIds, carriers }] of this.#watched) {
      for (const run of updated) if (run.conversation === conversationId) carriers.add(run.id);
      if (updated.some(run => runIds.has(run.id) || carriers.has(run.id) || !!run.event && turnIds.has(run.event))
        || [...turnIds].some(turnId => getReplayTraces(turnId).some(runId => this.#updated.has(runId)))) this.#waiting.add(id);
    }
    this.#updated.clear();
  }
}
