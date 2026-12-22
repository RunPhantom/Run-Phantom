import { selectPath } from "../verification/state-select";
import { UNAVAILABLE_EVIDENCE, type Rule, type Snapshot, type Status } from "./protocol";

type PolicyResult = {
  status: Status;
  reason: string;
  actual: { observedMax: number; missingKeys: number } | null;
  spanIds: string[];
};

/** Count observed attempts, including failures. The grouping values never leave this function. */
export function countAttempts(rule: Extract<Rule, { kind: "toolCount" }>, snapshot: Snapshot): PolicyResult {
  const unknown = (reason: string): PolicyResult => ({ status: "inconclusive", reason, actual: null, spanIds: [] });
  if (!snapshot.complete || !snapshot.toolsComplete || snapshot.metrics.toolCalls !== snapshot.tools.length) {
    return unknown("Counting requires a complete inventory of tool calls");
  }
  const seen = new Set<string>();
  const groups = new Map<string, string[]>();
  let missingKeys = 0;
  let largest: string[] = [];
  for (const tool of snapshot.tools) {
    if (seen.has(tool.spanId) || tool.startedAt === null || tool.endedAt === null || tool.endedAt < tool.startedAt) {
      return unknown("Tool identity or timing is ambiguous");
    }
    seen.add(tool.spanId);
    if (tool.name !== rule.name) continue;
    let key = "";
    if (rule.groupBy) {
      const args = tool.arguments;
      const selected = args?.status === "available" && args.source !== null
        ? selectPath(args.value, rule.groupBy) : undefined;
      if (!selected?.found || typeof selected.value !== "string" || !selected.value.trim()
        || UNAVAILABLE_EVIDENCE.test(selected.value)) {
        missingKeys++;
        continue;
      }
      key = selected.value;
    }
    const ids = groups.get(key) ?? [];
    ids.push(tool.spanId);
    groups.set(key, ids);
    if (ids.length > largest.length) largest = ids;
  }
  const observedMax = largest.length;
  const status = observedMax > rule.max ? "fail" : missingKeys ? "inconclusive" : "pass";
  const reason = status === "inconclusive" ? "A matching call lacks a usable string grouping key"
    : `Observed ${observedMax} attempt(s)${rule.groupBy ? " for the busiest key" : ""} against a limit of ${rule.max}`;
  return { status, reason, actual: { observedMax, missingKeys }, spanIds: largest };
}

export function sameCalls(names: string[], expected: string[]): boolean {
  if (names.length !== expected.length) return false;
  const sorted = [...expected].sort();
  return [...names].sort().every((name, index) => name === sorted[index]);
}
