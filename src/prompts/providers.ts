import { strictEvidenceJson } from "../evaluations/evidence-reader/json";
import { readerLimits } from "../evaluations/evidence-reader/limits";
import { COMPARISON_LIMITS, comparisonJson, comparisonTarget, comparisonFamily, type ComparisonOptions, type ComparisonProvider, type ComparisonTarget } from "./comparison-protocol";
import { ADAPTIVE_THINKING, isThinkingBlock } from "./comparison-types";
import { promptInteger, promptText } from "./protocol";
import type { ComparisonUsage } from "./spend-ledger";

export type ComparisonProvenance = "official-provider" | "controlled-http-fixture";
export type ProviderFailure = "unavailable" | "cancelled" | "timeout" | "provider_error" | "invalid_response" | "response_limit" | "protected_content";
const messages: Record<ProviderFailure, string> = { unavailable: "Provider credentials are unavailable.", cancelled: "Provider request was cancelled.", timeout: "Provider request timed out.", provider_error: "Provider request failed.", invalid_response: "Provider response was invalid.", response_limit: "Provider response exceeded its limit.", protected_content: "Provider response contains protected credentials." };
export class ComparisonProviderError extends Error {
  /** billable=false only when the provider cannot have metered the request: it was never sent, or it was refused before generation. */
  /** httpStatus is set only when the provider answered with a non-2xx status. */
  constructor(readonly code: ProviderFailure, readonly requestMayHaveBeenSent: boolean, readonly billable: boolean = requestMayHaveBeenSent, readonly httpStatus: number | null = null) { super(messages[code]); this.name = "ComparisonProviderError"; }
}
export interface ComparisonProviderResult { output: string; usage: ComparisonUsage; finishReason: string; provenance: ComparisonProvenance }
type Transport = (url: string | URL, init: RequestInit) => Promise<Response>;
/** resolveCredential lets the local daemon add its Settings store; Team runtimes must not import local machine secrets. */
interface ClientOptions { credentials?: Partial<Record<ComparisonProvider, string>>; resolveCredential?: (provider: ComparisonProvider) => string | null | undefined; transport?: Transport; provenance?: ComparisonProvenance }
// Validation, auth, unknown-model, credit-balance and rate-limit refusals are answered before any tokens are
// generated, so neither provider meters them; 408/5xx stay conservative because generation may have run.
const refusedBeforeGeneration: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 422, 429]);
const endpoints = Object.freeze({ openai: "https://api.openai.com/v1/chat/completions", anthropic: "https://api.anthropic.com/v1/messages" });
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ComparisonProviderError("invalid_response", true);
  return value as Record<string, unknown>;
};
/** Claude reports what it read from and wrote to the cache beside the input. The length of the prompt, which can decide the price, is all three. */
function claudePromptTokens(usage: Record<string, unknown>): number | undefined {
  const parts = [usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0];
  return parts.every((part): part is number => typeof part === "number" && Number.isSafeInteger(part) && part >= 0) ? parts.reduce((sum, part) => sum + part, 0) : undefined;
}
/** Maps an official Chat Completions or Messages envelope's usage block to comparison usage; absent fields stay undefined. */
export function providerResponseUsage(provider: ComparisonProvider, raw: Record<string, unknown>): ComparisonUsage {
  const usage = raw.usage === undefined ? {} : object(raw.usage);
  const promptDetails = provider === "openai" && usage.prompt_tokens_details !== undefined ? object(usage.prompt_tokens_details) : undefined;
  const cached = promptDetails ? promptDetails.cached_tokens : usage.cache_read_input_tokens;
  const outputDetails = provider === "openai" ? usage.completion_tokens_details : usage.output_tokens_details;
  const reasoning = outputDetails == null ? undefined : object(outputDetails)[provider === "openai" ? "reasoning_tokens" : "thinking_tokens"];
  const observedTier = usage.service_tier ?? raw.service_tier;
  const tier = provider === "openai" ? observedTier === "default" ? "standard" : observedTier ?? "unknown"
    : observedTier === "standard" && usage.inference_geo === "global" ? "standard" : "unknown";
  const contextTokens = provider === "anthropic" ? claudePromptTokens(usage) : provider === "openai" && typeof usage.prompt_tokens === "number" && Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens >= 0 && typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0 && cached <= usage.prompt_tokens ? usage.prompt_tokens : undefined;
  return { model: raw.model,
    inputTokens: provider === "openai" ? usage.prompt_tokens : usage.input_tokens, outputTokens: provider === "openai" ? usage.completion_tokens : usage.output_tokens,
    cacheReadTokens: cached, cacheWriteTokens: provider === "openai" ? promptDetails?.cache_write_tokens : usage.cache_creation_input_tokens, reasoningTokens: reasoning, tier, contextTokens };
}
async function responseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new ComparisonProviderError("invalid_response", true);
  const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0;
  let rejectAbort: (error: Error) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abort = () => rejectAbort(new ComparisonProviderError("cancelled", true));
  signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), aborted]);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > COMPARISON_LIMITS.providerResponseBytes) throw new ComparisonProviderError("response_limit", true);
      parts.push(chunk.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    try { return strictEvidenceJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), readerLimits({ maxDepth: 12 })); }
    catch { throw new ComparisonProviderError("invalid_response", true); }
  } finally { signal.removeEventListener("abort", abort); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}
