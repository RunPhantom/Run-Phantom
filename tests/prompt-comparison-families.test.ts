import { expect, test } from "bun:test";
import { randomUUID, createHash } from "node:crypto";
import { COMPARISON_MODELS, freezeComparisonRequest, parseComparisonRequest } from "../src/prompts/comparison-protocol";
import { newestFirst } from "../src/prompts/comparison-types";
import { createComparisonProviderClient } from "../src/prompts/providers";
import { comparisonRate, estimateComparisonUsage, reserveComparisonAttempt } from "../src/prompts/spend-ledger";

const options = { maxOutputTokens: 128, temperature: 0.2 };
test("lists show the newest models of each provider first", () => {
  expect(newestFirst(COMPARISON_MODELS).map(value => value.model)).toEqual(["gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.4", "gpt-5.4-nano", "gpt-4.1",
    "claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-6", "claude-sonnet-4-6"]);
  expect(newestFirst([{ provider: "anthropic", model: "claude-opus-4-20250514" }, { provider: "anthropic", model: "claude-opus-4-6" }])[0].model).toBe("claude-opus-4-6");
});
test("full-model roster freezes explicit compatible request families and refuses budget-model substitution", () => {
  expect(COMPARISON_MODELS.map(value => value.model)).toEqual(["gpt-5.4", "gpt-4.1", "claude-opus-4-6", "claude-sonnet-4-6", "gpt-6.1-terra", "claude-sonnet-5-5",
    "gpt-6.3-astra", "gpt-6-luna", "gpt-5.4-nano", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
  const template = "Literal {{topic}}", promptId = randomUUID(), families = [];
  for (const targets of [COMPARISON_MODELS.slice(0, 4), COMPARISON_MODELS.slice(4, 8), COMPARISON_MODELS.slice(8)]) {
    const input = parseComparisonRequest({ operationKey: randomUUID(), promptId, revision: 1, variables: { topic: "$& {{literal}}" }, targets, options, operationBudgetMicrousd: 1000000, expectedGeneration: 1 });
    const frozen = freezeComparisonRequest(input, { id: promptId, revision: 1, name: "Family", template, templateSha256: createHash("sha256").update(template).digest("hex"), variableNames: ["topic"], policy: "literal-v1", createdAt: 1 });
    expect(Object.isFrozen(frozen.families)).toBe(true); families.push(...frozen.families);
  }
  expect(families).toMatchObject([
    { provider: "openai", model: "gpt-5.4", reasoningEffort: "none", temperature: "requested", tier: "default" }, { provider: "openai", model: "gpt-4.1", reasoningEffort: null, temperature: "requested" },
    { provider: "anthropic", model: "claude-opus-4-6", thinking: "disabled", temperature: "requested", tier: "standard_only", inferenceGeo: "global" }, { provider: "anthropic", model: "claude-sonnet-4-6", thinking: "disabled", temperature: "requested", tier: "standard_only", inferenceGeo: "global" },
    { provider: "openai", model: "gpt-6.1-terra", reasoningEffort: "medium", thinking: null, temperature: "provider_default", tier: "default" },
    { provider: "anthropic", model: "claude-sonnet-5-5", reasoningEffort: null, thinking: "between_tools", temperature: "provider_default", tier: "standard_only", inferenceGeo: "global" },
    { model: "gpt-6.3-astra", reasoningEffort: "medium", temperature: "provider_default" }, { model: "gpt-6-luna", reasoningEffort: "none", temperature: "requested" }, { model: "gpt-5.4-nano", reasoningEffort: "none", temperature: "requested" },
    ...["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"].map(model => ({ model, thinking: "adaptive", temperature: "provider_default" }))]);
  expect(() => parseComparisonRequest({ operationKey: randomUUID(), promptId, revision: 1, variables: {}, targets: COMPARISON_MODELS.slice(0, 5), options, operationBudgetMicrousd: 1000000, expectedGeneration: 1 })).toThrow();
  for (const model of ["gpt-4.1-mini", "claude-haiku-4-5-20251001", "unknown-model", "gpt-6.1", "gpt-6.1-terra-2026-11-01", "claude-sonnet-5"]) expect(() => comparisonRate({ provider: model.startsWith("claude") ? "anthropic" : "openai", model })).toThrow();
  expect(() => comparisonRate({ provider: "anthropic", model: "gpt-6.1-terra" })).toThrow();
});
test("full-model frozen quotes use actual F14 categories and never turn unsupported identity into zero", () => {
  for (const [model, provider, input, output, cached] of [["gpt-6.1-terra", "openai", 1, 5, 0.05], ["gpt-5.4", "openai", 2.5, 15, 0.25], ["gpt-4.1", "openai", 2, 8, 0.5], ["claude-sonnet-5-5", "anthropic", 2, 10, 0.1], ["claude-opus-4-6", "anthropic", 5, 25, 0.5], ["claude-sonnet-4-6", "anthropic", 3, 15, 0.3]] as const) {
    const target = { model, provider }, rate = comparisonRate(target);
    expect(rate.bands[0].categories).toMatchObject({ input: { kind: "priced", usdPerMillionTokens: input }, output: { kind: "priced", usdPerMillionTokens: output }, cache_read: { kind: "priced", usdPerMillionTokens: cached }, reasoning: { kind: "included" } });
    expect(estimateComparisonUsage(target, { model: "foreign", inputTokens: 0, outputTokens: 0 }).estimate.totalUsd).toBeNull();
  }
  expect(comparisonRate({ provider: "openai", model: "gpt-6.1-terra" })).toMatchObject({ revision: "comparison-standard-text-2026-12-30:gpt-6.1-terra", aliases: [], bands: [{ maxContextTokens: 272000 }, { maxContextTokens: null, categories: { input: { kind: "unavailable" } } }],
    source: { kind: "manual", reference: "https://developers.openai.com/api/docs/pricing", observedAt: "2026-12-30T00:00:00.000Z" } });
  expect(comparisonRate({ provider: "anthropic", model: "claude-sonnet-5-5" })).toMatchObject({ revision: "comparison-standard-text-2026-11-08:claude-sonnet-5-5", aliases: [], bands: [{ maxContextTokens: null }],
    source: { kind: "manual", reference: "https://platform.claude.com/docs/en/about-claude/pricing", observedAt: "2026-11-08T00:00:00.000Z" } });
  expect(comparisonRate({ provider: "openai", model: "gpt-5.4" }).revision).toBe("comparison-standard-text-2026-12-30:gpt-5.4");
  expect(reserveComparisonAttempt("x".repeat(16384), { provider: "openai", model: "gpt-6.1-terra" }, 1024).microusd).toBe(Math.ceil((16384 + 1024) * 1.25 + 1024 * 5));
  expect(reserveComparisonAttempt("x".repeat(16384), { provider: "anthropic", model: "claude-sonnet-5-5" }, 1024).microusd).toBe(Math.ceil((16384 + 1024) * 2 + 1024 * 10));
});
test("OpenAI cache writes cost 1.25x input on gpt-6.1-terra and nothing extra on older models", () => {
  const usage = { inputTokens: 4418, outputTokens: 24, cacheReadTokens: 0, cacheWriteTokens: 4415, reasoningTokens: 0, contextTokens: 4418 };
  for (const [model, expected] of [["gpt-6.1-terra", 3 * 1 + 4415 * 1.25 + 24 * 5], ["gpt-5.4", 4418 * 2.5 + 24 * 15], ["gpt-4.1", 4418 * 2 + 24 * 8]] as const) {
    expect(estimateComparisonUsage({ provider: "openai", model }, { ...usage, model }).estimate.totalUsd).toBeCloseTo(expected / 1e6, 12);
  }
});
test("native OpenAI full-family requests pin tier/storage and apply reasoning only to the compatible model", async () => {
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) { const body = await request.json() as Record<string, unknown>; bodies.push(body); return Response.json({ model: body.model, choices: [{ message: { content: "Output" }, finish_reason: "stop" }], service_tier: "default", usage: { prompt_tokens: 2, completion_tokens: 1 } }); } });
  try {
    const client = createComparisonProviderClient({ credentials: { openai: "fixture-token" }, transport: (_url, init) => fetch(server.url, init), provenance: "controlled-http-fixture" });
    for (const model of ["gpt-5.4", "gpt-4.1", "gpt-6.1-terra"]) { const result = await client.execute({ target: { provider: "openai", model }, compiled: "$& {{literal}}", options, signal: new AbortController().signal }); expect(result.usage.tier).toBe("standard"); }
    expect(bodies[0]).toMatchObject({ model: "gpt-5.4", reasoning_effort: "none", temperature: 0.2, max_completion_tokens: 128, store: false, service_tier: "default", stream: false });
    expect(bodies[1]).toMatchObject({ model: "gpt-4.1", temperature: 0.2, service_tier: "default", store: false }); expect(bodies[1]).not.toHaveProperty("reasoning_effort");
    // gpt-6.1-terra returns HTTP 400 unsupported_value for any temperature other than 1 once reasoning is on (observed 2026-11-08).
    expect(bodies[2]).toEqual({ model: "gpt-6.1-terra", messages: [{ role: "user", content: "$& {{literal}}" }], max_completion_tokens: 128, stream: false, store: false, service_tier: "default", reasoning_effort: "medium" });
  } finally { await server.stop(true); }
});
test("native Claude full-family requests disable thinking and pin global standard inference", async () => {
  let body: unknown;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) { body = await request.json(); return Response.json({ model: "claude-opus-4-6", content: [{ type: "text", text: "Output" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1, inference_geo: "global", service_tier: "standard" } }); } });
  try {
    const client = createComparisonProviderClient({ credentials: { anthropic: "fixture-token" }, transport: (_url, init) => fetch(server.url, init), provenance: "controlled-http-fixture" });
    await client.execute({ target: { provider: "anthropic", model: "claude-opus-4-6" }, compiled: "Frozen", options, signal: new AbortController().signal });
    expect(body).toMatchObject({ thinking: { type: "disabled" }, inference_geo: "global", service_tier: "standard_only", temperature: 0.2, max_tokens: 128 });
    await client.execute({ target: { provider: "anthropic", model: "claude-sonnet-5-5" }, compiled: "Frozen", options, signal: new AbortController().signal });
    expect(body).toEqual({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "Frozen" }], max_tokens: 128, stream: false, thinking: { type: "between_tools" }, service_tier: "standard_only", inference_geo: "global" });
  } finally { await server.stop(true); }
});
test("gpt-6.1-terra reasoning tokens are charged once inside output and an exhausted budget keeps an empty completed output", async () => {
  // Usage shapes recorded from live gpt-6.1-terra calls at reasoning effort medium on 2026-11-08.
  const replies = [{ content: "{\"score\":0,\"reason\":\"The correct sum is 42, not 43.\"}", finish: "stop", usage: { prompt_tokens: 86, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0, audio_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 9, audio_tokens: 0 } } },
    { content: "", finish: "length", usage: { prompt_tokens: 29, completion_tokens: 16, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 16 } } }];
  let index = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { const reply = replies[index++]; return Response.json({ model: "gpt-6.1-terra", choices: [{ index: 0, message: { role: "assistant", content: reply.content, refusal: null, annotations: [] }, finish_reason: reply.finish }], service_tier: "default", usage: reply.usage }); } });
  try {
    const target = { provider: "openai", model: "gpt-6.1-terra" } as const;
    const client = createComparisonProviderClient({ credentials: { openai: "fixture-token" }, transport: (_url, init) => fetch(server.url, init), provenance: "controlled-http-fixture" });
    const first = await client.execute({ target, compiled: "Frozen", options, signal: new AbortController().signal });
    expect(first.usage).toMatchObject({ inputTokens: 86, outputTokens: 40, reasoningTokens: 9, cacheReadTokens: 0, tier: "standard" });
    const cost = estimateComparisonUsage(target, first.usage);
    expect(cost.estimate.coverage).toBe("complete"); expect(cost.estimate.totalUsd).toBeCloseTo(86 * 1e-6 + 40 * 5e-6, 12);
    const exhausted = await client.execute({ target, compiled: "Frozen", options: { maxOutputTokens: 16, temperature: 0 }, signal: new AbortController().signal });
    expect(exhausted).toMatchObject({ output: "", finishReason: "length", usage: { outputTokens: 16, reasoningTokens: 16 } });
    expect(estimateComparisonUsage(target, exhausted.usage).estimate.totalUsd).toBeCloseTo(29 * 1e-6 + 16 * 5e-6, 12);
  } finally { await server.stop(true); }
});

