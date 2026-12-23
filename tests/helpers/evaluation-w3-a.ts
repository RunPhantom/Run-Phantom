import { isEmptyReply } from "../../src/evaluations/empty-reply";
import type { CheckOutcome, RuleResult, Snapshot, ToolArgumentEvidence, ToolResultEvidence } from "../../src/evaluations/protocol";
import { boundRuleResult } from "../../src/evaluations/rules";

type Call = Snapshot["tools"][number];

export const givenArguments = (value: unknown): ToolArgumentEvidence => ({ status: "available", source: "inputPayload", value });
export const lostArguments = (status: Exclude<ToolArgumentEvidence["status"], "available">): ToolArgumentEvidence => ({ status, source: "inputPayload", value: null });
export const jsonResult = (value: unknown): ToolResultEvidence => ({ status: "available", source: "outputPayload", format: "json", value });
export const textResult = (value: string): ToolResultEvidence => ({ status: "available", source: "outputPayload", format: "text", value });
export const lostResult = (status: Exclude<ToolResultEvidence["status"], "available">): ToolResultEvidence => ({ status, source: "outputPayload", format: null, value: null });

/** `args` is the captured input. Pass evidence through `changes.arguments` to describe an unreadable one. */
export function toolCall(name: string, args: unknown = {}, changes: Partial<Call> = {}): Partial<Call> & { name: string } {
  return { name, arguments: givenArguments(args), ...changes };
}

/** A finished run whose tool requests all have a step. Calls run one after another unless they carry their own times. */
export function runWith(calls: Array<Partial<Call> & { name: string }> = [], changes: Partial<Snapshot> = {}): Snapshot {
  const tools = calls.map((call, index): Call => ({ spanId: `span-${index + 1}`, startedAt: 100 + index * 10, endedAt: 105 + index * 10, error: false, ...call }));
  return {
    version: 1, runId: "run-1", runName: "Refund", capturedAt: 1000, complete: true, warnings: [], input: "Please refund order 4471",
    output: { value: "I refunded $129 to your card.", spanId: "reply", source: "agentRoot", complete: true },
    tools, toolsComplete: true, toolInventory: "reconciled", agentCalls: "recorded", modelCalls: 2,
    metrics: { inputTokens: 1, outputTokens: 1, totalTokens: 2, durationMs: 500, costUsd: 0, toolCalls: tools.length, errorSpans: 0 },
    models: [], redacted: false, truncated: false, ...changes,
  };
}
/** A blank reply is one that the capture proves, because an unproven one decides nothing. */
export const replying = (value: string | null, complete = true): Snapshot => runWith([], { output: { value, spanId: "reply", source: "agentRoot", complete, ...(isEmptyReply(value) ? { empty: true as const } : {}) } });

/** The result that is saved for an outcome. Like `evaluateRule`, it turns an absent value into null. */
export function stored({ status, reason, actual = null, expected = null, spanIds = [] }: CheckOutcome): RuleResult {
  return boundRuleResult({ status, source: "code", evaluatorVersion: "value:1", score: status === "pass" ? 1 : status === "fail" ? 0 : null, reason, actual, expected, spanIds, redacted: false, truncated: false });
}

/** Small deterministic generator, so a failing random case can be repeated from its seed. */
export function randomFrom(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return below => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = Math.imul(state ^ state >>> 15, 1 | state);
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
    return ((mixed ^ mixed >>> 14) >>> 0) % below;
  };
}
