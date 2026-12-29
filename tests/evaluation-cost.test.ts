import { expect, test } from "bun:test";
import type { Rule, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import { estimateListPriceCost } from "../src/pricing/list-prices";

const call = (id: string, model: string, attributes: Record<string, unknown> = {}): SnapshotSpan => ({ id, run_id: "run", parent_span_id: "root", name: "chat", span_type: "LLM_GENERATION", status: "OK",
  input_payload: "Hello", output_payload: "Hi", start_time_ms: 10, end_time_ms: 20, model, provider: "openai", input_tokens: 931, output_tokens: 76,
  attributes: JSON.stringify({ "gen_ai.request.model": model, "gen_ai.provider.name": "openai", "gen_ai.usage.input_tokens": 931, "gen_ai.usage.output_tokens": 76, ...attributes }) });
const metrics = (...calls: SnapshotSpan[]) => capture(calls).metrics;
const capture = (calls: SnapshotSpan[]) => snapshotRun({ id: "run", name: "Agent", finished: 1 } as never, [{ id: "root", run_id: "run", parent_span_id: null, name: "agent", span_type: "AGENT_ROOT", status: "OK",
  input_payload: "Hello", output_payload: "Hi", start_time_ms: 0, end_time_ms: 30, attributes: "{}" }, ...calls]);
const listPrice = (model: string) => { const price = estimateListPriceCost({ model, provider: "openai", inputTokens: 931, outputTokens: 76 }); return price.kind === "estimated" ? price.totalUsd : NaN; };
const limit = (max: number): Rule => ({ kind: "budget", metric: "costUsd", max });

test("a call that reports no cost counts with its list price, and the result says so", () => {
  const usd = listPrice("gpt-5.4-nano"), snapshot = capture([call("a", "gpt-5.4-nano")]);
  expect(usd).toBeCloseTo(0.0002812, 9);
  expect(snapshot.metrics).toMatchObject({ costUsd: 0.0002812, costEstimated: true });
  expect(evaluateRule(limit(0.001), snapshot)).toMatchObject({ status: "pass", reason: "The run cost about 0.0002812 USD at list prices. The limit is 0.001." });
  expect(evaluateRule(limit(0.0001), snapshot)).toMatchObject({ status: "fail" });
});

test("a reported cost is used exactly as it is", () => {
  const reported = metrics(call("a", "gpt-5.4-nano", { "gen_ai.usage.cost_usd": 0.017000000000000005 }));
  expect(reported.costUsd).toBe(0.017000000000000005);
  expect(reported).not.toHaveProperty("costEstimated");
  expect(metrics(call("a", "gpt-5.4-nano", { "gen_ai.usage.cost_usd": 0.5 }), call("b", "gpt-5.4-nano"))).toMatchObject({ costUsd: 0.5002812, costEstimated: true });
});

test("one call without a price, or with a cost that is no amount, leaves the cost unknown", () => {
  for (const calls of [[call("a", "my-own-model")], [call("a", "gpt-5.4-nano"), call("b", "my-own-model")], [call("a", "gpt-5.4-nano", { "gen_ai.usage.cost_usd": -1 })]]) {
    const snapshot = capture(calls);
    expect(snapshot.metrics.costUsd).toBeNull();
    expect(snapshot.metrics).not.toHaveProperty("costEstimated");
    expect(evaluateRule(limit(1), snapshot)).toMatchObject({ status: "inconclusive", reason: "The cost of this run is not known. Each model call needs one clear cost in USD or a list price for its model, and no step around it may be missing." });
  }
});
