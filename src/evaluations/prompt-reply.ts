import type { Snapshot } from "./protocol";
import { sanitizeSnapshotText } from "./snapshot";

interface Reply { output: string; finishReason: string; usage?: { categories?: Record<string, { count?: unknown } | undefined> }; retention?: { outputTruncated?: boolean } }
export const isReply = (value: unknown): value is Reply => !!value && typeof value === "object" && "output" in value && typeof value.output === "string" && "finishReason" in value && typeof value.finishReason === "string";
const FINISHED = new Set(["stop", "end_turn", "stop_sequence"]);

/** The answer of a saved model comparison, in the form that every check reads. */
export function promptSnapshot(reply: Reply | null, durationMs: number | null): Snapshot {
  const safe = sanitizeSnapshotText(reply?.output), count = (name: string) => { const value = reply?.usage?.categories?.[name]?.count; return typeof value === "number" ? value : null; };
  const inputTokens = count("input"), outputTokens = count("output");
  return { version: 1, runId: "comparison", runName: "Model comparison", capturedAt: 0, complete: reply !== null, warnings: [], input: null, origin: "promptRun",
    output: { value: safe.value, spanId: null, source: safe.value === null ? "unavailable" : "agentRoot",
      complete: reply !== null && FINISHED.has(reply.finishReason) && !reply.retention?.outputTruncated && safe.value !== null && !safe.redacted && !safe.truncated },
    tools: [], toolsComplete: false, models: [], redacted: safe.redacted, truncated: safe.truncated, modelCalls: reply ? 1 : null,
    metrics: { inputTokens, outputTokens, totalTokens: inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens, durationMs, costUsd: null, toolCalls: null, errorSpans: reply ? 0 : null } };
}
