import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type CaseResult, type Snapshot } from "../../../../src/evaluations/protocol";
import { STEP_VALUE_LIMITS } from "../../../../src/evaluations/step-value-limits";
import { sanitizeWithReport } from "../../../../src/verification/serialization";

type Tool = Snapshot["tools"][number];
type Coverage = { argumentsUnknown: boolean; errorsUnknown: boolean };
type Change = "name" | "extra" | "ended" | "error" | "recovery" | "arguments";
export type ToolPathReview =
  | { kind: "inconclusive"; reason: "input" | "capture" | "timing" }
  | ({ kind: "same"; count: number } & Coverage)
  | ({ kind: "different"; index: number; change: Change; argumentsChanged: boolean } & Coverage);

// snapshotRun retains at most 200 tool identities, even for a much longer trace.
export const MAX_TOOL_STEPS = 200;
const encoder = new TextEncoder();

function pathProblem(snapshot: Snapshot) {
  const { tools } = snapshot;
  if (!snapshot.complete || !snapshot.toolsComplete || tools.length > MAX_TOOL_STEPS || snapshot.metrics.toolCalls !== tools.length) return "capture";
  const ids = new Set<string>();
  for (const [index, tool] of tools.entries()) {
    if (!tool.name.trim() || encoder.encode(tool.name).length > L.MAX_NAME || UNAVAILABLE_EVIDENCE.test(tool.name) ||
      !tool.spanId.trim() || ids.has(tool.spanId)) return "capture";
    ids.add(tool.spanId);
    const { startedAt, endedAt } = tool;
    const previous = tools[index - 1];
    if (startedAt === null || endedAt === null || !Number.isFinite(startedAt) || !Number.isFinite(endedAt) ||
      startedAt < 0 || endedAt < startedAt || previous && (startedAt <= previous.startedAt! || startedAt < previous.endedAt!)) return "timing";
  }
}

// A captured JSON null is valid evidence. Undefined represents an unknown value.
function capturedArguments(tool: Tool): string | undefined {
  const args = tool.arguments;
  if (args?.status !== "available" || !args.source || !["inputPayload", "adapterInput", "runphantomInput"].includes(args.source) ||
    args.value === undefined) return undefined;
  const safe = sanitizeWithReport(args.value, { limits: STEP_VALUE_LIMITS });
  if (safe.truncation || safe.redacted) return undefined;
  // Normalize object key order only. Array order and JSON types are significant.
  const serialized = JSON.stringify(safe.value, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
  });
  if (!serialized || UNAVAILABLE_EVIDENCE.test(serialized) || encoder.encode(serialized).length > L.MAX_TOOL_ARGUMENT_BYTES) return undefined;
  return serialized;
}

type Frozen = Pick<CaseResult, "snapshot" | "inputMatch">;

/** Compare positions, including repeated calls. Never copy an argument or identifier into the explanation. */
export function compareToolPaths(left: Frozen, right: Frozen): ToolPathReview {
  if (left.inputMatch !== "match" || right.inputMatch !== "match") return { kind: "inconclusive", reason: "input" };
  const reason = pathProblem(left.snapshot) ?? pathProblem(right.snapshot);
  if (reason) return { kind: "inconclusive", reason };
  const a = left.snapshot.tools, b = right.snapshot.tools;
  const errorsUnknown = left.snapshot.metrics.errorSpans === null || right.snapshot.metrics.errorSpans === null;
  let argumentsUnknown = false;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const before = a[index], after = b[index];
    const difference = (change: Change, argumentsChanged = false): ToolPathReview =>
      ({ kind: "different", index, change, argumentsChanged, argumentsUnknown, errorsUnknown });
    if (!before) return difference("extra");
    if (!after) return difference("ended");
    if (before.name !== after.name) return difference("name");
    const oldArgs = capturedArguments(before), newArgs = capturedArguments(after);
    const available = oldArgs !== undefined && newArgs !== undefined;
    if (!available) argumentsUnknown = true;
    const argumentsChanged = available && oldArgs !== newArgs;
    if (!errorsUnknown && before.error !== after.error) return difference(after.error ? "error" : "recovery", argumentsChanged);
    if (argumentsChanged) return difference("arguments", true);
  }
  return { kind: "same", count: a.length, argumentsUnknown, errorsUnknown };
}
