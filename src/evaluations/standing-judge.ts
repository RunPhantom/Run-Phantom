import type { Database } from "bun:sqlite";
import { callCounter, consentedJudge, CALL_LIMIT_REACHED, COST_LIMIT_REACHED, type CallCounter, type Judge } from "./judge-consent";
import { judgeKeyFor } from "./judge-reuse";
import type { RuleResult, StandingCheck } from "./protocol";
import type { SpendLedger } from "./spend";
import { decided, evaluateStanding, readRunEvidence } from "./standing-evaluate";
import { STANDING_LIMITS as S, type StandingJudging } from "./standing-protocol";
import { localDay, type StandingStore } from "./standing-store";

interface Waiting { checkId: string; revision: number; runId: string; writes: number }
const PARALLEL = 2;
/** Forgets the oldest entry when there are more than `most`. */
function keep<T>(map: Map<string, T>, key: string, value: T, most: number): void {
  map.set(key, value);
  if (map.size > most) map.delete(map.keys().next().value!);
}

/**
 * Asks the model judges of live checks, one run at a time and apart from the daemon's own work. A run that waits here is stored as
 * missed until its answer is, so nothing is forgotten when the daemon stops or a limit of the day is reached.
 */
export class StandingJudge {
  #waiting = new Map<string, Waiting>();
  #running = new Map<string, Promise<void>>();
  #abort = new AbortController();
  /** By operation: what the database knew when this process first asked, and every call since. */
  #calls = new Map<string, number>();
  /** An exporter can send the same run again, and later steps often change nothing that the model reads. */
  #answers = new Map<string, RuleResult>();
  /** By operation, so it is over with the day. A new limit starts over. */
  #reached = new Map<string, { limits: string; by: "calls" | "cost" }>();
  /**
   * Checks that had no money for a run while another of their runs was going on. An open call holds the most it can cost, and gives
   * most of that back when it ends. So their next run goes alone, and only a run that went alone can say that the money is spent.
   */
  #alone = new Set<string>();
  constructor(private readonly db: Database, private readonly store: StandingStore, private readonly spend: SpendLedger, private readonly now: () => number, private readonly ask?: Judge) {}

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
    const operation = this.#operation(id), { chargedMicrousd, heldMicrousd, unknownCostCalls } = this.spend.operation(operation), calls = this.#counter(id).get(operation);
    const reached = this.#reached.get(operation);
    return { calls, costUsd: (chargedMicrousd + heldMicrousd) / 1_000_000, unknownCostCalls, ...(reached?.limits === JSON.stringify(judging) ? { reached: reached.by } : {}) };
  }
  async stop(): Promise<void> {
    this.#waiting.clear();
    this.#alone.clear();
    this.#abort.abort();
    await Promise.all(this.#running.values());
    this.#abort = new AbortController();
  }

  /** The limits are per day, so each day is an operation of its own in the ledger. */
  #operation(checkId: string): string { return `live-check:${checkId}:${localDay(this.now(), Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}`; }
  #counter(checkId: string): CallCounter {
    const set = (operation: string, count: number) => { this.#calls.delete(operation); keep(this.#calls, operation, count, 2 * S.MAX_CHECKS); return count; };
    // Kept from the first look on. The ledger would show a call before `add` counts it.
    const get = (operation: string) => this.#calls.get(operation) ?? set(operation, callCounter(this.db).get(operation) + this.store.localCalls(checkId, new Date(this.now()).setHours(0, 0, 0, 0)));
    return { get, add: operation => { set(operation, get(operation) + 1); } };
  }
  #next(): void {
    for (const [key, item] of this.#waiting) {
      if (this.#running.size >= PARALLEL) return;
      // The same run got more steps while it was being judged. It starts again when that is over.
      if (this.#running.has(key)) continue;
      const alone = this.#alone.has(item.checkId);
      if (alone && [...this.#running.keys()].some(other => other.startsWith(`${item.checkId} `))) continue;
      this.#waiting.delete(key);
      const work = this.#judge(item, alone, this.#abort.signal).catch((error: unknown) => { console.error("[runphantom] A live check could not ask its judge.", error); })
        .finally(() => { this.#running.delete(key); this.#next(); });
      this.#running.set(key, work);
    }
  }
  /** Puts a run in front of the others, unless newer steps of it wait already. */
  #again(item: Waiting): void {
    const key = `${item.checkId} ${item.runId}`;
    if (!this.#waiting.has(key)) this.#waiting = new Map([[key, item], ...this.#waiting]);
  }
  async #judge(item: Waiting, alone: boolean, signal: AbortSignal): Promise<void> {
    const { checkId, revision, runId, writes } = item;
    // Lets the request that delivered the steps finish first.
    await new Promise<void>(resolve => { setImmediate(resolve); });
    const current = () => this.store.enabled().find(item => item.id === checkId && item.revision === revision);
    const check = current(), [run] = this.store.runs.select("r.id=?", [runId]);
    if (signal.aborted || !check?.judging || run?.writes !== writes) return;
    const evidence = readRunEvidence(this.db, run);
    if (!evidence) return;
    const outcome = evaluateStanding(check.rules, evidence);
    if ("snapshot" in evidence && outcome.asks) {
      const operationId = this.#operation(checkId);
      let { judging } = check;
      const calls = this.#counter(checkId), input = evidence.snapshot.input;
      const stop = (by: "calls" | "cost") => { this.#reached.delete(operationId); keep(this.#reached, operationId, { limits: JSON.stringify(judging), by }, 2 * S.MAX_CHECKS); };
      const open = check.rules.flatMap((rule, index) => {
        if (rule.kind !== "rubric") return [];
        const id = `${checkId} ${revision} ${index} ${runId}`, before = this.#answers.get(id);
        if (before && before.judgeKey === judgeKeyFor(rule, { snapshot: evidence.snapshot, case: { input } })) { outcome.checks[index] = before; return []; }
        return [{ rule, index, id }];
      });
      if (open.length && calls.get(operationId) + open.length > judging.maxCallsPerDay) { stop("calls"); return; }
      for (const { rule, index, id } of open) {
        // Somebody may have switched the check off or changed its limits while the last answer was on its way.
        const now = current()?.judging;
        if (!now) return;
        judging = now;
        const judge = consentedJudge({ spend: this.spend, consent: { maxCalls: judging.maxCallsPerDay, maxCostUsd: judging.maxCostUsdPerDay }, operationId, purpose: "judge", calls, ...(this.ask ? { judge: this.ask } : {}) });
        const result = await judge(rule, evidence.snapshot, input, { signal });
        if (signal.aborted) return;
        if (result.reason === COST_LIMIT_REACHED && !alone) { this.#alone.add(checkId); this.#again(item); return; }
        if (result.reason === COST_LIMIT_REACHED || result.reason === CALL_LIMIT_REACHED) { stop(result.reason === COST_LIMIT_REACHED ? "cost" : "calls"); return; }
        outcome.checks[index] = result;
        this.#answers.delete(id);
        if (result.judgeKey && result.status !== "inconclusive") keep(this.#answers, id, result, S.MAX_QUEUE);
      }
      this.#alone.delete(checkId);
    }
    this.store.saveJudged(run, check, { ...outcome, status: decided(outcome.checks) });
  }
}
