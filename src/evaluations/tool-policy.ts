import { selectPath } from "../verification/state-select";
import { UNAVAILABLE_EVIDENCE, type Rule, type Snapshot, type Status } from "./protocol";
import { inOrder, sameTool } from "./tool-matching";
import { isToolName } from "./validation";

type PolicyResult = {
  status: Status;
  reason: string;
  actual: { observedMax: number; missingKeys: number } | null;
  spanIds: string[];
};

/** Whether a tool, or any tool when no name is given, may have run without leaving a recorded call. */
export function mayBeUnrecorded(snapshot: Snapshot, name?: string): boolean {
  if (snapshot.toolsComplete) return false;
  const listed = snapshot.unrecordedTools;
  return !listed?.length || name === undefined || listed.some(other => sameTool(other, name));
}
/** Calls with a certain identity. They can prove a violation even when other calls are missing. */
export function recordedTools(snapshot: Snapshot): Snapshot["tools"] {
  return snapshot.toolsComplete ? snapshot.tools : snapshot.tools.filter(tool => isToolName(tool.name) && tool.name !== "Unavailable");
}
export function unrecordedReason(snapshot: Snapshot): string {
  const names = snapshot.unrecordedTools;
  if (!names?.length) return "Recorded tool identities or timing evidence are incomplete";
  const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
  return `The model requested ${shown}, but not every request has a recorded run`;
}

/** Count observed attempts, including failures. The grouping values never leave this function. */
export function countAttempts(rule: Extract<Rule, { kind: "toolCount" }>, snapshot: Snapshot): PolicyResult {
  const unknown = (reason: string): PolicyResult => ({ status: "inconclusive", reason, actual: null, spanIds: [] });
  if (!snapshot.complete || snapshot.toolsComplete && snapshot.metrics.toolCalls !== snapshot.tools.length) {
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
  const missingCalls = mayBeUnrecorded(snapshot, rule.name);
  const status = observedMax > rule.max ? "fail" : missingKeys || missingCalls ? "inconclusive" : "pass";
  const reason = status === "inconclusive" ? missingCalls ? unrecordedReason(snapshot) : "A matching call lacks a usable string grouping key"
    : `Observed ${observedMax} attempt(s)${rule.groupBy ? " for the busiest key" : ""} against a limit of ${rule.max}`;
  return { status, reason, actual: { observedMax, missingKeys }, spanIds: largest };
}

type PathRule = Extract<Rule, { kind: "tools" }>;
interface PathResult { status: Status; reason: string }

/**
 * Judge what the recorded calls prove first. A request without a recorded run can only withhold the part of the answer
 * that depends on its tool.
 */
export function checkToolPath(rule: PathRule, snapshot: Snapshot): PathResult {
  const tools = recordedTools(snapshot), names = tools.map(tool => tool.name);
  const compared = "Compared the recorded tool calls with the declared requirement";
  const pass: PathResult = { status: "pass", reason: compared }, fail: PathResult = { status: "fail", reason: compared };
  const unknown = (reason = unrecordedReason(snapshot)): PathResult => ({ status: "inconclusive", reason });
  const provenAbsent = (name: string) => !names.includes(name) && !mayBeUnrecorded(snapshot, name);
  switch (rule.operation) {
    case "required":
      return rule.names.every(name => names.includes(name)) ? pass : rule.names.some(provenAbsent) ? fail : unknown();
    case "forbidden":
      return rule.names.some(name => names.includes(name)) ? fail : rule.names.every(provenAbsent) ? pass : unknown();
    case "allowed":
      return names.some(name => !rule.names.includes(name)) ? fail
        : snapshot.toolsComplete || snapshot.unrecordedTools?.length && snapshot.unrecordedTools.every(name => rule.names.includes(name)) ? pass : unknown();
  }
  if (rule.operation !== "sequence") {
    const remaining = [...rule.names];
    for (const name of names) {
      const at = remaining.indexOf(name);
      if (at < 0) return fail;
      remaining.splice(at, 1);
    }
    if (remaining.some(name => !mayBeUnrecorded(snapshot, name))) return fail;
    if (rule.operation === "exact") {
      if (!validIntervals(tools)) return unknown("Exact order requires complete tool intervals");
      const ordered = [...tools].sort((a, b) => a.startedAt! - b.startedAt!);
      if (ordered.some((tool, i) => i > 0 && (tool.startedAt! < ordered[i - 1].endedAt! || tool.startedAt === ordered[i - 1].startedAt))) {
        return unknown("Exact order is ambiguous for overlapping or simultaneous calls");
      }
      if (!inOrder(ordered.map(tool => tool.name), rule.names)) return fail;
    }
    return mayBeUnrecorded(snapshot) ? unknown() : pass;
  }
  if (!validIntervals(tools)) return unknown("Tool order requires valid start and end timestamps");
  let previousEnd = -Infinity;
  const selected = new Set<string>();
  const found = rule.names.every(name => {
    const next = tools.filter(tool => tool.name === name && !selected.has(tool.spanId) && tool.startedAt! >= previousEnd)
      .sort((a, b) => a.endedAt! - b.endedAt!)[0];
    if (!next) return false;
    selected.add(next.spanId); previousEnd = next.endedAt!;
    return true;
  });
  if (found) return pass;
  if (!rule.names.some(provenAbsent) && rule.names.some(name => mayBeUnrecorded(snapshot, name))) return unknown();
  const relevant = tools.filter(tool => rule.names.includes(tool.name));
  return relevant.some((a, i) => relevant.slice(i + 1).some(b => a.startedAt! < b.endedAt! && b.startedAt! < a.endedAt!))
    ? unknown("Requested strict tool order is ambiguous because relevant calls overlap") : fail;
}

function validIntervals(tools: Snapshot["tools"]): boolean {
  return tools.every(tool => tool.startedAt !== null && tool.endedAt !== null && tool.endedAt >= tool.startedAt);
}
