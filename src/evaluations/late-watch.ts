import type { Database } from "bun:sqlite";
import { callsNamedOn } from "./turn-evidence";
import { getReplayTraces, setReplayTrace } from "../replay-map";
import { changedSince, takeBack, withdrawResults, type GradedTrace } from "./late-steps";
import { correctReads } from "./store";

/** One graded case in the record of a batch. `late` stays, also when the trace is deleted afterwards. */
export type GradedCase = { pass: number; caseId: string; late?: true } & GradedTrace;
const POLL_MS = 500, MAX_RETRY_MS = 5000;
/** Traces checked in one go after a start, so that a large history does not hold up everything else. */
const CHUNK = 10;
type ByBatch = Map<string, Set<string>>;
const add = (list: ByBatch, batchId: string, runId: string) => { list.set(batchId, (list.get(batchId) ?? new Set()).add(runId)); };

/**
 * Follows the traces that batches graded. A change is recorded in the batch and taken back in every saved result.
 * The database can be busy or full at any moment, so a change stays in memory until all of that is written, and every
 * result that is read until then is corrected on the way.
 */
export class LateStepWatch {
  readonly #batchesOf = new Map<string, Set<string>>(); readonly #attempts = new Map<string, { batchId: string; runId: string }>();
  /** Runs with new steps, and by batch the graded runs to compare: those with news at once, those that only might have some in small parts. */
  readonly #updated = new Set<string>(); readonly #due: ByBatch = new Map(); readonly #unsure: ByBatch = new Map();
  /** Graded runs that did change, by batch, until everything saved about them says so. */
  readonly #changed: ByBatch = new Map();
  #cancel: (() => void) | null = null;
  #failures = 0;
  #recalled = false;

