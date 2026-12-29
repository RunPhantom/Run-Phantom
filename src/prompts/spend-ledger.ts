import { freezeRateRevision } from "../pricing/rates";
import { normalizeUsage } from "../pricing/usage";
import { calculateCost } from "../pricing/calculator";
import { PRICING_VERSION, TOKEN_CATEGORIES, type CategoryRate, type FrozenRateRevision, type TokenCategory } from "../pricing/protocol";
import { COMPARISON_LIMITS, COMPARISON_MODELS, comparisonTarget, ComparisonError, type ComparisonTarget } from "./comparison-protocol";
import { promptInteger, promptText } from "./protocol";

const firstObserved = "2026-10-13", currentObserved = "2026-11-08", writesObserved = "2026-12-30";
const openaiPricing = "https://developers.openai.com/api/docs/pricing", claudePricing = "https://platform.claude.com/docs/en/about-claude/pricing";
const quotes = {
  "gpt-6.1-terra": { input: 1, output: 5, cache: 0.05, cacheWrite: 1.25, reference: openaiPricing, alias: null, observed: writesObserved, longContextAbove: 272000 },
  "gpt-5.4": { input: 2.5, output: 15, cache: 0.25, cacheWrite: "included", reference: openaiPricing, alias: "gpt-5.4-2026-03-05", observed: writesObserved, longContextAbove: 272000 },
  "gpt-4.1": { input: 2, output: 8, cache: 0.5, cacheWrite: "included", reference: openaiPricing, alias: "gpt-4.1-2025-04-14", observed: writesObserved, longContextAbove: null },
  "claude-sonnet-5-5": { input: 2, output: 10, cache: 0.1, cacheWrite: null, reference: claudePricing, alias: null, observed: currentObserved, longContextAbove: null },
  "claude-opus-4-6": { input: 5, output: 25, cache: 0.5, cacheWrite: null, reference: claudePricing, alias: null, observed: firstObserved, longContextAbove: null },
  "claude-sonnet-4-6": { input: 3, output: 15, cache: 0.3, cacheWrite: null, reference: claudePricing, alias: null, observed: firstObserved, longContextAbove: null },
  "gpt-6.3-astra": { input: 8, output: 40, cache: 0.4, cacheWrite: 10, reference: openaiPricing, alias: null, observed: writesObserved, longContextAbove: 272000 },
  "gpt-6-luna": { input: 0.1, output: 0.5, cache: 0.01, cacheWrite: 0.125, reference: openaiPricing, alias: null, observed: writesObserved, longContextAbove: 272000 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cache: 0.02, cacheWrite: "included", reference: openaiPricing, alias: "gpt-5.4-nano-2026-03-17", observed: writesObserved, longContextAbove: null },
  "claude-opus-5-6": { input: 4, output: 20, cache: 0.2, cacheWrite: null, reference: claudePricing, alias: null, observed: writesObserved, longContextAbove: null },
  "claude-sonnet-5-6": { input: 2, output: 10, cache: 0.1, cacheWrite: null, reference: claudePricing, alias: null, observed: writesObserved, longContextAbove: null },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache: 0.01, cacheWrite: null, reference: claudePricing, alias: null, observed: writesObserved, longContextAbove: 100000 },
} as const satisfies Record<(typeof COMPARISON_MODELS)[number]["model"], unknown>;
const notApplicable = Object.fromEntries(TOKEN_CATEGORIES.map(category => [category, { kind: "not_applicable" }])) as Record<TokenCategory, CategoryRate>;
const priced = (usdPerMillionTokens: number): CategoryRate => ({ kind: "priced", usdPerMillionTokens });
/** Public standard text quotes are estimates; credentials and provider invoices are separate. */
export function comparisonRate(targetValue: ComparisonTarget): FrozenRateRevision {
  const target = comparisonTarget(targetValue), quote = quotes[target.model as keyof typeof quotes];
  const longContext = quote.longContextAbove === null ? [] : [{ maxContextTokens: null, categories: { ...notApplicable, input: { kind: "unavailable" as const }, output: { kind: "unavailable" as const }, cache_read: { kind: "unavailable" as const }, reasoning: { kind: "included" as const } } }];
  return freezeRateRevision({ version: PRICING_VERSION, ...target, tier: "standard", revision: `comparison-standard-text-${quote.observed}:${target.model}`, currency: "USD", unit: "usd_per_million_tokens",
    source: { kind: "manual", name: "Frozen official standard text quote", reference: quote.reference, observedAt: `${quote.observed}T00:00:00.000Z` },
    aliases: quote.alias ? [{ provider: target.provider, model: quote.alias, tier: "standard" }] : [],
    bands: [{ maxContextTokens: quote.longContextAbove, categories: { ...notApplicable, input: priced(quote.input), output: priced(quote.output), cache_read: priced(quote.cache),
      ...(quote.cacheWrite === null ? {} : { cache_write: quote.cacheWrite === "included" ? { kind: "included" } : priced(quote.cacheWrite) }),
      reasoning: { kind: "included" } } }, ...longContext] });
}
export interface ComparisonUsage {
  readonly model?: unknown; readonly inputTokens?: unknown; readonly outputTokens?: unknown; readonly cacheReadTokens?: unknown;
  readonly cacheWriteTokens?: unknown; readonly reasoningTokens?: unknown; readonly tier?: unknown; readonly contextTokens?: unknown;
}
/**
 * Rounds up to whole micro-USD after discarding binary floating-point noise below a nano-USD (the precision of the
 * displayed estimate). A plain Math.ceil turned 16 x $2.5/M + 43 x $15/M = 685.0000000000001 µ$ into a 686 µ$ charge.
 */