test("unverified provider tier or inference geography preserves unknown pricing rather than claiming standard zero", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { model: string };
    return body.model.startsWith("gpt") ? Response.json({ model: body.model, choices: [{ message: { content: "Output" }, finish_reason: "stop" }], service_tier: "priority", usage: { prompt_tokens: 0, completion_tokens: 0 } })
      : Response.json({ model: body.model, content: [{ type: "text", text: "Output" }], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0, service_tier: "standard", inference_geo: "us" } });
  } });
  try {
    const client = createComparisonProviderClient({ credentials: { openai: "fixture-token", anthropic: "fixture-token" }, transport: (_url, init) => fetch(server.url, init), provenance: "controlled-http-fixture" });
    for (const target of [{ provider: "openai", model: "gpt-5.4" }, { provider: "anthropic", model: "claude-opus-4-6" }] as const) {
      const result = await client.execute({ target, compiled: "Frozen", options, signal: new AbortController().signal });
      expect(estimateComparisonUsage(target, result.usage).estimate.totalUsd).toBeNull();
    }
  } finally { await server.stop(true); }
});

test("native GPT5.4 context threshold and missing/conflicting cache observations never use guessed standard rates", async () => {
  for (const [inputTokens, cacheTokens, expected] of [[272000, 0, "complete"], [272001, 0, "unavailable"], [2, undefined, "unavailable"], [2, 3, "unavailable"], [0, 0, "complete"]] as const) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return Response.json({ model: "gpt-5.4", choices: [{ message: { content: "Output" }, finish_reason: "stop" }], service_tier: "default", usage: { prompt_tokens: inputTokens, completion_tokens: 0, ...(cacheTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: cacheTokens } }) } }); } });
    try {
      const client = createComparisonProviderClient({ credentials: { openai: "fixture-token" }, transport: (_url, init) => fetch(server.url, init), provenance: "controlled-http-fixture" });
      const result = await client.execute({ target: { provider: "openai", model: "gpt-5.4" }, compiled: "Frozen", options, signal: new AbortController().signal });
      const cost = estimateComparisonUsage({ provider: "openai", model: "gpt-5.4" }, result.usage); expect(cost.estimate.coverage).toBe(expected); expect(cost.invoiceUsd).toBeNull();
      if (inputTokens === 272000) expect(cost.estimate.totalUsd).toBe(0.68); if (inputTokens === 0) expect(cost.estimate.totalUsd).toBe(0);
      if (expected === "unavailable") expect(cost.estimate.totalUsd).toBeNull();
    } finally { await server.stop(true); }
  }
});

