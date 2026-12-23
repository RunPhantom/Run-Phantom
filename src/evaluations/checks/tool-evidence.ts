import { UNAVAILABLE_EVIDENCE, type CheckOutcome, type Snapshot, type ToolArgumentEvidence, type ToolResultEvidence } from "../protocol";
import * as requested from "../tool-evidence";
import { isMasked } from "../tool-response";
import { isToolName } from "../validation-primitives";

export type ToolCall = Snapshot["tools"][number];
export type TimedCall = ToolCall & { startedAt: number; endedAt: number };

/**
 * Verdicts about tools rest on a complete list of calls. Returns that list in order, or why it cannot be trusted. A check
 * that only asks about `names` does not depend on what is unknown about other tools.
 */
export function toolInventory(snapshot: Snapshot, names?: readonly string[]): { calls: TimedCall[]; gap: null } | { calls: null; gap: string } {
  const unknown = (gap: string) => ({ calls: null, gap });
  if (snapshot.origin === "promptRun") return unknown("A prompt run has no tool steps to check.");
  if (!snapshot.complete) return unknown("The trace has no finished end, so later tool calls may be missing.");
  if (snapshot.toolInventory === "shed") return unknown("Part of the tool evidence was dropped to fit a storage limit. Grade fewer cases at once.");
  if (snapshot.toolInventory !== "reconciled") return unknown("This run was saved before Run Phantom looked for missing tool steps. Run this case once more.");
  const evidence = requested.toolEvidence(snapshot);
  if (names ? names.some(name => requested.mayHaveMoreRuns(evidence, name)) : !snapshot.toolsComplete) return unknown(`${requested.doubtReason(evidence, names)}.`);
  const seen = new Set<string>(), calls: TimedCall[] = [];
  for (const tool of snapshot.tools) {
    const { startedAt, endedAt } = tool;
    if (seen.has(tool.spanId) || !isToolName(tool.name) || startedAt === null || endedAt === null || !Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
      return unknown("A tool step has an unclear name, identity or time.");
    }
    seen.add(tool.spanId);
    calls.push({ ...tool, startedAt, endedAt });
  }
  if (snapshot.toolsComplete && snapshot.metrics.toolCalls !== calls.length) return unknown("The number of tool calls and the list of tool steps do not agree.");
  return { calls: calls.sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt), gap: null };
}

/** The recorded calls that are certain although others may be missing. So they can break a rule, but never meet one. */
export function callsBeyondDoubt(snapshot: Snapshot): TimedCall[] {
  if (snapshot.origin === "promptRun" || !snapshot.complete) return [];
  // A masked name can be any tool, an expected one as well.
  const tools = snapshot.tools.filter(({ name, startedAt, endedAt }) => isToolName(name) && name !== "Unavailable" && !isMasked(name) && startedAt !== null && endedAt !== null && endedAt >= startedAt);
  return toolInventory({ ...snapshot, tools, toolsComplete: true, toolInventory: "reconciled", unrecordedTools: undefined, mentionedNames: undefined, metrics: { ...snapshot.metrics, toolCalls: tools.length } }).calls ?? [];
}
/** Older evidence was never searched for calls that two libraries traced. Steps of one tool that ran at the same time may be such a pair. */
function withPossibleRepeats(snapshot: Snapshot): Snapshot {
  if (snapshot.toolInventory === "reconciled") return snapshot;
  return { ...snapshot, tools: snapshot.tools.map((tool, index) => {
    const same = tool.sameCallAs ?? snapshot.tools.slice(0, index).find(other => other.name === tool.name && tool.startedAt !== null && other.endedAt !== null && tool.startedAt <= other.endedAt && (other.startedAt ?? Infinity) <= (tool.endedAt ?? -Infinity))?.spanId;
    return same === undefined ? tool : { ...tool, sameCallAs: same };
  }) };
}

const MAX_REPEATS = 20;
/**
 * Two tracing libraries can write a step each for one call, but an agent can also run one request twice. So a check that
 * counts calls decides only if both readings give the same answer.
 */
export function countedOnce<R>(evaluate: (rule: R, snapshot: Snapshot) => CheckOutcome): (rule: R, snapshot: Snapshot) => CheckOutcome {
  return (rule, saved) => {
    const snapshot = withPossibleRepeats(saved);
    const outcome = evaluate(rule, snapshot), repeats = snapshot.tools.filter(tool => tool.sameCallAs !== undefined);
    if (!repeats.length || outcome.status === "inconclusive") return outcome;
    const { toolCalls } = snapshot.metrics, without = (count: number) => {
      const dropped = new Set(repeats.slice(0, count).map(({ spanId }) => spanId));
      return evaluate(rule, { ...snapshot, tools: snapshot.tools.filter(({ spanId }) => !dropped.has(spanId)), metrics: { ...snapshot.metrics, toolCalls: toolCalls === null ? null : toolCalls - count } });
    };
    // Any number of the repeated steps may be calls of their own.
    const agreed = repeats.length <= MAX_REPEATS && repeats.every((_, index) => without(index + 1).status === outcome.status);
    return agreed ? outcome : { status: "inconclusive", expected: outcome.expected, spanIds: cite([...new Set(repeats.flatMap(({ spanId, sameCallAs }) => [sameCallAs!, spanId]))].map(spanId => ({ spanId }))),
      reason: "Two steps carry the same call ID at the same time, so they may describe one call or two." };
  };
}

/** Calls that share a start time have no order, even when the first one took no time. */
export function isAfter(call: TimedCall, earlier: TimedCall): boolean { return call.startedAt >= earlier.endedAt && call.startedAt > earlier.startedAt; }

/** A saved result keeps five steps and is marked as cut when it gets more, which drops its score from score distributions. */
const MAX_CITED_STEPS = 5;
export function cite(calls: ReadonlyArray<Pick<TimedCall, "spanId">>): string[] { return calls.slice(0, MAX_CITED_STEPS).map(call => call.spanId); }

const LOSS: Record<ToolResultEvidence["status"], string> = {
  available: "are not usable", missing: "were not captured", withheld: "were withheld when the trace was captured", redacted: "were redacted", truncated: "were shortened",
  invalid: "could not be read", incomplete: "are incomplete", shed: "were dropped to fit a storage limit",
};
/** Returns null when the whole value was captured. Otherwise a phrase that follows a plural noun. */
export function evidenceLoss(evidence: ToolArgumentEvidence | ToolResultEvidence | undefined): string | null {
  if (!evidence) return LOSS.missing;
  if (evidence.status !== "available") return LOSS[evidence.status];
  const text = JSON.stringify(evidence.value) as string | undefined;
  return evidence.source === null || text === undefined || UNAVAILABLE_EVIDENCE.test(text) ? LOSS.available : null;
}
