import { selectPath } from "../verification/state-select";
import { hidesArgument } from "./checks/masks";
import { plural, shown } from "./checks/parsing";
import { UNAVAILABLE_EVIDENCE, type Rule, type Snapshot, type Status } from "./protocol";
import { doubtReason, mayHaveMoreRuns, recordedTools, toolEvidence, toolState } from "./tool-evidence";
import { inOrder } from "./tool-matching";
import { isMasked } from "./tool-response";

type PolicyResult = {
  status: Status;
  reason: string;
  actual: { observedMax: number; missingKeys: number } | null;
  spanIds: string[];
};

/** Count observed attempts, including failures. The grouping values never leave this function. */
export function countAttempts(rule: Extract<Rule, { kind: "toolCount" }>, snapshot: Snapshot): PolicyResult {
  const unknown = (reason: string): PolicyResult => ({ status: "inconclusive", reason, actual: null, spanIds: [] });
  if (!snapshot.complete || snapshot.toolsComplete && snapshot.metrics.toolCalls !== snapshot.tools.length) {
    return unknown("Some tool steps are missing or unreadable in this trace, so calls cannot be counted.");
  }
  const seen = new Set<string>();
  const groups = new Map<string, string[]>();
  let missingKeys = 0;
  let largest: string[] = [];
  for (const tool of recordedTools(snapshot)) {
    if (seen.has(tool.spanId) || tool.startedAt === null || tool.endedAt === null || tool.endedAt < tool.startedAt) {
      return unknown("A tool step has an unclear identity or time, so calls cannot be counted.");
    }
    seen.add(tool.spanId);
    if (tool.name !== rule.name) continue;
    let key = "";
    if (rule.groupBy) {
      const args = tool.arguments;
      const selected = args?.status === "available" && args.source !== null
        ? selectPath(args.value, rule.groupBy) : undefined;
      const value = typeof selected?.value === "number" ? String(selected.value) : selected?.value;
      if (!selected?.found || typeof value !== "string" || !value.trim()
        || UNAVAILABLE_EVIDENCE.test(value) || hidesArgument(snapshot, args?.value, rule.groupBy)) {
        missingKeys++;
        continue;
      }
      key = value;
    }
    const ids = groups.get(key) ?? [];
    ids.push(tool.spanId);
    groups.set(key, ids);
    if (ids.length > largest.length) largest = ids;
  }
  const observedMax = largest.length;
  const evidence = toolEvidence(snapshot), missingCalls = mayHaveMoreRuns(evidence, rule.name);
  const status = observedMax > rule.max ? "fail" : missingKeys || missingCalls ? "inconclusive" : "pass";
  const reason = status === "inconclusive" ? missingCalls ? `${doubtReason(evidence, [rule.name])}.` : `A call to ${shown(rule.name)} has no readable text or number in ${shown(rule.groupBy)}, so repeats cannot be counted.`
    : `${shown(rule.name)} was called ${plural(observedMax, "time")}${rule.groupBy ? ` with the same ${shown(rule.groupBy)}` : ""}. The limit is ${rule.max}.`;
  return { status, reason, actual: { observedMax, missingKeys }, spanIds: largest };
}

type PathRule = Extract<Rule, { kind: "tools" }>;
/** `reason` is set only when nothing could be decided. `explainTools` explains the rest. */
interface PathResult { status: Status; reason: string }

/** Judge what the recorded calls prove first, then withhold any answer that a tool of unknown state could change. */
export function checkToolPath(rule: PathRule, snapshot: Snapshot): PathResult {
  const evidence = toolEvidence(snapshot);
  // A masked name can stand for any tool, an expected one as well, so it never proves that a wrong tool ran.
  const tools = recordedTools(snapshot).filter(tool => rule.operation === "forbidden" || rule.names.includes(tool.name) || !isMasked(tool.name)), names = tools.map(tool => tool.name);
  const pass: PathResult = { status: "pass", reason: "" }, fail: PathResult = { status: "fail", reason: "" };
  const unknown = (reason = `${doubtReason(evidence, rule.names)}.`): PathResult => ({ status: "inconclusive", reason });
  const states = rule.names.map(name => toolState(evidence, name));
  switch (rule.operation) {
    case "required":
      return states.every(state => state === "ran") ? pass : states.includes("absent") ? fail : unknown();
    case "forbidden":
      return states.includes("ran") ? fail : states.every(state => state === "absent") ? pass : unknown();
    case "allowed":
      return names.some(name => !rule.names.includes(name)) ? fail
        : evidence.unrecorded?.every(name => rule.names.includes(name)) ? pass : unknown();
  }
  if (rule.operation !== "sequence") {
    const remaining = [...rule.names];
    for (const name of names) {
      const at = remaining.indexOf(name);
      if (at < 0) return fail;
      remaining.splice(at, 1);
    }
    if (remaining.some(name => !mayHaveMoreRuns(evidence, name))) return fail;
    if (rule.operation === "exact") {
      if (!validIntervals(tools)) return unknown("A tool step has no clear start or end, so the order cannot be checked.");
      const ordered = [...tools].sort((a, b) => a.startedAt! - b.startedAt!);
      if (ordered.some((tool, i) => i > 0 && (tool.startedAt! < ordered[i - 1].endedAt! || tool.startedAt === ordered[i - 1].startedAt))) {
        return unknown("Some tool calls overlap, so their order is unclear.");
      }
      if (!inOrder(ordered.map(tool => tool.name), rule.names)) return fail;
    }
    return evidence.unrecorded?.length === 0 && !remaining.length ? pass : unknown();
  }
  if (!validIntervals(tools)) return unknown("A tool step has no clear start or end, so the order cannot be checked.");
  const found = (sequence: readonly string[]) => {
    let previousEnd = -Infinity;
    const selected = new Set<string>();
    return sequence.every(name => {
      const next = tools.filter(tool => tool.name === name && !selected.has(tool.spanId) && tool.startedAt! >= previousEnd)
        .sort((a, b) => a.endedAt! - b.endedAt!)[0];
      if (!next) return false;
      selected.add(next.spanId); previousEnd = next.endedAt!;
      return true;
    });
  };
  if (found(rule.names)) return pass;
  // An unrecorded run could fill its place at any time. The other steps still have to be there, in order.
  const settled = rule.names.filter(name => !mayHaveMoreRuns(evidence, name));
  if (settled.length < rule.names.length && found(settled)) return unknown();
  const relevant = tools.filter(tool => settled.includes(tool.name));
  return relevant.some((a, i) => relevant.slice(i + 1).some(b => a.startedAt! < b.endedAt! && b.startedAt! < a.endedAt!))
    ? unknown("Some of these tool calls overlap, so their order is unclear.") : fail;
}

