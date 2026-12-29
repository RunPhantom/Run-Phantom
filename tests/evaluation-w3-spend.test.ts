import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSpendLedger, PRICE_UNKNOWN, type ModelCallRequest } from "../src/evaluations/spend";
import { reserveComparisonAttempt } from "../src/prompts/spend-ledger";
import { applyMigrations } from "./helpers/migrated-database";

let db: Database;
beforeEach(() => { db = applyMigrations(new Database(":memory:")); });
afterEach(() => db.close());
const ledger = (openai = 0, anthropic = 0) => createSpendLedger(db, { providerCeilings: { openai, anthropic }, now: () => 1 });
const call = (changes: Partial<ModelCallRequest> = {}): ModelCallRequest => ({ purpose: "judge", operationId: "operation", target: { provider: "openai", model: "gpt-4.1" },
  promptBytes: 1000, maxOutputTokens: 100, operationCapMicrousd: 1_000_000, ...changes });
const rows = () => db.query("SELECT status,held_microusd held,charged_microusd charged,cost_known known FROM provider_spend ORDER BY rowid").all();
const worst = reserveComparisonAttempt("x".repeat(1000), { provider: "openai", model: "gpt-4.1" }, 100).microusd;

test("a call holds its worst case, and only the real cost stays", () => {
  const spend = ledger(), { id, reservedMicrousd } = spend.reserve(call());
  expect(reservedMicrousd).toBe(worst);
  expect(spend.operation("operation")).toEqual({ chargedMicrousd: 0, heldMicrousd: worst, unknownCostCalls: 0 });
  spend.settle(id, { sent: true, costUsd: 0.0001234 });
  expect(spend.operation("operation")).toEqual({ chargedMicrousd: 124, heldMicrousd: 0, unknownCostCalls: 0 });
  spend.settle(id, { sent: true, costUsd: 5 });
  expect(spend.operation("operation").chargedMicrousd).toBe(124);
});
test("a call that was never sent costs nothing, and an unknown cost is charged in full", () => {
  const spend = ledger();
  spend.settle(spend.reserve(call()).id, { sent: false });
  expect(spend.operation("operation").chargedMicrousd).toBe(0);
  for (const costUsd of [null, NaN, -1]) spend.settle(spend.reserve(call()).id, { sent: true, costUsd });
  expect(spend.operation("operation")).toEqual({ chargedMicrousd: 3 * worst, heldMicrousd: 0, unknownCostCalls: 3 });
});
test("the limit counts what is still held", () => {
  const spend = ledger(), limited = call({ operationCapMicrousd: 2 * worst });
  spend.reserve(limited); spend.reserve(limited);
  expect(() => spend.reserve(limited)).toThrow("Cost limit reached");
  expect(spend.reserve({ ...limited, operationId: "other" }).reservedMicrousd).toBe(worst);
  expect(rows()).toHaveLength(3);
});
test("a model without a price is refused, and nothing is recorded", () => {
  expect(() => ledger().reserve(call({ target: { provider: "openai", model: "a-model-nobody-priced" } }))).toThrow(PRICE_UNKNOWN);
  for (const promptBytes of [-1, 1.5, NaN]) expect(() => ledger().reserve(call({ promptBytes }))).toThrow("Invalid model call");
  expect(rows()).toEqual([]);
});
test("a prompt past the usual context is held at the higher price for long ones", () => {
  // 301,024 input tokens at $5 and 100 output tokens at $22.50 per million. The ordinary rate is half of that.
  expect(ledger().reserve(call({ target: { provider: "openai", model: "gpt-5.4" }, promptBytes: 300_000, operationCapMicrousd: 100_000_000 })).reservedMicrousd).toBe(1_507_370);
});
test("a call that OpenAI may write to its cache is held at the write price", () => {
  // (1000 + 1024) input tokens at 1.25x $0.10 and 100 output tokens at $0.50 per million, rounded up.
  expect(ledger().reserve(call({ target: { provider: "openai", model: "gpt-6-luna" } })).reservedMicrousd).toBe(303);
  // The same tokens at 1.25x $1 and $5.
  expect(ledger().reserve(call({ target: { provider: "openai", model: "gpt-6.1-terra" } })).reservedMicrousd).toBe(3030);
  // Anthropic caches only on request: $2 and $10.
  expect(ledger().reserve(call({ target: { provider: "anthropic", model: "claude-sonnet-5-6" } })).reservedMicrousd).toBe(5048);
});
test("prompt runs share the provider limit with comparisons, and judges do not", () => {
  const spend = ledger(2 * worst);
  spend.reserve(call({ purpose: "promptRun", operationId: "a" })); spend.reserve(call({ purpose: "playedUser", operationId: "b" }));
  expect(() => spend.reserve(call({ purpose: "promptRun", operationId: "c" }))).toThrow("spending limit for this provider");
  expect(() => ledger().reserve(call({ purpose: "promptRun", operationId: "d", target: { provider: "anthropic", model: "claude-sonnet-4-6" } }))).toThrow("spending limit for this provider");
  expect(spend.reserve(call({ operationId: "e" })).reservedMicrousd).toBe(worst);
});
test("a call that was in flight when the daemon stopped is charged in full at the next start", () => {
  ledger().reserve(call());
  expect(rows()).toEqual([{ status: "held", held: worst, charged: 0, known: 1 }]);
  expect(ledger().operation("operation")).toEqual({ chargedMicrousd: worst, heldMicrousd: 0, unknownCostCalls: 1 });
});
test("the record cannot be deleted, reopened or lowered", () => {
  const spend = ledger(), { id } = spend.reserve(call());
  spend.settle(id, { sent: true, costUsd: 0.001 });
  expect(() => db.exec("DELETE FROM provider_spend")).toThrow("Spend retained");
  expect(() => db.exec("UPDATE provider_spend SET charged_microusd=0")).toThrow("Immutable spend record");
  expect(() => spend.settle("unknown", { sent: false })).toThrow("Unknown spend reservation");
});
