import type { Database } from "bun:sqlite";
import type { JudgeOptions, SettleCall } from "./judge";
import { evaluateRubric } from "./judge";
import type { JudgeConsent, RubricRule } from "./protocol";
import { PRICE_UNKNOWN, worstCaseMicrousd, type ModelCallRequest, type SpendLedger } from "./spend";
import { EvaluationError } from "./validation-primitives";

export const COST_LIMIT_REACHED = "Cost limit reached before this check", CALL_LIMIT_REACHED = "Call limit reached before this check";
export type Judge = typeof evaluateRubric;
export const toMicrousd = (usd: number): number => Math.round(usd * 1_000_000);

/** The most one call can cost in micro-USD, or null when the model has no known price. A local call has no price. */
export function callCeiling({ provider, model }: Pick<RubricRule, "provider" | "model">, promptBytes: number, maxOutputTokens: number): number | null {
  if (provider === "local") return 0;
  try { return worstCaseMicrousd({ target: { provider, model }, promptBytes, maxOutputTokens }); }
  catch (cause) { if (cause instanceof EvaluationError && cause.message === PRICE_UNKNOWN) return null; throw cause; }
}
/** A cost limit means nothing for a model without a price, so such a request is refused before anything is stored or sent. */
export function assertPriced(rules: readonly RubricRule[]): void {
  if (rules.some(rule => callCeiling(rule, 1, 1) === null)) throw new EvaluationError(PRICE_UNKNOWN);
}

/** Counts the calls of one operation. The passes of a batch share an operation, and so one counter. */
export interface CallCounter { get(operationId: string): number; add(operationId: string): void }
export function callCounter(db: Database): CallCounter {
  const calls = new Map<string, number>();
  // A call that was not sent costs exactly nothing. The rows outlive a restart, and local calls have none.
  const recorded = (id: string) => (db.query("SELECT count(*) n FROM provider_spend WHERE operation_id=? AND purpose IN ('judge','rubricTrial') AND NOT (status='settled' AND cost_known=1 AND charged_microusd=0)").get(id) as { n: number }).n;
  return {
    get: id => Math.max(calls.get(id) ?? 0, recorded(id)),
    add(id) {
      const count = (calls.get(id) ?? 0) + 1;
      calls.delete(id); calls.set(id, count);
      // Far more operations than can be active at once.
      if (calls.size > 2000) calls.delete(calls.keys().next().value!);
    },
  };
}

/** A judge that stays inside the limits a person gave. Both limits are checked just before each call, so parallel calls cannot pass them together. */
export function consentedJudge({ spend, consent, operationId, purpose, calls, judge = evaluateRubric }: {
  spend: SpendLedger; consent: JudgeConsent; operationId: string; purpose: Extract<ModelCallRequest["purpose"], "judge" | "rubricTrial">; calls: CallCounter; judge?: Judge;
}): Judge {
  const operationCapMicrousd = toMicrousd(consent.maxCostUsd);
  const admit: NonNullable<JudgeOptions["admit"]> = ({ provider, model, promptBytes, maxOutputTokens }) => {
    if (calls.get(operationId) >= consent.maxCalls) throw new EvaluationError(CALL_LIMIT_REACHED);
    let settle: SettleCall = () => undefined;
    if (provider !== "local") {
      let id: string;
      try { ({ id } = spend.reserve({ purpose, operationId, target: { provider, model }, promptBytes, maxOutputTokens, operationCapMicrousd })); }
      catch (cause) {
        if (!(cause instanceof EvaluationError)) throw new EvaluationError("The cost of this call could not be recorded, so it was not sent");
        throw cause.status === 409 ? new EvaluationError(COST_LIMIT_REACHED) : cause;
      }
      settle = outcome => {
        // After a close there is no database. The next start charges what is still held.
        try { spend.settle(id, outcome); } catch (error) { console.error("[runphantom] A judge cost could not be settled yet.", error instanceof Error ? error.message : ""); }
      };
    }
    calls.add(operationId);
    return settle;
  };
  return (rule, snapshot, input, options = {}) => judge(rule, snapshot, input, { ...options, admit });
}
