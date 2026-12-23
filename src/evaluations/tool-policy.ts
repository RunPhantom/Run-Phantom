import { selectPath } from "../verification/state-select";
import { plural, shown } from "./checks/parsing";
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
    return unknown("Some tool steps are missing or unreadable in this trace, so calls cannot be counted.");
  }
  const seen = new Set<string>();
  const groups = new Map<string, string[]>();
  let missingKeys = 0;
  let largest: string[] = [];
  for (const tool of snapshot.tools) {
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
  const reason = status === "inconclusive" ? `A call to ${shown(rule.name)} has no readable text in ${shown(rule.groupBy)}, so repeats cannot be counted.`
    : `${shown(rule.name)} was called ${plural(observedMax, "time")}${rule.groupBy ? ` with the same ${shown(rule.groupBy)}` : ""}. The limit is ${rule.max}.`;
  return { status, reason, actual: { observedMax, missingKeys }, spanIds: largest };
}

export function sameCalls(names: string[], expected: string[]): boolean {
  if (names.length !== expected.length) return false;
  const sorted = [...expected].sort();
  return [...names].sort().every((name, index) => name === sorted[index]);
}

const list = (names: readonly string[]) => names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
const PASSED: Record<ToolsRule["operation"], string> = {
  required: "Every required tool was called.", forbidden: "No forbidden tool was called.", sequence: "The tools were called in the expected order.",
  exact: "The run used exactly the expected tool path.", unordered: "The run made exactly the expected calls.", allowed: "Only allowed tools were called.",
};
type ToolsRule = Extract<Rule, { kind: "tools" }>;
/** The reason, the evidence and the steps to cite. A step that explains a failure comes first, because only five are kept. */
export function explainTools({ operation, names }: ToolsRule, tools: Snapshot["tools"], pass: boolean): [string, string[], string[], string[]] {
  const called = tools.map(tool => tool.name), all = tools.map(tool => tool.spanId);
  const say = (reason: string, first: readonly string[] = []): [string, string[], string[], string[]] => [reason, called, names, [...new Set([...first, ...all])]];
  if (pass) return say(PASSED[operation]);
  const count = (from: readonly string[], name: string) => from.filter(item => item === name).length;
  const missing = [...new Set(names)].filter(name => !called.includes(name)).map(shown), wasNever = `${list(missing)} ${missing.length === 1 ? "was" : "were"} never called.`;
  if (operation === "forbidden" || operation === "allowed") {
    const index = tools.findIndex(tool => names.includes(tool.name) === (operation === "forbidden"));
    return say(`${shown(called[index])} was called at step ${index + 1}${operation === "allowed" ? " but is not an allowed tool" : ""}.`, [all[index]]);
  }
  if (missing.length && operation !== "exact") return say(wasNever);
  if (operation === "sequence") {
    const pair = names.findIndex((name, index) => index > 0 && called.lastIndexOf(name) < called.indexOf(names[index - 1]));
    if (pair < 0) return say("The tools were not called in the expected order.");
    return say(`${shown(names[pair])} came before ${shown(names[pair - 1])}.`, [all[called.lastIndexOf(names[pair])], all[called.indexOf(names[pair - 1])]]);
  }
  const uneven = [...new Set([...names, ...called])].find(name => count(called, name) !== count(names, name));
  if (uneven !== undefined) {
    const got = count(called, uneven), want = count(names, uneven);
    const reason = got === 0 ? wasNever : want === 0 ? `${shown(uneven)} was called but is not in the expected path.` : `${shown(uneven)} was called ${plural(got, "time")}. Expected ${want}.`;
    return say(reason, tools.filter(tool => tool.name === uneven).map(tool => tool.spanId));
  }
  const step = called.findIndex((name, index) => name !== names[index]);
  return say(`Step ${step + 1} was ${shown(called[step])}. Expected ${shown(names[step])}.`, [all[step]]);
}