/** Constructor injection is private qualification plumbing; no request or runtime environment can select a URL. */
export function createComparisonProviderClient(client: ClientOptions = {}) {
  const transport = client.transport ?? ((url, init) => fetch(url, init)), provenance = client.provenance ?? "official-provider";
  const credential = (provider: ComparisonProvider): string | null => {
    let token: string | null | undefined;
    if (client.credentials) token = client.credentials[provider];
    else if (client.resolveCredential) { try { token = client.resolveCredential(provider); } catch { token = null; } }
    else token = process.env[provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"];
    return typeof token === "string" && token.length > 0 && token.length <= 4096 && !/[\r\n\0]/.test(token) ? token : null;
  };
  return {
    available(provider: ComparisonProvider): boolean { return credential(provider) !== null; },
    async execute(input: { target: ComparisonTarget; compiled: string; options: ComparisonOptions; signal: AbortSignal; remainingMs?: number }): Promise<ComparisonProviderResult> {
      const target = comparisonTarget(input.target), compiled = promptText(input.compiled, COMPARISON_LIMITS.inputBytes), outputTokens = promptInteger(input.options.maxOutputTokens, COMPARISON_LIMITS.outputTokens);
      if (!Number.isFinite(input.options.temperature) || input.options.temperature < 0 || input.options.temperature > 1) throw new ComparisonProviderError("provider_error", false);
      const token = credential(target.provider);
      if (token === null) throw new ComparisonProviderError("unavailable", false);
      if (input.signal.aborted) throw new ComparisonProviderError("cancelled", false);
      const timeout = new AbortController(), remaining = input.remainingMs ?? COMPARISON_LIMITS.attemptMs;
      if (!Number.isFinite(remaining) || remaining <= 0 || remaining > COMPARISON_LIMITS.attemptMs) throw new ComparisonProviderError("timeout", false);
      const timer = setTimeout(() => timeout.abort(), remaining), signal = AbortSignal.any([input.signal, timeout.signal]);
      const family = comparisonFamily(target);
      const temperature = family.temperature === "requested" ? { temperature: input.options.temperature } : {};
      const body = target.provider === "openai" ? { model: target.model, messages: [{ role: "user", content: compiled }], max_completion_tokens: outputTokens, ...temperature, stream: false, store: false, service_tier: "default", ...(family.reasoningEffort ? { reasoning_effort: family.reasoningEffort } : {}) }
        : { model: target.model, messages: [{ role: "user", content: compiled }], max_tokens: outputTokens, ...temperature, stream: false, ...(family.thinking === "adaptive" ? { thinking: ADAPTIVE_THINKING.thinking, output_config: { effort: ADAPTIVE_THINKING.effort } } : { thinking: { type: family.thinking } }), service_tier: "standard_only", inference_geo: "global" };
      const headers: Record<string, string> = target.provider === "openai" ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
        : { "Content-Type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" };
      let sent = false;
      try {
        sent = true;
        const response = await transport(endpoints[target.provider], { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
        if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new ComparisonProviderError("provider_error", true, !refusedBeforeGeneration.has(response.status), response.status); }
        const raw = object(await responseJson(response, signal));
        let output: string, finishReason: string;
        if (target.provider === "openai") {
          if (!Array.isArray(raw.choices) || raw.choices.length !== 1) throw new ComparisonProviderError("invalid_response", true);
          const choice = object(raw.choices[0]), message = object(choice.message);
          if (typeof message.content !== "string" || !["stop", "length"].includes(String(choice.finish_reason)) || message.tool_calls !== undefined) throw new ComparisonProviderError("invalid_response", true);
          output = message.content; finishReason = String(choice.finish_reason);
        } else {
          if (!Array.isArray(raw.content) || raw.content.length > 16 || !["end_turn", "max_tokens", "stop_sequence"].includes(String(raw.stop_reason))) throw new ComparisonProviderError("invalid_response", true);
          output = raw.content.filter(value => !isThinkingBlock(value)).map(value => { const content = object(value); if (content.type !== "text" || typeof content.text !== "string") throw new ComparisonProviderError("invalid_response", true); return content.text; }).join(""); finishReason = String(raw.stop_reason);
        }
        // The store retains a shortened prefix when an answer outgrows one attempt payload; the response bound applies here.
        try { output = promptText(output, COMPARISON_LIMITS.providerResponseBytes); }
        catch (error) { throw new ComparisonProviderError(error instanceof Error && "code" in error && error.code === "credentials" ? "protected_content" : "response_limit", true); }
        const result: ComparisonProviderResult = { output, finishReason, provenance, usage: providerResponseUsage(target.provider, raw) };
        try { comparisonJson(result, COMPARISON_LIMITS.providerResponseBytes); } catch { throw new ComparisonProviderError("response_limit", true); }
        // Pattern redaction misses keys without a vendor prefix (gateways, proxies), so never retain an echo of the configured one.
        if (JSON.stringify(result).includes(JSON.stringify(token).slice(1, -1))) throw new ComparisonProviderError("protected_content", true);
        return result;
      } catch (error) {
        if (timeout.signal.aborted) throw new ComparisonProviderError("timeout", sent);
        if (input.signal.aborted) throw new ComparisonProviderError("cancelled", sent);
        if (error instanceof ComparisonProviderError) throw error;
        throw new ComparisonProviderError("provider_error", sent);
      } finally { clearTimeout(timer); }
    },
  };
}
