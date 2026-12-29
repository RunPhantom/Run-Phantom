import { comparisonModelSettings } from "../prompts/comparison-types";
import type { ComparisonProviderResult } from "../prompts/providers";
import { attr, attrs, nanos, newSpanId, newTraceId } from "../playground/trace";
import { VERSION } from "../version";
import { PROMPT_RUN_ATTRIBUTE } from "./prompt-run-evidence";

export interface PromptCall {
  promptRunId: string; promptId: string; promptName: string; revision: number; caseInput: string; prompt: string;
  target: { provider: "openai" | "anthropic"; model: string }; options: { maxOutputTokens: number; temperature: number };
  result: ComparisonProviderResult; startedAt: number; endedAt: number;
}
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The root holds the case input, because a run is matched with its case by input. The filled prompt is the input of the call below it. */
export function promptRunTrace(call: PromptCall): { runId: string; body: Record<string, unknown> } {
  const { promptRunId, promptId, promptName, revision, caseInput, prompt, target, options, result, startedAt, endedAt } = call;
  const runId = newTraceId(), rootId = newSpanId(), usage = result.usage, model = typeof usage.model === "string" ? usage.model : target.model;
  const shared = { traceId: runId, startTimeUnixNano: nanos(startedAt), endTimeUnixNano: nanos(Math.max(startedAt, endedAt)), status: { code: 1 } };
  const mark = [attr(PROMPT_RUN_ATTRIBUTE, promptRunId), attr("gen_ai.response.finish_reasons", [result.finishReason])];
  const label = `${promptName} · revision ${revision}`;
  return { runId, body: { resourceSpans: [{
    resource: { attributes: attrs(attr("service.name", "runphantom-prompt-run"), attr("service.version", VERSION)) },
    scopeSpans: [{ scope: { name: "runphantom.prompt-run", version: VERSION }, spans: [
      { ...shared, spanId: rootId, name: label, kind: 1, attributes: attrs(...mark,
        attr("runphantom.span.kind", "agent_root"), attr("runphantom.event.name", label), attr("tags", ["prompt-run"]),
        attr("runphantom.prompt_run.prompt_id", promptId), attr("runphantom.prompt_run.revision", revision),
        attr("runphantom.input", caseInput), attr("runphantom.output", result.output)) },
      { ...shared, spanId: newSpanId(), parentSpanId: rootId, name: `chat ${target.model}`, kind: 3, attributes: attrs(...mark,
        attr("runphantom.span.kind", "llm_call"), attr("gen_ai.operation.name", "chat"), attr("gen_ai.provider.name", target.provider),
        attr("gen_ai.request.model", target.model), attr("gen_ai.response.model", model),
        attr("gen_ai.request.max_tokens", options.maxOutputTokens), attr("gen_ai.request.temperature", comparisonModelSettings(target).temperature === "requested" ? options.temperature : null),
        attr("gen_ai.input.messages", JSON.stringify([{ role: "user", parts: [{ type: "text", content: prompt }] }])),
        attr("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: result.output }], finish_reason: result.finishReason }])),
        attr("gen_ai.usage.input_tokens", count(usage.inputTokens)), attr("gen_ai.usage.output_tokens", count(usage.outputTokens)),
        attr("gen_ai.usage.cache_read.input_tokens", count(usage.cacheReadTokens)), attr("gen_ai.usage.cache_creation.input_tokens", count(usage.cacheWriteTokens)),
        attr("runphantom.usage.input_includes_cache", target.provider === "openai")) },
    ] }],
  }] } };
}
