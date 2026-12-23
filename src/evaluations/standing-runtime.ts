import type { Database } from "bun:sqlite";
import type { StandingPreview } from "./protocol";
import { evaluateStanding, readRunEvidence } from "./standing-evaluate";
import { STANDING_LIMITS as S, type StandingTrendDetail } from "./standing-protocol";
import { covers, parseStandingDraft, StandingStore, type SavedOutcome } from "./standing-store";
import { EvaluationError } from "./validation-primitives";

export interface StandingClock {
  now: () => number;
  /** Calls `work` once after `ms`, and returns what cancels it. */
  after: (ms: number, work: () => void) => () => void;
}
const CLOCK: StandingClock = {
  now: Date.now,
  after(ms, work) {
    const timer = setTimeout(work, ms);
    timer.unref();
    return () => { clearTimeout(timer); };
  },
};
/** The share of the daemon's thread that checking may use while runs arrive, and otherwise. A queue worked off in one go would slow down the next arrivals. */
const BUSY_SHARE = 1 / 80, QUIET_SHARE = 1 / 2, BUSY_FOR_MS = 1_000, MAX_PAUSE_MS = 5_000;
const breathe = () => new Promise<void>(resolve => { setImmediate(resolve); });

interface Queued { seenAt: number; dueAt: number; failures?: number }
const RETRY_MS = 5_000, MAX_FAILURES = 3;

