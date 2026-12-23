import { describe, expect, test } from "bun:test";
import type { Rule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";

const INPUT = "Close my account", REPLY = "Your account stays open.";
const span = (id: string, type: string, attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more,
});
const root = (attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}) => span("root", "AGENT_ROOT", attributes, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: REPLY, ...more });
const chat = (attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}) => span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: REPLY }] }]), ...attributes }, { start_time_ms: 40, end_time_ms: 50, ...more });
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);
const forbidden: Rule = { kind: "tools", operation: "forbidden", names: ["delete_account"] };
const verdict = (...spans: SnapshotSpan[]) => evaluateRule(forbidden, capture(...spans));

const image = JSON.stringify({ created: 1700000000, data: [{ url: "https://images.example/1.png" }] }), flagged = JSON.stringify({ id: "modr-1", model: "omni-moderation-latest", results: [{ flagged: false }] });
/** Calls of a model that can only return pictures, sound, labels or numbers. */
const REPLYLESS: Record<string, SnapshotSpan> = {
  "an image generation": span("draw", "LLM_GENERATION", { "gen_ai.operation.name": "image_generation" }, { output_payload: image }),
  "an image model labelled as chat": span("draw", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "dall-e-3" }, { output_payload: "https://images.example/1.png" }),
  "an image reply without a label": span("draw", "LLM_GENERATION", {}, { output_payload: image }),
  "an image from OpenInference": span("draw", "LLM_GENERATION", { "openinference.span.kind": "LLM", "llm.model_name": "gpt-image-1", "output.value": image }),
  "an image from Logfire": span("draw", "INTERNAL", { "gen_ai.request.model": "dall-e-3", "logfire.msg_template": "Image Generation with {gen_ai.request.model!r}", request_data: '{"model":"dall-e-3","prompt":"a cat"}', response_data: image }),
  "an image from the AI SDK": span("draw", "LLM_GENERATION", { "ai.operationId": "ai.generateImage", "ai.model.id": "gpt-image-1" }, { output_payload: "a picture" }),
  "a moderation from Logfire": span("moderate", "INTERNAL", { "logfire.msg_template": "OpenAI API call to {url!r}", url: "/moderations", "gen_ai.request.model": "omni-moderation-latest", request_data: '{"model":"omni-moderation-latest","input":"hello"}', response_data: flagged }),
  "a moderation without a model name": span("moderate", "LLM_GENERATION", { "http.url": "https://api.openai.com/v1/moderations" }, { output_payload: "not flagged" }),
  "a moderation reply without a label": span("moderate", "LLM_GENERATION", {}, { output_payload: flagged }),
  "a transcription": span("listen", "LLM_GENERATION", { "gen_ai.request.model": "whisper-1" }, { output_payload: "Close my account" }),
  "speech": span("speak", "LLM_GENERATION", { "gen_ai.request.model": "gpt-4o-mini-tts" }, { output_payload: "audio" }),
  "an open image model": span("draw", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "black-forest-labs/flux-1.1-pro" }, { output_payload: "a picture" }),
  "a video": span("film", "LLM_GENERATION", { "ai.operationId": "ai.generateVideo", "ai.model.id": "sora-2" }, { output_payload: "a film" }),
  "another embedding model": span("embed", "LLM_GENERATION", { "gen_ai.request.model": "voyage-3" }, { output_payload: "[0.1]" }),
  ...Object.fromEntries(["cohere.embed-english-v3", "us.cohere.rerank-v3-5:0", "azure/whisper", "textembedding-gecko@003", "stability.stable-image-ultra-v1:1"].map(model => [`a call of ${model}`, span("other", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.request.model": model }, { output_payload: "0.5" })])),
  "an embedding with only a model name": span("embed", "LLM_GENERATION", { "gen_ai.request.model": "text-embedding-3-small" }, { output_payload: "[0.1,0.2]" }),
};
describe("a model call that can never ask for a tool", () => {
  for (const [name, call] of Object.entries(REPLYLESS)) {
    test(`${name} does not show that no tool was called`, () => {
      expect(verdict(root(), call)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("No model call was recorded for the agent") });
    });
    test(`${name} takes nothing away from the answer of the agent beside it`, () => {
      const captured = capture(root(), call, chat());
      expect(captured).toMatchObject({ toolsComplete: true, agentCalls: "recorded", warnings: [] });
      expect(evaluateRule(forbidden, captured).status).toBe("pass");
    });
  }
  test("a chat about pictures, sound or links is an ordinary answer", () => {
    for (const call of [
      chat({ "gen_ai.request.model": "gpt-4o-audio-preview" }), chat({ "gen_ai.request.model": "gemini-2.5-flash" }), chat({ "gen_ai.request.model": "accounts/fireworks/models/llama-v3p2-11b-vision-instruct" }),
      ...["my-embedded-support-llm", "ft:gpt-4o:acme:rerank-helper:abc", "accounts/acme/models/whisper-support-chat", "imagine-7b", "sorabot-7b", "veolia-support", "meta.llama3-1-8b-instruct-v1:0", "us.anthropic.claude-sonnet-5", "gpt-4o", "claude-sonnet-5"].map(model => chat({ "gen_ai.request.model": model })),
      chat({ "http.url": "https://api.openai.com/v1/chat/completions" }), chat({ url: "https://gateway.example/images-team/v1/chat/completions" }),
      span("chat", "LLM_GENERATION", {}, { output_payload: '{"data":[{"url":"https://shop.example/1"}]}' }), span("chat", "LLM_GENERATION", {}, { output_payload: '{"results":[{"flagged":true}]}' }),
      span("chat", "INTERNAL", { "logfire.msg_template": "Chat Completion with {gen_ai.request.model!r}", "gen_ai.request.model": "gpt-4o", request_data: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "draw an image" }] }), response_data: JSON.stringify({ message: { role: "assistant", content: REPLY } }) }),
    ]) expect([call.attributes, verdict(root(), call).status]).toEqual([call.attributes, "pass"]);
  });
});