  constructor(private readonly db: Database, private readonly assertOwner: () => void) {
    // The last daemon may have ended before it could look at a change or take a result back.
    for (const { id, graded } of db.query(`SELECT id,json_extract(record,'$.graded') graded FROM dataset_execution_batches b WHERE record IS NOT NULL AND json_valid(record)
      AND EXISTS(SELECT 1 FROM json_each(b.experiment_ids) e JOIN evaluation_experiments x ON x.id=e.value) ORDER BY created_at DESC,rowid DESC`).iterate() as Iterable<{ id: string; graded: string }>) {
      this.follow(id, JSON.parse(graded) as GradedCase[]);
    }
    correctReads({
      runIds: () => {
        const unknown = this.#look();
        return [...[...this.#changed.values()].flatMap(runs => [...runs]), ...unknown];
      },
      // A run that a person chose was graded as it was at that moment, so only results of agent calls are corrected.
      correct: experiment => {
        if (!experiment.batch && !experiment.derivedFrom) return;
        const unknown = this.#look(new Set(experiment.results.map(result => result.runId)));
        if (this.#changed.size || unknown.length) takeBack(experiment, result => this.changed(result.runId) || unknown.includes(result.runId));
      },
    });
  }

  /** Each trace is compared once more now, because it could change between its grading and this call. */
  follow(batchId: string, graded: readonly GradedCase[]): void {
    for (const { runId, attemptId, late } of graded) {
      if (late) { add(this.#changed, batchId, runId); continue; }
      this.#batchesOf.set(runId, (this.#batchesOf.get(runId) ?? new Set()).add(batchId));
      this.#attempts.set(attemptId, { batchId, runId });
      add(this.#unsure, batchId, runId);
    }
    this.#schedule(0);
  }
  /** Only notes which runs changed, because the caller is still answering whoever sent the steps. */
  runsUpdated(runIds: readonly string[]): void {
    if (!this.#attempts.size) return;
    for (const id of runIds) this.#updated.add(id);
    this.#schedule(0);
  }
  /** Looks at everything that arrived for this batch until now. */
  settle(batchId: string): void { this.#work(batchId); }
  /** Whether a graded run is known to have changed and that is not written everywhere yet. */
  changed(runId: string): boolean { return [...this.#changed.values()].some(runs => runs.has(runId)); }
  forget(): void {
    this.#cancel?.(); this.#cancel = null;
    for (const list of [this.#batchesOf, this.#attempts, this.#updated, this.#due, this.#unsure, this.#changed]) list.clear();
  }

  /**
   * For a reader that cannot wait until the runs it is about to show have had their turn. Without a list, all of them.
   * Returns those that could not be compared, which are unknown for this reader and are tried again.
   */
  #look(wanted?: ReadonlySet<string>): string[] {
    const unknown: string[] = [];
    if (this.#due.size || this.#unsure.size || this.#updated.size) this.#resolve();
    for (const list of [this.#due, this.#unsure]) for (const [batchId, waiting] of [...list]) {
      const runs = wanted ? [...waiting].filter(id => wanted.has(id)) : [...waiting];
      try { this.#compare(list, batchId, runs); } catch { unknown.push(...runs); }
    }
    return unknown;
  }
  #schedule(ms: number): void {
    this.#cancel?.();
    const work = () => { this.#cancel = null; this.#work(); };
    if (ms) { const timer = setTimeout(work, ms); timer.unref(); this.#cancel = () => clearTimeout(timer); }
    else { const timer = setImmediate(work); this.#cancel = () => clearImmediate(timer); }
  }
  #work(only?: string): void {
    // A new owner of the profile does this at its own start.
    try { this.assertOwner(); } catch { return; }
    let failure: unknown = null;
    try {
      this.#resolve();
      let left = only === undefined ? CHUNK : Infinity;
      for (const [batchId, waiting] of [...this.#due]) if (only === undefined || only === batchId) this.#compare(this.#due, batchId, [...waiting]);
      for (const [batchId, waiting] of [...this.#unsure]) if (left > 0 && (only === undefined || only === batchId)) {
        const runs = [...waiting].slice(0, left);
        left -= runs.length;
        this.#compare(this.#unsure, batchId, runs);
      }
    } catch (error) { failure = error; }
    // One damaged record must not keep the others from being written.
    for (const [batchId, runs] of this.#changed) if (only === undefined || only === batchId) try {
      this.#mark(batchId, runs);
      if (this.#withdraw(batchId)) this.#changed.delete(batchId);
    } catch (error) {
      failure = error;
      // Each further try would wait for the same lock again.
      if ((error as { code?: unknown }).code === "SQLITE_BUSY") break;
    }
    if (failure === null) this.#failures = 0;
    else if (!this.#failures++) console.error("[runphantom] Late steps of a graded trace could not be recorded yet. Run Phantom keeps trying.", failure);
    if (this.#updated.size || this.#due.size || this.#unsure.size || this.#changed.size) {
      this.#schedule(this.#failures ? Math.min(POLL_MS * 2 ** (this.#failures - 1), MAX_RETRY_MS) : this.#due.size || this.#unsure.size ? 0 : POLL_MS);
    }
  }
  /**
   * Claims by a step that does not name its run are only kept in memory, so after a start they are read back from the stored steps. A second
   * claim comes after the graded trace, so older steps are left out.
   */
  #recall(): void {
    if (this.#recalled) return;
    const { first } = this.db.query("SELECT min(s.rowid) first FROM json_each(?) r JOIN spans s ON s.run_id=r.value").get(JSON.stringify([...this.#batchesOf.keys()])) as { first: number | null };
    if (first !== null) {
      for (const { runId, attributes } of this.db.query("SELECT run_id runId,attributes FROM spans WHERE rowid>=? AND (instr(attributes,'replayRunId') OR instr(attributes,'replay.run_id') OR instr(attributes,'event.id') OR instr(attributes,'eventId') OR instr(attributes,'event_id'))").iterate(first) as Iterable<{ runId: string; attributes: string }>) {
        let values: Record<string, unknown>;
        try { values = JSON.parse(attributes) as Record<string, unknown>; } catch { continue; }
        for (const id of callsNamedOn(values)) { const graded = this.#attempts.get(id); if (graded && graded.runId !== runId) setReplayTrace(id, runId); }
      }
    }
    this.#recalled = true;
  }
  /** An update can belong to a graded run, or to another run that claims the same call. */
  #resolve(): void {
    this.#recall();
    if (!this.#updated.size) return;
    for (const runId of this.#updated) {
      for (const batchId of this.#batchesOf.get(runId) ?? []) add(this.#due, batchId, runId);
      const row = this.db.query("SELECT event_id event FROM runs WHERE id=?").get(runId) as { event: string | null } | null, claimed = row?.event ? this.#attempts.get(row.event) : undefined;
      if (claimed) add(this.#due, claimed.batchId, claimed.runId);
    }
    for (const [attemptId, { batchId, runId }] of this.#attempts) if (getReplayTraces(attemptId).some(id => this.#updated.has(id))) add(this.#due, batchId, runId);
    this.#updated.clear();
  }
  /** Only reads, so it finds a change also while nothing can be written. */
  #compare(list: ByBatch, batchId: string, runIds: readonly string[]): void {
    if (!runIds.length) return;
    const waiting = list.get(batchId)!, runs = new Set(runIds);
    for (const item of this.#graded(batchId)?.graded ?? []) if (runs.has(item.runId) && !item.late && changedSince(this.db, item)) add(this.#changed, batchId, item.runId);
    for (const id of runs) waiting.delete(id);
    if (!waiting.size) list.delete(batchId);
  }
  #graded(batchId: string): { graded: GradedCase[]; experiments: string[] } | null {
    const row = this.db.query("SELECT json_extract(record,'$.graded') graded,experiment_ids experiments FROM dataset_execution_batches WHERE id=? AND record IS NOT NULL").get(batchId) as { graded: string; experiments: string } | null;
    return row && { graded: JSON.parse(row.graded) as GradedCase[], experiments: JSON.parse(row.experiments) as string[] };
  }
  #mark(batchId: string, runs: ReadonlySet<string>): void {
    this.db.transaction(() => {
      const row = this.db.query("SELECT record FROM dataset_execution_batches WHERE id=? AND record IS NOT NULL").get(batchId) as { record: string } | null;
      if (!row) return;
      const record = JSON.parse(row.record) as { graded: GradedCase[] }, changed = record.graded.filter(item => runs.has(item.runId) && !item.late);
      for (const item of changed) item.late = true;
      if (changed.length) this.db.query("UPDATE dataset_execution_batches SET record=? WHERE id=?").run(JSON.stringify(record), batchId);
    }).immediate();
  }
  /** False while a result is still being graded, so that it is taken back afterwards. */
  #withdraw(batchId: string): boolean {
    const saved = this.#graded(batchId);
    return !saved || saved.experiments.map((experimentId, index) => {
      const cases = new Set(saved.graded.filter(item => item.late && item.pass === index + 1).map(item => item.caseId));
      return !cases.size || withdrawResults(this.db, experimentId, cases);
    }).every(Boolean);
  }
}