export function ceilMicrousd(microusd: number): number {
  return Math.ceil(Number(microusd.toFixed(3)));
}
export function reserveComparisonAttempt(compiledValue: string, target: ComparisonTarget, outputValue: number): { microusd: number; inputTokenCeiling: number; rate: FrozenRateRevision } {
  const compiled = promptText(compiledValue, COMPARISON_LIMITS.inputBytes), output = promptInteger(outputValue, COMPARISON_LIMITS.outputTokens), rate = comparisonRate(target);
  const inputTokenCeiling = Buffer.byteLength(compiled) + 1024, categories = rate.bands[0].categories;
  if (categories.input.kind !== "priced" || categories.output.kind !== "priced") throw new ComparisonError("budget_refused");
  // One text-only user message, no tools/system and no cache request. Byte count deliberately over-reserves tokenizer input.
  // OpenAI caches unasked, so the whole prompt may be billed as a write.
  const inputRate = (categories.cache_write.kind === "priced" ? categories.cache_write : categories.input).usdPerMillionTokens;
  const microusd = ceilMicrousd(inputTokenCeiling * inputRate + output * categories.output.usdPerMillionTokens);
  if (!Number.isSafeInteger(microusd) || microusd < 1 || microusd > COMPARISON_LIMITS.providerBudgetMicrousd) throw new ComparisonError("budget_refused");
  return { microusd, inputTokenCeiling, rate };
}
export function estimateComparisonUsage(target: ComparisonTarget, source: ComparisonUsage, rate: FrozenRateRevision = comparisonRate(target)) {
  const attributes: Record<string, unknown> = { "gen_ai.provider.name": target.provider, "runphantom.usage.tier": source.tier ?? "standard",
    "gen_ai.response.model": source.model, "runphantom.usage.input_includes_cache": target.provider === "openai",
    "runphantom.usage.output_includes_reasoning": true, "runphantom.usage.input_categories_disjoint": true, "runphantom.usage.output_categories_disjoint": true };
  for (const [sourceKey, attribute] of [["inputTokens", "gen_ai.usage.input_tokens"], ["outputTokens", "gen_ai.usage.output_tokens"],
    ["cacheReadTokens", "runphantom.usage.cache_read_tokens"], ["cacheWriteTokens", "runphantom.usage.cache_write_tokens"], ["reasoningTokens", "runphantom.usage.reasoning_tokens"]] as const) {
    if (source[sourceKey] !== undefined) attributes[attribute] = source[sourceKey];
  }
  // Replies of OpenAI models that do not charge for cache writes may leave the count out.
  if (target.provider === "openai" && source.cacheWriteTokens === undefined) attributes["runphantom.usage.cache_write_tokens"] = 0;
  if (source.contextTokens !== undefined) attributes["runphantom.usage.context_tokens"] = source.contextTokens;
  const usage = normalizeUsage(attributes), estimate = calculateCost(usage, rate);
  return { usage, estimate, invoiceUsd: null };
}

/** Environment configuration is a ceiling, never a statement of actual remaining provider balance. */
export function comparisonBudgetMicrousd(value: string | undefined): number {
  if (value === undefined || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(value)) return 0;
  const amount = Number(value) * 1000000;
  return Number.isSafeInteger(amount) && amount >= 0 && amount <= COMPARISON_LIMITS.providerBudgetMicrousd ? amount : 0;
}
