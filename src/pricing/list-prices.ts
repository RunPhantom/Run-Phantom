import { calculateCost } from "./calculator";
import { PRICING_VERSION, TIMED_CACHE_WRITES, TOKEN_CATEGORIES, type CategoryRate, type FrozenRateRevision, type NormalizedUsage, type TokenCategory } from "./protocol";
import { freezeRateRevision } from "./rates";
import { normalizeUsage, providerIdentity, validTokenCount } from "./usage";

/**
 * Bundled, offline list prices for first-party OpenAI, Anthropic and Google
 * Gemini text generation, in USD per million tokens (standard tier, no batch,
 * no data-residency or regional multiplier). Every row without `lastListed`
 * was read from the provider's official pricing page on PRICE_TABLE_AS_OF:
 *
 * - OpenAI: https://developers.openai.com/api/docs/pricing (Standard tier
 *   text tokens; "Short: <=272K input tokens" / "Long: >272K"; cached input;
 *   from GPT-5.6 on, 30-minute cache writes 1.25x and 12-hour writes 2.5x).
 *   Trusted-access models (Cyber, Life Sciences) and the legal and healthcare
 *   configurations are not in this table.
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 *   (Model pricing table; cache hits 0.1x base input, 0.05x on Opus and
 *   Sonnet 5.5 and 5.6; 5-minute cache writes 1.25x, 1-hour writes 2x; Haiku 5.5 is
 *   priced by prompt length over 100,000 tokens, counting cache reads and
 *   writes). The Fable and Mythos models are not in this table.
 * - Google: https://aistudio.google.com/docs/pricing (the former
 *   ai.google.dev/gemini-api/docs/pricing URL redirects here; Paid tier, text
 *   input and context caching; Pro models change price for prompts over
 *   200k tokens).
 *
 * Input, output, cache reads and cache writes are priced. Cache storage, audio and image
 * tokens, tool fees (web search, grounding) and discounts are excluded, so
 * every figure produced from this table is an estimate. Gemini output prices
 * include thinking tokens; an estimate counts them only when the
 * instrumentation reports them inside output tokens.
 */
export const PRICE_TABLE_AS_OF = "2026-12-30";
export const PRICE_TABLE_REVISION = `runphantom-list-prices/${PRICE_TABLE_AS_OF}`;
export const LIST_PRICE_PROVIDER = "runphantom-list-prices";
export const LIST_PRICE_TIER = "list-input-output";

export const PRICE_SOURCES = Object.freeze({
  openai: { name: "OpenAI API pricing", url: "https://developers.openai.com/api/docs/pricing" },
  anthropic: { name: "Anthropic Claude API pricing", url: "https://platform.claude.com/docs/en/about-claude/pricing" },
  google: { name: "Google Gemini API pricing", url: "https://aistudio.google.com/docs/pricing" },
} as const);
export type PriceFamily = keyof typeof PRICE_SOURCES;

interface PriceBand { readonly maxPromptTokens: number | null; readonly input: number; readonly output: number }
/** Cache-write prices as fractions of each band's input price; `cache_write` is the default for a write of unreported lifetime. */
type CacheWriteRatios = Readonly<Partial<Record<"cache_write" | typeof TIMED_CACHE_WRITES[number], number>>>;
interface ListPrice {
  readonly bands: readonly PriceBand[];
  /**
   * Cache-hit price as a fraction of each band's input price, read from the
   * provider page; absent when the page lists no cached-input price.
   */
  readonly cachedInputRatio?: number;
  readonly cacheWriteRatios?: CacheWriteRatios;
}
export interface ListPriceEntry extends ListPrice {
  readonly family: PriceFamily;
  readonly model: string;
  /** Exact ids the provider reports for this price, such as dated snapshots. */
  readonly aliases?: readonly string[];
  /** Snapshots that share this id's prefix but were priced differently; never matched by suffix stripping. */
  readonly excludedSnapshots?: readonly string[];
  /** When the page last listed a row it has since dropped. The row stays, so captures of that model keep an estimate. */
  readonly lastListed?: string;
  /** Exclusive end of this price, from the provider's announced change; later calls are unpriced. */
  readonly effectiveUntil?: string;
  /** Prices the provider has already published for later dates, in ascending order; each replaces the one before from `from` on. */
  readonly changes?: readonly ListPriceChange[];
}
export interface ListPriceChange extends ListPrice { readonly from: string }