export class StandingRuntime {
  readonly store: StandingStore;
  #queue = new Map<string, Queued>();
  #cancelTimer: (() => void) | undefined;
  #timerAt = Infinity;
  #notBefore = 0;
  #lastArrival = -Infinity;
  #stopped = false;
  #generation = 0;
  #preview: Promise<unknown> | null = null;
  constructor(private readonly db: Database, private readonly clock: StandingClock = CLOCK) {
    this.store = new StandingStore(db, clock.now);
    // After the daemon answers its first requests. Nothing is evaluated before that.
    setImmediate(() => { this.#guard(() => { this.recover(); }); });
  }

  assertOpen(): void { if (this.#stopped) throw new EvaluationError("The workspace is being cleared. Try again.", 409); }
  queued(): string[] { return [...this.#queue.keys()]; }

  /** Runs inside the request that delivered the steps, so it only notes the run. */
  runsUpdated(runIds: readonly string[]): void {
    for (const id of runIds) this.store.runs.forgetRun(id);
    if (this.#stopped || !this.store.enabled().length) return;
    const now = this.#lastArrival = this.clock.now();
    for (const id of runIds) {
      // Left out, the run stays unchecked in the database, and is counted as missed from there.
      if (!this.#queue.has(id) && this.#queue.size >= S.MAX_QUEUE) continue;
      this.#queue.set(id, { seenAt: now, dueAt: now + S.QUIET_MS });
    }
    this.#schedule();
  }

  /** Queues the newest runs that arrived or changed while the daemon was stopped. The rest count as missed. */
  recover(): void {
    if (this.#stopped) return;
    const now = this.clock.now();
    for (const run of this.store.outdated().slice(0, S.MAX_RECOVERED)) if (!this.#queue.has(run.id)) this.#queue.set(run.id, { seenAt: Math.min(now, run.arrivedAt), dueAt: now });
    this.#schedule();
  }

  #schedule(): void {
    if (this.#stopped || !this.#queue.size) return;
    let due = Infinity;
    for (const item of this.#queue.values()) due = Math.min(due, item.dueAt);
    due = Math.max(due, this.#notBefore);
    if (this.#cancelTimer && this.#timerAt <= due) return;
    this.#cancelTimer?.();
    this.#timerAt = due;
    this.#cancelTimer = this.clock.after(Math.max(0, due - this.clock.now()), () => {
      this.#cancelTimer = undefined;
      this.#guard(() => { this.#step(); });
      this.#schedule();
    });
  }
  #guard(work: () => void): void {
    try { work(); } catch (error) { console.error("[runphantom] A live check could not finish.", error); }
  }
  #step(): void {
    const now = this.clock.now();
    let next: [string, Queued] | undefined;
    for (const item of this.#queue) if (item[1].dueAt <= now && (!next || item[1].dueAt < next[1].dueAt)) next = item;
    if (!next) return;
    const [id, item] = next, started = performance.now();
    this.#queue.delete(id);
    try { this.#check(id, item, now); }
    catch (error) {
      // A run that cannot be checked ends as missed.
      const failures = (item.failures ?? 0) + 1;
      if (failures < MAX_FAILURES) this.#queue.set(id, { ...item, failures, dueAt: now + RETRY_MS });
      this.#guard(() => { throw error; });
    }
    const spent = performance.now() - started;
    this.#notBefore = this.clock.now() + Math.min(MAX_PAUSE_MS, spent / (now - this.#lastArrival < BUSY_FOR_MS ? BUSY_SHARE : QUIET_SHARE));
  }
  #check(id: string, item: Queued, now: number): void {
    const [run] = this.store.runs.select("r.id=?", [id]);
    if (!run) return;
    if (!run.finished && now < item.seenAt + S.UNFINISHED_AFTER_MS) {
      this.#queue.set(id, { seenAt: item.seenAt, dueAt: item.seenAt + S.UNFINISHED_AFTER_MS });
      return;
    }
    const checks = this.store.enabled(), ownerless = run.agent === null && !run.finished;
    const evidence = ownerless || checks.some(check => covers(check, run)) ? readRunEvidence(this.db, run) : null;
    this.store.save(run, new Map<string, SavedOutcome>(evidence ? checks.flatMap(check => covers(check, run) ? [[check.id, evaluateStanding(check.rules, evidence)]]
      : ownerless ? [[check.id, { ...evaluateStanding(check.rules, evidence), aside: "unknownAgent" }]] : []) : []));
  }

  trend(id: string, days: number, timeZone: string): StandingTrendDetail { return this.store.trend(id, days, timeZone, this.queued()); }

  /** What the rules say about the newest runs. Lets other work in between two runs, and keeps nothing. */
  async preview(body: unknown, signal: AbortSignal): Promise<StandingPreview> {
    const draft = parseStandingDraft(body);
    this.assertOpen();
    if (this.#preview) throw new EvaluationError("Another preview is still running. Try again in a moment.", 409);
    const generation = this.#generation, work = this.#runPreview(draft, () => signal.aborted || this.#generation !== generation);
    this.#preview = work;
    try { return await work; } finally { if (this.#preview === work) this.#preview = null; }
  }
  async #runPreview(draft: ReturnType<typeof parseStandingDraft>, stopped: () => boolean): Promise<StandingPreview> {
    const halt = () => { if (stopped()) throw new EvaluationError("The preview was stopped.", 409); };
    const runs: string[] = [];
    for (const batch of this.store.runs.scan("1", [])) {
      runs.push(...batch.filter(run => covers(draft, run)).map(run => run.id));
      if (runs.length >= S.MAX_PREVIEW) break;
      await breathe();
      halt();
    }
    const preview: StandingPreview = { scanned: 0, pass: 0, fail: 0, inconclusive: 0, notFinished: 0, failingRunIds: [] };
    for (const id of runs.slice(0, S.MAX_PREVIEW)) {
      await breathe();
      halt();
      const [current] = this.store.runs.select("r.id=?", [id]), evidence = current && readRunEvidence(this.db, current);
      if (!evidence) continue;
      const outcome = evaluateStanding(draft.rules, evidence);
      preview.scanned++;
      if (outcome.notFinished) { preview.notFinished++; continue; }
      preview[outcome.status]++;
      if (outcome.status === "fail") preview.failingRunIds.push(id);
    }
    return preview;
  }

  async beginClear(): Promise<void> {
    this.#stopped = true;
    this.#generation++;
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    this.#queue.clear();
    await this.#preview?.catch(() => undefined);
  }
  finishClear(): void {
    this.store.forgetRuns();
    this.#notBefore = 0;
    this.#stopped = false;
  }
  close(): Promise<void> { return this.beginClear(); }
}