describe("a model call that belongs to another agent", () => {
  const named = (name: string, scope?: string) => ({ "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": name, ...(scope ? { "otel.scope.name": scope } : {}) });
  const inner = (attributes: Record<string, unknown>, more: Partial<SnapshotSpan> = {}) => span("inner", "AGENT_ROOT", attributes, { start_time_ms: 30, end_time_ms: 60, ...more });
  const below = (attributes: Record<string, unknown> = {}) => chat(attributes, { parent_span_id: "inner" });

  test("a nested agent with its own name does not answer for the outer one", () => {
    const captured = capture(root(named("support")), inner(named("billing")), below());
    expect(captured).toMatchObject({ toolsComplete: false, modelCallMissing: true, agentCalls: "missing" });
    expect(captured.warnings.join(" ")).toMatch(/only for an agent with another name/i);
    expect(evaluateRule({ kind: "limit", measure: "modelCalls", max: 5 }, captured)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("only for an agent with another name") });
    expect(evaluateRule(forbidden, captured)).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("No model call was recorded for the agent") });
    expect(evaluateRule(forbidden, captured).reason).toContain("give both agent steps one name");
    expect(verdict(root({}, { name: "invoke_agent support" }), inner({}, { name: "invoke_agent billing" }), below()).status).toBe("inconclusive");
    expect(verdict(root({ "agent.name": "support" }), inner({ "agent.name": "billing" }), below({ "otel.scope.name": "openai" })).status).toBe("inconclusive");
  });
  test("neither does a second agent beside it", () => {
    expect(verdict(root(named("support")), inner(named("billing"), { parent_span_id: null }), below()).status).toBe("inconclusive");
  });
  test("the outer agent is judged once its own model call is there", () => {
    expect(verdict(root(named("support")), chat({}, { id: "own", start_time_ms: 5, end_time_ms: 9 }), inner(named("billing")), below()).status).toBe("pass");
  });
  test("a wrapper around the same agent keeps its answer", () => {
    for (const [outer, nested] of [[{}, {}], [{}, named("billing")], [named("billing"), {}], [named("billing"), named("billing")],
      [named("support"), named("support_agent")], [named("Support Agent"), named("support-agent")], [named("support"), named("agent")], [named("SupportAgent"), named("support")], [named("SupportBot"), named("support")]] as const) {
      expect([outer, nested, verdict(root(outer), inner(nested), below()).status]).toEqual([outer, nested, "pass"]);
    }
  });
  test("a workflow agent that calls no model keeps its answer if the same library records the model calls", () => {
    const scope = "gcp.vertex.agent";
    expect(verdict(root(named("pipeline", scope)), inner(named("writer", scope)), below({ "otel.scope.name": scope })).status).toBe("pass");
  });
  test("a recorded forbidden call still fails", () => {
    expect(verdict(root(named("support")), inner(named("billing")), below(), span("delete_account", "TOOL_CALL", { "gen_ai.tool.name": "delete_account" })).status).toBe("fail");
  });
});

describe("a model call on the agent root without its answer", () => {
  const counted = (tokens: number) => ({ "gen_ai.operation.name": "chat", "gen_ai.usage.output_tokens": tokens });
  test("wrote more than the recorded calls together, so another answer is missing", () => {
    expect(verdict(root(counted(90)), chat({ "gen_ai.usage.output_tokens": 20 }))).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("content capture") });
  });
  test("adds up to the recorded calls, so it is their wrapper", () => {
    expect(verdict(root(counted(20)), chat({ "gen_ai.usage.output_tokens": 20 })).status).toBe("pass");
    expect(verdict(root(counted(50)), chat({ "gen_ai.usage.output_tokens": 20 }), chat({ "gen_ai.usage.output_tokens": 30 }, { id: "next", start_time_ms: 60, end_time_ms: 70 })).status).toBe("pass");
    expect(verdict(root(counted(50)), chat()).status).toBe("pass");
  });
});