const flat = (input: number, output: number): PriceBand[] => [{ maxPromptTokens: null, input, output }];
const tiered = (threshold: number, low: [number, number], high: [number, number]): PriceBand[] =>
  [{ maxPromptTokens: threshold, input: low[0], output: low[1] }, { maxPromptTokens: null, input: high[0], output: high[1] }];

const ANTHROPIC_WRITES: CacheWriteRatios = { cache_write: 1.25, cache_write_5m: 1.25, cache_write_1h: 2 };
const OPENAI_WRITES: CacheWriteRatios = { cache_write: 1.25, cache_write_30m: 1.25, cache_write_12h: 2.5 };
// Google's page: "Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your
// service tier's base input rate." It does not call Gemini Helium a Gemini 4 model.
const gemini4Writes = (input: number, output: number): ListPriceChange =>
  ({ from: "2027-01-12T00:00:00.000Z", bands: flat(input, output), cachedInputRatio: 0.05, cacheWriteRatios: { cache_write: 1.25 } });

export const LIST_PRICES: readonly ListPriceEntry[] = Object.freeze([
  { family: "openai", model: "gpt-6.3-astra", bands: tiered(272_000, [8, 40], [16, 60]), cachedInputRatio: 0.05, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6.2-astra", bands: tiered(272_000, [8, 40], [16, 60]), cachedInputRatio: 0.05, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6.2-sol", bands: tiered(272_000, [2, 10], [4, 15]), cachedInputRatio: 0.05, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6.1-sol", bands: tiered(272_000, [2, 10], [4, 15]), cachedInputRatio: 0.05, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6.1-terra", bands: tiered(272_000, [1, 5], [2, 7.5]), cachedInputRatio: 0.05, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6-astra", bands: tiered(272_000, [10, 50], [20, 75]), cachedInputRatio: 0.1, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6-sol", bands: tiered(272_000, [2, 10], [4, 15]), cachedInputRatio: 0.1, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-6-luna", bands: tiered(272_000, [0.1, 0.5], [0.2, 0.75]), cachedInputRatio: 0.1, cacheWriteRatios: OPENAI_WRITES },
  // $4 / $20 on 2026-11-25. The page gives no date for the change, so earlier calls are estimated at the new price too.
  { family: "openai", model: "gpt-5.6-sol", bands: tiered(272_000, [5, 30], [10, 45]), cachedInputRatio: 0.1, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-5.6-terra", bands: tiered(272_000, [2, 12], [4, 18]), cachedInputRatio: 0.1, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-5.6-luna", bands: tiered(272_000, [0.2, 1.2], [0.4, 1.8]), cachedInputRatio: 0.1, cacheWriteRatios: OPENAI_WRITES },
  { family: "openai", model: "gpt-5.5", aliases: ["gpt-5.5-2026-04-23"], bands: tiered(272_000, [5, 30], [10, 45]), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5.5-pro", aliases: ["gpt-5.5-pro-2026-04-23"], bands: tiered(272_000, [30, 180], [60, 270]) },
  { family: "openai", model: "gpt-5.4", aliases: ["gpt-5.4-2026-03-05"], bands: tiered(272_000, [2.5, 15], [5, 22.5]), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5.4-pro", aliases: ["gpt-5.4-pro-2026-03-05"], bands: tiered(272_000, [30, 180], [60, 270]) },
  { family: "openai", model: "gpt-5.4-mini", aliases: ["gpt-5.4-mini-2026-03-17"], bands: flat(0.75, 4.5), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5.4-nano", aliases: ["gpt-5.4-nano-2026-03-17"], bands: flat(0.2, 1.25), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5.2", aliases: ["gpt-5.2-2025-12-11"], bands: flat(1.75, 14), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5.2-pro", aliases: ["gpt-5.2-pro-2025-12-11"], bands: flat(21, 168) },
  { family: "openai", model: "gpt-5.1", aliases: ["gpt-5.1-2025-11-13"], bands: flat(1.25, 10), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5", lastListed: "2026-11-25", aliases: ["gpt-5-2025-08-07"], bands: flat(1.25, 10), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5-mini", lastListed: "2026-11-25", aliases: ["gpt-5-mini-2025-08-07"], bands: flat(0.25, 2), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5-nano", lastListed: "2026-11-25", aliases: ["gpt-5-nano-2025-08-07"], bands: flat(0.05, 0.4), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5-pro", lastListed: "2026-11-25", aliases: ["gpt-5-pro-2025-10-06"], bands: flat(15, 120) },
  { family: "openai", model: "gpt-5.3-codex", bands: flat(1.75, 14), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-5-search-api", bands: flat(1.25, 10), cachedInputRatio: 0.1 },
  { family: "openai", model: "chat-latest", bands: flat(5, 30), cachedInputRatio: 0.1 },
  { family: "openai", model: "gpt-4.1", aliases: ["gpt-4.1-2025-04-14"], bands: flat(2, 8), cachedInputRatio: 0.25 },
  { family: "openai", model: "gpt-4.1-mini", aliases: ["gpt-4.1-mini-2025-04-14"], bands: flat(0.4, 1.6), cachedInputRatio: 0.25 },
  // gpt-4o-2024-05-13 launched at $5/$15 and is not the price listed for gpt-4o.
  { family: "openai", model: "gpt-4o", aliases: ["gpt-4o-2024-08-06", "gpt-4o-2024-11-20"], excludedSnapshots: ["gpt-4o-2024-05-13"], bands: flat(2.5, 10), cachedInputRatio: 0.5 },
  { family: "openai", model: "gpt-4o-mini", aliases: ["gpt-4o-mini-2024-07-18"], bands: flat(0.15, 0.6), cachedInputRatio: 0.5 },
  { family: "openai", model: "o3-pro", lastListed: "2026-11-25", bands: flat(20, 80) },
  { family: "openai", model: "o3", lastListed: "2026-11-25", aliases: ["o3-2025-04-16"], bands: flat(2, 8), cachedInputRatio: 0.25 },

  { family: "anthropic", model: "claude-opus-5-6", bands: flat(4, 20), cachedInputRatio: 0.05 },
  { family: "anthropic", model: "claude-sonnet-5-6", bands: flat(2, 10), cachedInputRatio: 0.05 },
  { family: "anthropic", model: "claude-opus-5-5", bands: flat(4, 20), cachedInputRatio: 0.05 },
  { family: "anthropic", model: "claude-sonnet-5-5", bands: flat(2, 10), cachedInputRatio: 0.05 },
  { family: "anthropic", model: "claude-haiku-5-5", bands: tiered(100_000, [0.1, 0.5], [0.5, 2.5]), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-opus-5", bands: flat(5, 25), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-sonnet-5", bands: flat(2, 10), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-opus-4-8", bands: flat(5, 25), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-opus-4-7", bands: flat(5, 25), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-opus-4-6", bands: flat(5, 25), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-sonnet-4-6", bands: flat(3, 15), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-opus-4-5-20251101", aliases: ["claude-opus-4-5"], bands: flat(5, 25), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-sonnet-4-5-20250929", aliases: ["claude-sonnet-4-5"], bands: flat(3, 15), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-haiku-4-5-20251001", aliases: ["claude-haiku-4-5"], bands: flat(1, 5), cachedInputRatio: 0.1 },
  // Retired on the first-party API but still listed, so earlier captures of them get estimates.
  { family: "anthropic", model: "claude-opus-4-1-20250805", aliases: ["claude-opus-4-1"], bands: flat(15, 75), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-opus-4-20250514", aliases: ["claude-opus-4-0"], bands: flat(15, 75), cachedInputRatio: 0.1 },
  { family: "anthropic", model: "claude-sonnet-4-20250514", aliases: ["claude-sonnet-4-0"], bands: flat(3, 15), cachedInputRatio: 0.1 },

  // Google's page on 2026-11-25: "Effective December 1, 2026, all API requests to gemini-2.5-pro
  // will automatically route to [Gemini 3.8 Flash] and be billed at Gemini 3.8
  // Flash rates", and gemini-2.5-flash likewise at Gemini 3.5 Flash-Lite rates.
  // The changes below repeat those models' rows.
  { family: "google", model: "gemini-2.5-pro", lastListed: "2026-11-25", bands: tiered(200_000, [1.25, 10], [2.5, 15]), cachedInputRatio: 0.1, changes: [
    { from: "2026-12-01T00:00:00.000Z", bands: flat(0.75, 3.75), cachedInputRatio: 0.1 },
    { from: "2027-01-01T00:00:00.000Z", bands: flat(1.5, 7.5), cachedInputRatio: 0.1 },
  ] },
  { family: "google", model: "gemini-2.5-flash", lastListed: "2026-11-25", bands: flat(0.3, 2.5), cachedInputRatio: 0.1, changes: [{ from: "2026-12-01T00:00:00.000Z", bands: flat(0.3, 2.5), cachedInputRatio: 0.1 }] },
  { family: "google", model: "gemini-2.5-flash-lite", bands: flat(0.1, 0.4), cachedInputRatio: 0.1 },
  { family: "google", model: "gemini-3-flash-preview", bands: flat(0.5, 3), cachedInputRatio: 0.1 },
  { family: "google", model: "gemini-3.1-pro-preview", aliases: ["gemini-3.1-pro-preview-customtools"], bands: tiered(200_000, [2, 12], [4, 18]), cachedInputRatio: 0.1 },
  { family: "google", model: "gemini-3.1-flash-lite", bands: flat(0.25, 1.5), cachedInputRatio: 0.1 },
  { family: "google", model: "gemini-3.5-flash-lite", bands: flat(0.3, 2.5), cachedInputRatio: 0.1 },
  // Google's page lists $0.75 / $3.75 through 2026-12-31 and $1.50 / $7.50 from 2027-01-01 for both.
  { family: "google", model: "gemini-3.6-flash", bands: flat(0.75, 3.75), cachedInputRatio: 0.1, changes: [{ from: "2027-01-01T00:00:00.000Z", bands: flat(1.5, 7.5), cachedInputRatio: 0.1 }] },
  { family: "google", model: "gemini-3.8-flash", bands: flat(0.75, 3.75), cachedInputRatio: 0.1, changes: [{ from: "2027-01-01T00:00:00.000Z", bands: flat(1.5, 7.5), cachedInputRatio: 0.1 }] },
  { family: "google", model: "gemini-helium", bands: flat(1.5, 7.5), cachedInputRatio: 0.05 },
  { family: "google", model: "gemini-4-neon", bands: flat(3, 15), cachedInputRatio: 0.05, changes: [gemini4Writes(3, 15)] },
  { family: "google", model: "gemini-4-hydrogen", bands: flat(1.5, 7.5), cachedInputRatio: 0.05, changes: [gemini4Writes(1.5, 7.5)] },
  // $2 / $10 had an announced end on 2026-12-01. The page of 2026-12-30 lists $4 / $20, taken to apply from that end on.
  { family: "google", model: "gemini-4-carbon", bands: flat(2, 10), cachedInputRatio: 0.05, changes: [
    { from: "2026-12-01T00:00:00.000Z", bands: flat(4, 20), cachedInputRatio: 0.05 }, gemini4Writes(4, 20),
  ] },
  { family: "google", model: "gemini-4-argon", lastListed: "2026-11-25", bands: flat(2, 10), cachedInputRatio: 0.05, effectiveUntil: "2026-12-01T00:00:00.000Z" },
] satisfies ListPriceEntry[]);

const priced = (usdPerMillionTokens: number): CategoryRate => ({ kind: "priced", usdPerMillionTokens });

/** OpenAI models without a write price bill a written token as ordinary input, so the count is already in the input. */
function cacheRates(family: PriceFamily, price: ListPrice, input: number): Partial<Record<TokenCategory, CategoryRate>> {
  const writes = family === "anthropic" ? ANTHROPIC_WRITES : price.cacheWriteRatios;
  return {
    ...(price.cachedInputRatio === undefined ? {} : { cache_read: priced(input * price.cachedInputRatio) }),
    ...(writes ? Object.fromEntries(Object.entries(writes).map(([category, ratio]) => [category, priced(input * ratio)]))
      : family === "openai" ? { cache_write: { kind: "included" } } : {}),
  };
}

function revisionFor(entry: ListPriceEntry, change?: ListPriceChange): FrozenRateRevision {
  const source = PRICE_SOURCES[entry.family];
  const notPriced = Object.fromEntries(TOKEN_CATEGORIES.map(category => [category, { kind: "not_applicable" }])) as Record<TokenCategory, CategoryRate>;
  const from = change?.from.slice(0, 10), price = change ?? entry, readOn = entry.lastListed ?? PRICE_TABLE_AS_OF;
  return freezeRateRevision({
    version: PRICING_VERSION, provider: LIST_PRICE_PROVIDER, model: entry.model, tier: LIST_PRICE_TIER,
    revision: from ? `${PRICE_TABLE_REVISION}/from-${from}` : PRICE_TABLE_REVISION, currency: "USD", unit: "usd_per_million_tokens",
    source: { kind: "catalogue", name: `${source.name}, list price as of ${readOn}${from ? `, effective from ${from}` : ""}`, reference: source.url, observedAt: `${readOn}T00:00:00.000Z` },
    aliases: (entry.aliases ?? []).map(alias => ({ provider: LIST_PRICE_PROVIDER, model: alias, tier: LIST_PRICE_TIER })),
    bands: price.bands.map(band => ({ maxContextTokens: band.maxPromptTokens, categories: {
      ...notPriced, input: priced(band.input), output: priced(band.output), ...cacheRates(entry.family, price, band.input),
    } })),
  });
}

const REVISIONS = new Map<ListPriceEntry, FrozenRateRevision>(LIST_PRICES.map(entry => [entry, revisionFor(entry)]));
const CHANGE_REVISIONS = new Map<ListPriceEntry, ReadonlyArray<{ from: number; revision: FrozenRateRevision }>>(LIST_PRICES.filter(entry => entry.changes?.length)
  .map(entry => [entry, entry.changes!.map(change => ({ from: Date.parse(change.from), revision: revisionFor(entry, change) }))]));
/** Every priced period: one revision per row, plus one per published future price. */
export const LIST_PRICE_REVISIONS: readonly FrozenRateRevision[] = Object.freeze([...REVISIONS.values(), ...[...CHANGE_REVISIONS.values()].flatMap(list => list.map(item => item.revision))]);

const DATED_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest)$/;

/**
 * Resolves a reported model id against catalogue identities. Exact ids win.
 * Otherwise one dated or "-latest" suffix (gpt-5-nano-2025-08-07,
 * claude-haiku-4-5-20251001) is stripped, and the stripped id must name
 * exactly one identity; an ambiguous or absent match stays unpriced.
 */
export function resolveModelIdentity<T>(model: string, lookup: (identity: string) => readonly T[], excluded?: (model: string) => boolean): T | null {
  const exact = lookup(model);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  if (excluded?.(model)) return null;
  const stripped = model.replace(DATED_SUFFIX, "");
  if (stripped === model || !stripped.length) return null;
  const matches = lookup(stripped);
  return matches.length === 1 ? matches[0] : null;
}

const BY_IDENTITY = new Map<string, ListPriceEntry[]>();
for (const entry of LIST_PRICES) {
  for (const identity of new Set([entry.model, ...(entry.aliases ?? [])])) {
    const list = BY_IDENTITY.get(identity) ?? [];
    list.push(entry);
    BY_IDENTITY.set(identity, list);
  }
}
const EXCLUDED = new Set(LIST_PRICES.flatMap(entry => entry.excludedSnapshots ?? []));

/**
 * Providers billed by the first party. A span routed through another vendor
 * (Bedrock, Vertex AI, Azure, a proxy) has its own prices, so it stays
 * unpriced; an absent provider is judged by the model id alone.
 */
function providerMatches(family: PriceFamily, provider: string | null | undefined): boolean {
  if (!provider) return true;
  const value = provider.trim().toLowerCase();
  if (family === "google") return value === "google" || value === "gemini" || value === "gcp.gemini" || value.startsWith("google.") || value === "google_genai";
  return value === family || value.startsWith(`${family}.`);
}

export interface ListPriceMatch { readonly entry: ListPriceEntry; readonly revision: FrozenRateRevision }

const RESOLVED = new Map<string, ListPriceEntry | null>();
const RESOLVED_LIMIT = 4_096;

function resolveEntry(model: string, provider: string | null | undefined): ListPriceEntry | null {
  const key = `${model}\u0000${provider ?? ""}`;
  const cached = RESOLVED.get(key);
  if (cached !== undefined) return cached;
  const entry = resolveModelIdentity(model.startsWith("models/") ? model.slice("models/".length) : model, identity => BY_IDENTITY.get(identity) ?? [], id => EXCLUDED.has(id));
  const result = entry && providerMatches(entry.family, provider) ? entry : null;
  if (RESOLVED.size >= RESOLVED_LIMIT) RESOLVED.clear();
  RESOLVED.set(key, result);
  return result;
}

export function lookupListPrice(model: string | null | undefined, options: { provider?: string | null; at?: number | null } = {}): ListPriceMatch | null {
  if (!model) return null;
  const entry = resolveEntry(model, options.provider);
  if (!entry) return null;
  if (entry.effectiveUntil && typeof options.at === "number" && options.at >= Date.parse(entry.effectiveUntil)) return null;
  const at = options.at;
  const started = typeof at === "number" ? (CHANGE_REVISIONS.get(entry) ?? []).filter(item => at >= item.from) : [];
  const change = started[started.length - 1];
  return { entry, revision: change?.revision ?? REVISIONS.get(entry)! };
}

export interface ListPriceUsage {
  readonly model: string | null | undefined;
  readonly provider?: string | null;
  readonly inputTokens: number | null | undefined;
  readonly outputTokens: number | null | undefined;
  readonly cacheReadTokens?: number | null;
  /** A cache write of unreported lifetime; priced as the provider's default, 5 minutes at Anthropic and 30 at OpenAI. */
  readonly cacheWriteTokens?: number | null;
  readonly cacheWrite5mTokens?: number | null;
  readonly cacheWrite1hTokens?: number | null;
  readonly cacheWrite30mTokens?: number | null;
  readonly cacheWrite12hTokens?: number | null;
  /**
   * Whether inputTokens already counts the cache tokens. OpenAI and Gemini
   * report cached tokens inside the prompt total; the Anthropic API reports
   * them separately, but OpenTelemetry instrumentations may sum them in.
   * Null or absent means "infer it", which fails closed when ambiguous.
   */
  readonly inputIncludesCache?: boolean | null;
  /** Call time in epoch ms; prices with an announced end are unavailable after it. */
  readonly at?: number | null;
}

/**
 * Claude Code hook spans keep Anthropic's usage under `usage`, where
 * freshInputTokens (the span's input_tokens) excludes cache reads and writes
 * (src/coding-hooks/projection.ts). Other spans use the captured gen_ai
 * cache attributes and the exporter's runphantom.usage.input_includes_cache.
 */
export function spanCacheUsage(values: Record<string, unknown>, normalized?: NormalizedUsage): Pick<ListPriceUsage, "cacheReadTokens" | "cacheWriteTokens" | "cacheWrite5mTokens" | "cacheWrite1hTokens" | "cacheWrite30mTokens" | "cacheWrite12hTokens" | "inputIncludesCache"> {
  const hook = values.usage;
  if ((values.source === "claude_hook" || values.source === "cursor_hook") && hook && typeof hook === "object" && !Array.isArray(hook)) {
    const usage = hook as Record<string, unknown>;
    const count = (value: unknown) => typeof value === "number" ? value : null;
    return { cacheReadTokens: count(usage.cacheReadInputTokens), cacheWriteTokens: count(usage.cacheCreatedInputTokens), inputIncludesCache: false };
  }
  const usage = normalized ?? normalizeUsage(values, null);
  const inclusion = usage.inclusion.cache_read;
  return {
    cacheReadTokens: usage.categories.cache_read.count, cacheWriteTokens: usage.categories.cache_write.count,
    cacheWrite5mTokens: usage.categories.cache_write_5m.count, cacheWrite1hTokens: usage.categories.cache_write_1h.count,
    cacheWrite30mTokens: usage.categories.cache_write_30m.count, cacheWrite12hTokens: usage.categories.cache_write_12h.count,
    inputIncludesCache: inclusion === "included" ? true : inclusion === "additional" ? false : null,
  };
}

export type ListPriceEstimate =
  | { readonly kind: "estimated"; readonly totalUsd: number; readonly inputUsd: number; readonly outputUsd: number; readonly cacheUsd: number; readonly cacheTokens: number; readonly inputUsdPerMillion: number; readonly outputUsdPerMillion: number; readonly model: string; readonly family: PriceFamily; readonly revision: FrozenRateRevision }
  | { readonly kind: "unavailable"; readonly reason: "model_unpriced" | "provider_unresolved" | "usage_unavailable" | "cache_usage_ambiguous" | "estimate_failed" };

export function estimateListPriceCost(usage: ListPriceUsage): ListPriceEstimate {
  const match = lookupListPrice(usage.model, { provider: usage.provider, at: usage.at });
  if (!match) return { kind: "unavailable", reason: "model_unpriced" };
  if (!validTokenCount(usage.inputTokens) || !validTokenCount(usage.outputTokens)) return { kind: "unavailable", reason: "usage_unavailable" };
  const cache = { cache_read: usage.cacheReadTokens, cache_write: usage.cacheWriteTokens, cache_write_5m: usage.cacheWrite5mTokens, cache_write_1h: usage.cacheWrite1hTokens,
    cache_write_30m: usage.cacheWrite30mTokens, cache_write_12h: usage.cacheWrite12hTokens };
  const counts = Object.fromEntries(Object.entries(cache).map(([key, value]) => [key, validTokenCount(value) ? value : 0])) as Record<keyof typeof cache, number>;
  if (Object.values(cache).some(value => value !== null && value !== undefined && !validTokenCount(value))) return { kind: "unavailable", reason: "usage_unavailable" };
  const cacheTokens = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (!Number.isSafeInteger(cacheTokens)) return { kind: "unavailable", reason: "usage_unavailable" };
  let included = usage.inputIncludesCache ?? null;
  if (included === null && cacheTokens > 0) {
    if (cacheTokens > usage.inputTokens) included = false;
    else if (match.entry.family !== "anthropic") included = true;
    else return { kind: "unavailable", reason: "cache_usage_ambiguous" };
  }
  const promptTokens = included === false ? usage.inputTokens + cacheTokens : usage.inputTokens;
  if (!Number.isSafeInteger(promptTokens)) return { kind: "unavailable", reason: "usage_unavailable" };
  const normalized = normalizeUsage({
    "gen_ai.response.model": match.revision.model, "runphantom.usage.tier": LIST_PRICE_TIER,
    "gen_ai.usage.input_tokens": usage.inputTokens, "gen_ai.usage.output_tokens": usage.outputTokens,
    "runphantom.usage.context_tokens": promptTokens,
    "runphantom.usage.cache_read_tokens": counts.cache_read, "runphantom.usage.cache_write_tokens": counts.cache_write,
    "runphantom.usage.cache_write_5m_tokens": counts.cache_write_5m, "runphantom.usage.cache_write_1h_tokens": counts.cache_write_1h,
    "runphantom.usage.cache_write_30m_tokens": counts.cache_write_30m, "runphantom.usage.cache_write_12h_tokens": counts.cache_write_12h,
    "runphantom.usage.input_includes_cache": included === true, "runphantom.usage.input_categories_disjoint": true,
  }, LIST_PRICE_PROVIDER);
  const estimate = calculateCost(normalized, match.revision);
  if (estimate.totalUsd === null) return { kind: "unavailable", reason: "estimate_failed" };
  const category = (name: TokenCategory) => estimate.categories.find(item => item.category === name)!;
  const input = category("input"), output = category("output");
  const cacheUsd = (["cache_read", "cache_write", ...TIMED_CACHE_WRITES] as const).reduce((sum, name) => sum + (category(name).costUsd ?? 0), 0);
  return { kind: "estimated", totalUsd: estimate.totalUsd, inputUsd: input.costUsd!, outputUsd: output.costUsd!, cacheUsd, cacheTokens,
    inputUsdPerMillion: input.rateUsdPerMillionTokens!, outputUsdPerMillion: output.rateUsdPerMillionTokens!, model: match.revision.model, family: match.entry.family, revision: match.revision };
}

/**
 * The most a call can cost before its usage is known. OpenAI caches long
 * prompts without being asked, so all of the prompt may be billed as a write;
 * Anthropic caches only what a request marks, and Run Phantom marks nothing.
 */
export function worstCaseListPrice(call: Pick<ListPriceUsage, "model" | "at"> & { provider: string; inputTokens: number; outputTokens: number }): ListPriceEstimate {
  return estimateListPriceCost({ ...call, ...(call.provider === "openai" ? { cacheWriteTokens: call.inputTokens, inputIncludesCache: true } : {}) });
}

export function requestModel(values: Record<string, unknown> | null): string | null {
  const value = values?.["gen_ai.request.model"];
  return typeof value === "string" && value ? value : null;
}

export interface CallListPriceInput {
  /** Parsed span attributes; null when they could not be read. */
  readonly values: Record<string, unknown> | null;
  /** Model ids to price, in order of preference; the first one the table knows is used. */
  readonly models: readonly (string | null | undefined)[];
  /** The stored provider column, before it is reconciled with the captured attributes. */
  readonly provider: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly at: number | null;
  /** normalizeUsage(values, provider) when the caller already has it; must come from the same values and provider. */
  readonly normalized?: NormalizedUsage;
}

/**
 * List-price estimate for one model call, shared by the run header, the run
 * list, the overview and the Cost page. A provider that is invalid or
 * disagrees between the column and the attributes (for example anthropic
 * against aws.bedrock) may be a proxy or cloud vendor with its own prices, so
 * the call stays unpriced.
 */
export function estimateCallListPrice(input: CallListPriceInput): ListPriceEstimate {
  const values = input.values ?? {};
  const identity = input.normalized
    ? { provider: input.normalized.provider, issues: input.normalized.issues.filter(issue => issue.endsWith("provider")) }
    : providerIdentity(values, input.provider);
  if (identity.issues.length) return { kind: "unavailable", reason: "provider_unresolved" };
  const cache = input.values ? spanCacheUsage(values, input.normalized) : {};
  let estimate: ListPriceEstimate = { kind: "unavailable", reason: "model_unpriced" };
  for (const model of new Set(input.models.filter((value): value is string => !!value))) {
    estimate = estimateListPriceCost({ model, provider: identity.provider, inputTokens: input.inputTokens, outputTokens: input.outputTokens, ...cache, at: input.at });
    if (estimate.kind === "estimated" || estimate.reason !== "model_unpriced") break;
  }
  return estimate;
}
