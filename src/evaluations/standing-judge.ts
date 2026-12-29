import type { Database } from "bun:sqlite";
import { callCounter, consentedJudge, CALL_LIMIT_REACHED, COST_LIMIT_REACHED, type Judge } from "./judge-consent";
import type { RuleResult, StandingCheck } from "./protocol";
import type { SpendLedger } from "./spend";
import { decided, evaluateStanding, readRunEvidence } from "./standing-evaluate";
import { STANDING_LIMITS as S, type StandingJudging } from "./standing-protocol";
import { localDay, type StandingStore } from "./standing-store";

interface Waiting { checkId: string; revision: number; runId: string; writes: number }
const PARALLEL = 2;

/**
 * Asks the model judges of live checks, one run at a time and apart from the daemon's own work. A run that waits here is stored as
 * missed until its answer is, so nothing is forgotten when the daemon stops or a limit of the day is reached.
 */
export class StandingJudge {
  #waiting = new Map<string, Waiting>();
  #running = new Map<string, Promise<void>>();
  #abort = new AbortController();
  readonly #calls;
  /** By operation, so it is over with the day. A new limit starts over. */
  #reached = new Map<string, { limits: string; by: "calls" | "cost" }>();
  constructor(private readonly db: Database, private readonly store: StandingStore, private readonly spend: SpendLedger, private readonly now: () => number, private readonly ask?: Judge) { this.#calls = callCounter(db); }

  add(check: Pick<StandingCheck, "id" | "revision">, run: { id: string; writes: number }): void {
    const key = `${check.id} ${run.id}`;
    if (!this.#waiting.has(key) && this.#waiting.size >= S.MAX_QUEUE) return;
    this.#waiting.set(key, { checkId: check.id, revision: check.revision, runId: run.id, writes: run.writes });
    this.#next();
  }
  /** The runs that one check is still going to ask about. */
  waiting(checkId: string): ReadonlySet<string> {
    return new Set([...this.#waiting.keys(), ...this.#running.keys()].filter(key => key.startsWith(`${checkId} `)).map(key => key.slice(checkId.length + 1)));
  }
  today({ id, judging }: Pick<StandingCheck, "id" | "judging">): StandingJudging | undefined {
    if (!judging) return undefined;
    const operation = this.#operation(id), { chargedMicrousd, heldMicrousd, unknownCostCalls } = this.spend.operation(operation), calls = this.#calls.get(operation);
    const reached = this.#reached.get(operation);
    return { calls, costUsd: (chargedMicrousd + heldMicrousd) / 1_000_000, unknownCostCalls, ...(reached?.limits === JSON.stringify(judging) ? { reached: reached.by } : {}) };
  }
  async stop(): Promise<void> {
    this.#waiting.clear();
    this.#abort.abort();
    await Promise.all(this.#running.values());
    this.#abort = new AbortController();
  }

  /** The limits are per day, so each day is an operation of its own in the ledger. */
  #operation(checkId: string): string { return `live-check:${checkId}:${localDay(this.now(), Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}`; }
  #next(): void {
    for (const [key, item] of this.#waiting) {
      if (this.#running.size >= PARALLEL) return;
      // The same run got more steps while it was being judged. It starts again when that is over.
      if (this.#running.has(key)) continue;
      this.#waiting.delete(key);
      const work = this.#judge(item, this.#abort.signal).catch((error: unknown) => { console.error("[runphantom] A live check could not ask its judge.", error); })
        .finally(() => { this.#running.delete(key); this.#next(); });
      this.#running.set(key, work);
    }
  }
  async #judge({ checkId, revision, runId, writes }: Waiting, signal: AbortSignal): Promise<void> {
    // Lets the request that delivered the steps finish first.
    await new Promise<void>(resolve => { setImmediate(resolve); });
    const check = this.store.enabled().find(item => item.id === checkId && item.revision === revision), [run] = this.store.runs.select("r.id=?", [runId]);
    if (signal.aborted || !check?.judging || run?.writes !== writes) return;
    const evidence = readRunEvidence(this.db, run);
    if (!evidence) return;
    const outcome = evaluateStanding(check.rules, evidence);
    if ("snapshot" in evidence && outcome.asks) {
      const operationId = this.#operation(checkId), { maxCallsPerDay: maxCalls, maxCostUsdPerDay: maxCostUsd } = check.judging;
      const judge = consentedJudge({ spend: this.spend, consent: { maxCalls, maxCostUsd }, operationId, purpose: "judge", calls: this.#calls, ...(this.ask ? { judge: this.ask } : {}) });
      const rubrics = check.rules.filter(rule => rule.kind === "rubric").length;
      const stop = (by: "calls" | "cost") => { this.#reached.delete(operationId); this.#reached.set(operationId, { limits: JSON.stringify(check.judging), by }); if (this.#reached.size > 2 * S.MAX_CHECKS) this.#reached.delete(this.#reached.keys().next().value!); };
      if (this.#calls.get(operationId) + rubrics > maxCalls) { stop("calls"); return; }
      for (const [index, rule] of check.rules.entries()) {
        if (rule.kind !== "rubric") continue;
        const result: RuleResult = await judge(rule, evidence.snapshot, evidence.snapshot.input, { signal });
        if (signal.aborted) return;
        if (result.reason === COST_LIMIT_REACHED || result.reason === CALL_LIMIT_REACHED) { stop(result.reason === COST_LIMIT_REACHED ? "cost" : "calls"); return; }
        outcome.checks[index] = result;
      }
    }
    this.store.saveJudged(run, check, { ...outcome, status: decided(outcome.checks) });
  }
}
