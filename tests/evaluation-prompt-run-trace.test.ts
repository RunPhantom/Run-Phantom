import { expect, test } from "bun:test";
import { promptRunTrace } from "../src/evaluations/prompt-run-trace";
import { spanCost } from "../src/pricing/span-cost";
import { providerResponseUsage, type ComparisonProviderResult } from "../src/prompts/providers";
import { estimateComparisonUsage } from "../src/prompts/spend-ledger";

type OtlpValue = { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean };
const plain = ({ stringValue, intValue, doubleValue, boolValue }: OtlpValue) => stringValue ?? (intValue === undefined ? doubleValue ?? boolValue : Number(intValue));

const chat = (details: Record<string, number>) => ({ service_tier: "default", usage: { prompt_tokens: 4418, completion_tokens: 100, prompt_tokens_details: details, completion_tokens_details: { reasoning_tokens: 0 } } });

test.each([
  ["openai", "gpt-6.1-terra", chat({ cached_tokens: 0, cache_write_tokens: 4000 })],
  ["openai", "gpt-5.4", chat({ cached_tokens: 4000 })],
  ["anthropic", "claude-sonnet-5-5", { usage: { input_tokens: 418, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, service_tier: "standard", inference_geo: "global" } }],
] as const)("the trace of a prompt run costs what the run was charged: %s %s", (provider, model, reply) => {
  const target = { provider, model }, usage = providerResponseUsage(provider, { ...reply, model });
  const { body } = promptRunTrace({ promptRunId: "run", promptId: "prompt", promptName: "Refund", revision: 1, caseInput: "Hello", prompt: "Hello", target,
    options: { maxOutputTokens: 100, temperature: 0 }, result: { output: "Hi", usage, finishReason: "stop" } as ComparisonProviderResult, startedAt: Date.parse("2026-12-30T10:00:00Z"), endedAt: Date.parse("2026-12-30T10:00:01Z") });
  const [, call] = (body as { resourceSpans: [{ scopeSpans: [{ spans: Array<{ attributes: Array<{ key: string; value: OtlpValue }> }> }] }] }).resourceSpans[0].scopeSpans[0].spans;
  const attributes = Object.fromEntries(call.attributes.map(({ key, value }) => [key, plain(value)]));
  const cost = spanCost({ model, provider, start_time_ms: Date.parse("2026-12-30T10:00:00Z"), input_tokens: usage.inputTokens as number, output_tokens: usage.outputTokens as number, attributes: JSON.stringify(attributes) });
  const charged = estimateComparisonUsage(target, usage).estimate.totalUsd;
  expect(charged).toBeGreaterThan(0);
  expect(cost.source).toBe("list-price");
  expect("usd" in cost && cost.usd).toBeCloseTo(charged!, 9);
});