test("a newer Claude model is asked without a temperature, its thinking is left out and its whole prompt decides the price", async () => {
  let body: Record<string, unknown> = {};
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    body = await request.json() as Record<string, unknown>;
    return Response.json({ model: body.model, content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text: "Output" }], stop_reason: "end_turn",
      usage: { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens_details: { thinking_tokens: 12 }, service_tier: "standard", inference_geo: "global" } });
  } });
  try {
    const client = createComparisonProviderClient({ credentials: { anthropic: "fixture-token" }, transport: (_url, init) => fetch(server.url, init), provenance: "controlled-http-fixture" });
    for (const [model, usd] of [["claude-haiku-5-5", (30 * 0.1 + 20 * 0.5) / 1e6], ["claude-opus-5-6", (30 * 4 + 20 * 20) / 1e6]] as const) {
      const target = { provider: "anthropic", model } as const, result = await client.execute({ target, compiled: "Frozen", options, signal: new AbortController().signal });
      expect(body).toEqual({ model, messages: [{ role: "user", content: "Frozen" }], max_tokens: 128, stream: false, thinking: { type: "adaptive" }, output_config: { effort: "low" }, service_tier: "standard_only", inference_geo: "global" });
      expect(result.output).toBe("Output");
      expect(result.usage.reasoningTokens).toBe(12);
      expect(estimateComparisonUsage(target, result.usage).estimate.totalUsd).toBeCloseTo(usd, 12);
    }
  } finally { await server.stop(true); }
});