function validIntervals(tools: Snapshot["tools"]): boolean {
  return tools.every(tool => tool.startedAt !== null && tool.endedAt !== null && tool.endedAt >= tool.startedAt);
}

const list = (names: readonly string[]) => names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
const PASSED: Record<ToolsRule["operation"], string> = {
  required: "Every required tool was called.", forbidden: "No forbidden tool was called.", sequence: "The tools were called in the expected order.",
  exact: "The run used exactly the expected tool path.", unordered: "The run made exactly the expected calls.", allowed: "Only allowed tools were called.",
};
type ToolsRule = Extract<Rule, { kind: "tools" }>;
/** The reason, the evidence and the steps to cite. A step that explains a failure comes first, because only five are kept. */
export function explainTools({ operation, names }: ToolsRule, snapshot: Snapshot, pass: boolean): [string, string[], string[], string[]] {
  const tools = recordedTools(snapshot), evidence = toolEvidence(snapshot);
  // A tool that may have run unseen is not the reason for a failure.
  const settled = (name: string) => !mayHaveMoreRuns(evidence, name);
  const readable = (name: string) => names.includes(name) || !isMasked(name);
  const called = tools.map(tool => tool.name), all = tools.map(tool => tool.spanId);
  const say = (reason: string, first: readonly string[] = []): [string, string[], string[], string[]] => [reason, called, names, [...new Set([...first, ...all])]];
  if (pass) return say(PASSED[operation]);
  const count = (from: readonly string[], name: string) => from.filter(item => item === name).length;
  const missing = [...new Set(names)].filter(name => !called.includes(name) && settled(name)).map(shown), wasNever = `${list(missing)} ${missing.length === 1 ? "was" : "were"} never called.`;
  if (operation === "forbidden" || operation === "allowed") {
    const wrong = tools.filter(tool => names.includes(tool.name) === (operation === "forbidden") && (operation === "forbidden" || readable(tool.name))), index = tools.indexOf(wrong[0]), several = [...new Set(wrong.map(tool => tool.name))];
    if (several.length > 1) return say(`${list(several.map(shown))} were called but ${operation === "forbidden" ? "must not be" : "are not allowed tools"}.`, wrong.map(tool => tool.spanId));
    return say(`${shown(called[index])} was called at step ${index + 1}${operation === "allowed" ? " but is not an allowed tool" : ""}.`, [all[index]]);
  }
  if (missing.length && operation !== "exact") return say(wasNever);
  if (operation === "sequence") {
    for (const [index, later] of names.entries()) for (const earlier of names.slice(0, index).reverse()) {
      const [last, first] = [called.lastIndexOf(later), called.indexOf(earlier)];
      if (last >= 0 && last < first) return say(`${shown(later)} came before ${shown(earlier)}.`, [all[last], all[first]]);
    }
    return say("The tools were not called in the expected order.");
  }
  const uneven = [...new Set([...names, ...called])].find(name => readable(name) && (count(called, name) > count(names, name) || count(called, name) < count(names, name) && settled(name)));
  if (uneven !== undefined) {
    const got = count(called, uneven), want = count(names, uneven);
    const reason = got === 0 ? wasNever : want === 0 ? `${shown(uneven)} was called but is not in the expected path.` : `${shown(uneven)} was called ${plural(got, "time")}. Expected ${want}.`;
    return say(reason, tools.filter(tool => tool.name === uneven).map(tool => tool.spanId));
  }
  const step = called.findIndex((name, index) => readable(name) && name !== names[index]);
  return say(`Step ${step + 1} was ${shown(called[step])}. Expected ${shown(names[step] ?? "no more calls")}.`, [all[step]]);
}
