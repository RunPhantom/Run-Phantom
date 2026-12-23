import { UNAVAILABLE_EVIDENCE, type Snapshot, type ToolArgumentEvidence, type ToolResultEvidence } from "../protocol";
import { isToolName } from "../validation-primitives";

export type ToolCall = Snapshot["tools"][number];
export type TimedCall = ToolCall & { startedAt: number; endedAt: number };

/** Every verdict about tools rests on a complete list of calls. Returns that list in order, or why it cannot be trusted. */
export function toolInventory(snapshot: Snapshot): { calls: TimedCall[]; gap: null } | { calls: null; gap: string } {
  const unknown = (gap: string) => ({ calls: null, gap });
  if (snapshot.origin === "promptRun") return unknown("A prompt run has no tool steps to check.");
  if (!snapshot.complete) return unknown("The trace has no finished end, so later tool calls may be missing.");
  if (!snapshot.toolsComplete) return unknown("Some tool steps are missing or unreadable in this trace.");
  if (snapshot.toolInventory !== "reconciled") return unknown("The model may have asked for a tool that has no step in this trace, a reply cannot be read, or the trace was saved before Run Phantom looked for that.");
  const seen = new Set<string>(), calls: TimedCall[] = [];
  for (const tool of snapshot.tools) {
    const { startedAt, endedAt } = tool;
    if (seen.has(tool.spanId) || !isToolName(tool.name) || startedAt === null || endedAt === null || !Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
      return unknown("A tool step has an unclear name, identity or time.");
    }
    seen.add(tool.spanId);
    calls.push({ ...tool, startedAt, endedAt });
  }
  if (snapshot.metrics.toolCalls !== calls.length) return unknown("The number of tool calls and the list of tool steps do not agree.");
  return { calls: calls.sort((a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt), gap: null };
}

/** Calls that share a start time have no order, even when the first one took no time. */
export function isAfter(call: TimedCall, earlier: TimedCall): boolean { return call.startedAt >= earlier.endedAt && call.startedAt > earlier.startedAt; }

/** A saved result keeps five steps and is marked as cut when it gets more, which drops its score from score distributions. */
const MAX_CITED_STEPS = 5;
export function cite(calls: readonly TimedCall[]): string[] { return calls.slice(0, MAX_CITED_STEPS).map(call => call.spanId); }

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
