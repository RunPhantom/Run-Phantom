import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { worstCaseListPrice } from "../pricing/list-prices";
import { comparisonTarget } from "../prompts/comparison-protocol";
import { ceilMicrousd, estimateComparisonUsage } from "../prompts/spend-ledger";
import { EvaluationError } from "./validation-primitives";

export interface ModelCallRequest {
  purpose: "judge" | "rubricTrial" | "playedUser" | "promptRun"; operationId: string;
  target: { provider: "openai" | "anthropic"; model: string }; promptBytes: number; maxOutputTokens: number; operationCapMicrousd: number;
}
export interface SpendReservation { readonly id: string; readonly reservedMicrousd: number }
export interface SpendLedger {
  /** Throws before any network use when the model has no known price or either ceiling would be crossed. */
  reserve(request: ModelCallRequest): SpendReservation;
  /** `null` usage after a request may have been sent charges the whole reservation. */
  settle(id: string, outcome: { sent: false } | { sent: true; costUsd: number | null }): void;
  operation(operationId: string): { chargedMicrousd: number; heldMicrousd: number; unknownCostCalls: number };
}
type Provider = ModelCallRequest["target"]["provider"];
/** Room for the role names and separators that a provider counts around the prompt. */
const MESSAGE_TOKENS = 1024;
/** These share the ceiling that prompt comparisons have. A judge has only the limit that the person gave it. */
const SHARED: ReadonlySet<ModelCallRequest["purpose"]> = new Set(["promptRun", "playedUser"]);
export const SHARED_SPEND_SQL = "SELECT coalesce(sum(charged_microusd),0) charge,coalesce(sum(held_microusd),0) hold FROM provider_spend WHERE provider=? AND purpose IN ('promptRun','playedUser')";
export const PRICE_UNKNOWN = "No price is known for this model, so a limit cannot be enforced. Choose another model.";

/** One token never has less than one byte, so this is never too low. */
export function worstCaseMicrousd({ target, promptBytes, maxOutputTokens }: Pick<ModelCallRequest, "target" | "promptBytes" | "maxOutputTokens">): number {
  const inputTokens = promptBytes + MESSAGE_TOKENS;
  let usd: number | null = null;
  try {
    const { estimate } = estimateComparisonUsage(comparisonTarget(target), { inputTokens, outputTokens: maxOutputTokens, cacheReadTokens: 0, cacheWriteTokens: target.provider === "openai" ? inputTokens : 0, reasoningTokens: 0 });
    if (estimate.coverage === "complete") usd = estimate.totalUsd;
  } catch { /* Not one of the comparison models. */ }
  if (usd === null) {
    const estimate = worstCaseListPrice({ model: target.model, provider: target.provider, inputTokens, outputTokens: maxOutputTokens });
    if (estimate.kind === "estimated") usd = estimate.totalUsd;
  }
  const microusd = usd === null ? NaN : ceilMicrousd(usd * 1_000_000);
  if (!Number.isSafeInteger(microusd) || microusd < 1) throw new EvaluationError(PRICE_UNKNOWN);
  return microusd;
}

export function createSpendLedger(db: Database, options: { providerCeilings: Readonly<Record<Provider, number>>; now?: () => number }): SpendLedger {
  const { providerCeilings, now = Date.now } = options;
  // A call that was in flight when the daemon stopped may have been billed.
  db.query("UPDATE provider_spend SET status='settled',held_microusd=0,charged_microusd=reserved_microusd,cost_known=0 WHERE status='held'").run();
  const operation = (operationId: string) => db.query(`SELECT coalesce(sum(charged_microusd),0) chargedMicrousd,coalesce(sum(held_microusd),0) heldMicrousd,
    coalesce(sum(status='settled' AND cost_known=0),0) unknownCostCalls FROM provider_spend WHERE operation_id=?`).get(operationId) as ReturnType<SpendLedger["operation"]>;
  return {
    operation,
    reserve(request) {
      const { purpose, operationId, target: { provider, model }, promptBytes, maxOutputTokens, operationCapMicrousd } = request;
      if (![promptBytes, maxOutputTokens, operationCapMicrousd].every(value => Number.isSafeInteger(value) && value >= 0)) throw new EvaluationError("Invalid model call");
      const reservedMicrousd = worstCaseMicrousd(request), id = randomUUID();
      db.transaction(() => {
        const used = operation(operationId);
        if (used.chargedMicrousd + used.heldMicrousd + reservedMicrousd > operationCapMicrousd) throw new EvaluationError("Cost limit reached before this call", 409);
        if (SHARED.has(purpose)) {
          const own = db.query(SHARED_SPEND_SQL).get(provider) as { charge: number; hold: number };
          const comparisons = db.query("SELECT coalesce(sum(charge_microusd),0)+coalesce(sum(hold_microusd),0) amount,coalesce(max(budget_breach),0) breach FROM prompt_comparison_attempts WHERE provider=?").get(provider) as { amount: number; breach: number };
          if (comparisons.breach || own.charge + own.hold + comparisons.amount + reservedMicrousd > providerCeilings[provider]) throw new EvaluationError("The spending limit for this provider is reached", 409);
        }
        db.query("INSERT INTO provider_spend VALUES(?,?,?,?,?,'held',?,?,0,1,?)").run(id, purpose, operationId, provider, model, reservedMicrousd, reservedMicrousd, now());
      }).immediate();
      return { id, reservedMicrousd };
    },
    settle(id, outcome) {
      const row = db.query("SELECT status,reserved_microusd reserved FROM provider_spend WHERE id=?").get(id) as { status: string; reserved: number } | null;
      if (!row) throw new EvaluationError("Unknown spend reservation", 404);
      if (row.status === "settled") return;
      const cost = outcome.sent ? outcome.costUsd : 0, charged = cost !== null && Number.isFinite(cost) && cost >= 0 ? ceilMicrousd(cost * 1_000_000) : null;
      db.query("UPDATE provider_spend SET status='settled',held_microusd=0,charged_microusd=?,cost_known=? WHERE id=? AND status='held'").run(charged ?? row.reserved, charged === null ? 0 : 1, id);
    },
  };
}
