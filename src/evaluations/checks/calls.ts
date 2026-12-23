import type { CallExpectation, CallsRule, CheckModule, CheckOutcome, Snapshot } from "../protocol";
import { array, expectation, fields, object } from "../validation-primitives";
import { inNamespace } from "../tool-matching";
import { EVERY_ENTRY, firstDifference, ignoreTree, type Difference } from "./json-difference";
import { holdsMask } from "./masks";
import { maximumPairing } from "./pairing";
import { oneOf, parsePath, parseToolName, plural, refuse, shown } from "./parsing";
import { callsBeyondDoubt, cite, countedOnce, evidenceLoss, isAfter, toolInventory, type TimedCall } from "./tool-evidence";

/** A run keeps at most 16 KiB of tool input, so longer arguments could never match one. Ignored paths count towards the same total. */
export const CALLS_LIMITS = { MAX_CALLS: 20, MAX_IGNORED: 20, MAX_ARGUMENT_CHARACTERS: 16 * 1024 } as const;

function parse(value: Record<string, unknown>): CallsRule {
  fields(value, ["kind", "order", "extra", "calls"], "tool path rule");
  let characters = 0;
  const calls = array(value.calls, "Expected calls", CALLS_LIMITS.MAX_CALLS, 1).map((item): CallExpectation => {
    const call = object(item, "expected call");
    fields(call, ["name", "args"], "expected call");
    const name = parseToolName(call.name);
    if (!Object.hasOwn(call, "args")) return { name };
    const args = object(call.args, "expected arguments");
    fields(args, ["match", "value", "ignore"], "expected arguments");
    if (!Object.hasOwn(args, "value")) return refuse("Expected arguments need a value");
    expectation(args.value);
    const ignore = Object.hasOwn(args, "ignore") ? array(args.ignore, "Ignored paths", CALLS_LIMITS.MAX_IGNORED).map(path => parsePath(path, "Ignored path", false)) : [];
    for (const part of [args.value, ...ignore]) characters += JSON.stringify(part).length;
    if (characters > CALLS_LIMITS.MAX_ARGUMENT_CHARACTERS) return refuse(`Expected arguments and ignored paths can have at most ${CALLS_LIMITS.MAX_ARGUMENT_CHARACTERS} characters in total`);
    return { name, args: { match: oneOf(args.match, ["exact", "partial"], "match"), value: args.value, ...(ignore.length ? { ignore } : {}) } };
  });
  return { kind: "calls", order: oneOf(value.order, ["same", "any"], "order"), extra: oneOf(value.extra, ["forbid", "allow"], "extra"), calls };
}

/** Before this version, `*` in an ignored path matched nothing in a list. */
export const CALLS_WITH_ENTRIES_VERSION = "calls:3";

type Fit = "yes" | "no" | "unknown";
/** How one expected call and one real call compare. `difference` is set when only the arguments disagree. */
interface Edge { fit: Fit; difference?: Difference }

function compareCalls(expected: readonly CallExpectation[], calls: readonly TimedCall[]): Edge[][] {
  const readable = calls.map(call => evidenceLoss(call.arguments) === null);
  return expected.map(({ name, args }) => {
    const ignore = ignoreTree(args?.ignore ?? []);
    return calls.map((call, index): Edge => {
      if (call.name !== name) return { fit: "no" };
      if (!args) return { fit: "yes" };
      if (!readable[index]) return { fit: "unknown" };
      const difference = firstDifference(call.arguments?.value, args.value, args.match, ignore);
      if (difference) return holdsMask(difference.actual) ? { fit: "unknown" } : { fit: "no", difference };
      // Two masks look the same, whatever they hide.
      return holdsMask(call.arguments?.value, ignore) ? { fit: "unknown" } : { fit: "yes" };
    });
  });
}

/** A recorded call that no expected path has room for, whatever else ran. */
function unexpectedCall(expected: readonly CallExpectation[], recorded: readonly TimedCall[]): Pick<CheckOutcome, "reason" | "spanIds"> & Partial<Pick<CheckOutcome, "actual" | "expected">> | null {
  // A server can put its namespace before the declared name, and then nobody can say which tool that call was.
  const calls = recorded.filter(call => !expected.some(({ name }) => name !== call.name && inNamespace(name, call.name)));
  for (const { name } of calls) {
    const same = calls.filter(call => call.name === name), want = expected.filter(other => other.name === name).length;
    if (same.length > want) return { actual: calls.map(call => call.name), spanIds: cite(same),
      reason: want ? `${shown(name)} was called ${plural(same.length, "time")}. Expected ${want}.` : `${shown(name)} was called but is not in the expected path.` };
  }
  const edges = compareCalls(expected, calls), pairs = maximumPairing(expected.length, calls.length, (left, right) => edges[left][right].fit !== "no");
  const spare = calls.findIndex((_, index) => !pairs.includes(index)), difference = spare < 0 ? undefined : edges.find((row, index) => pairs[index] < 0 && row[spare].difference)?.[spare].difference;
  return difference ? explainArguments(calls, calls[spare], difference) : null;
}

function evaluate(rule: CallsRule, snapshot: Snapshot): CheckOutcome {
  const expected = rule.calls.map(call => call.name), everyCall = toolInventory(snapshot);
  // Without extra calls every tool matters. Either way, no expected tool may have run unseen.
  const inventory = rule.extra === "forbid" && everyCall.gap !== null ? everyCall : toolInventory(snapshot, expected);
  const unexpected = inventory.gap !== null && rule.extra === "forbid" ? unexpectedCall(rule.calls, callsBeyondDoubt(snapshot)) : null;
  if (unexpected) return { status: "fail", expected, ...unexpected };
  if (inventory.gap !== null) return { status: "inconclusive", reason: inventory.gap, expected };
  const calls = inventory.calls, edges = compareCalls(rule.calls, calls);
  const actual = calls.map(call => call.name);
  const report = (status: CheckOutcome["status"], reason: string, spanIds: string[]): CheckOutcome => ({ status, reason, actual, expected, spanIds });
  const pass = (used: readonly number[]) => report("pass", `The run used the expected tool path of ${plural(expected.length, "call")}.`, cite(used.map(index => calls[index])));

  // A pairing that treats unknown arguments as a match is the best this run could do. If it falls short, no reading passes.
  const possible = maximumPairing(expected.length, calls.length, (left, right) => edges[left][right].fit !== "no");
  const forbidExtra = rule.extra === "forbid";
  if (possible.includes(-1) || forbidExtra && calls.length !== expected.length) return { ...report("fail", "", []), ...explainPairing(rule, calls, edges, possible) };

  if (rule.order === "any") {
    const certain = maximumPairing(expected.length, calls.length, (left, right) => edges[left][right].fit === "yes");
    return certain.includes(-1) ? unreadable(possible) : pass(certain);
  }
  const chain = certainChain(calls, edges);
  if (chain) return pass(chain);
  const relevant = forbidExtra ? calls : calls.filter((_, index) => edges.some(row => row[index].fit !== "no"));
  const unclear = relevant.findIndex((call, index) => index > 0 && !isAfter(call, relevant[index - 1]));
  if (unclear > 0) {
    const pair = relevant.slice(unclear - 1, unclear + 1);
    return report("inconclusive", `${pair.map(call => callName(calls, call)).join(" and ")} overlap, so their order is unclear.`, pair.map(call => call.spanId));
  }
  const reachable = earliestPath(edges);
  if (reachable.length === expected.length) return unreadable(reachable);
  return { ...report("fail", "", []), ...explainOrder(rule, calls, edges, reachable) };

  function unreadable(pairs: readonly number[]): CheckOutcome {
    const row = pairs.findIndex((index, position) => edges[position][index].fit === "unknown"), call = calls[pairs[row]];
    return report("inconclusive", `The arguments of ${callName(calls, call)} ${evidenceLoss(call.arguments) ?? "were masked"}, so this path cannot be confirmed.`, [call.spanId]);
  }
}

/**
 * Finds calls that match for certain and clearly follow each other. Ending as early as possible leaves the most room for
 * the next one. Of calls with the same end, the first to start is best: if it took time, another call may start at that
 * moment. The calls are sorted by start, so a later call with the same end must not replace it.
 */
function certainChain(calls: readonly TimedCall[], edges: readonly Edge[][]): number[] | null {
  const chain: number[] = [];
  for (const row of edges) {
    const previous = chain.length ? calls[chain[chain.length - 1]] : null;
    let best = -1;
    calls.forEach((call, index) => {
      if (row[index].fit !== "yes" || previous && !isAfter(call, previous)) return;
      if (best < 0 || call.endedAt < calls[best].endedAt) best = index;
    });
    if (best < 0) return null;
    chain.push(best);
  }
  return chain;
}
/** With a known order, taking the earliest possible match each time gets as far as any choice can. */
function earliestPath(edges: readonly Edge[][]): number[] {
  const path: number[] = [];
  let from = 0;
  for (const row of edges) {
    const next = row.findIndex((edge, index) => index >= from && edge.fit !== "no");
    if (next < 0) break;
    path.push(next);
    from = next + 1;
  }
  return path;
}

type Explanation = Pick<CheckOutcome, "reason" | "spanIds"> & Partial<Pick<CheckOutcome, "actual" | "expected">>;

function callName(calls: readonly TimedCall[], call: TimedCall): string {
  return `${shown(call.name)} call ${calls.filter(other => other.name === call.name).indexOf(call) + 1}`;
}
/** The differing values go to `actual` and `expected`. The reason names only paths from the rule. */
function explainArguments(calls: readonly TimedCall[], call: TimedCall, { path, problem, actual, expected }: Difference): Explanation {
  const subject = path === "" ? "the arguments" : `argument ${shown(path)}`, plain = path === "";
  const what = { missing: "is missing", unexpected: `${plain ? "have" : "has"} a field that was not expected`, different: `${plain ? "are" : "is"} different`, length: `${plain ? "have" : "has"} a different number of entries` }[problem];
  return { reason: `${callName(calls, call)}: ${subject} ${what}.`, spanIds: [call.spanId], actual, expected };
}
function explainPairing(rule: CallsRule, calls: readonly TimedCall[], edges: readonly Edge[][], pairs: readonly number[]): Explanation {
  const spare = calls.map((_, index) => index).filter(index => !pairs.includes(index));
  const unmet: string[] = [];
  for (const [row, partner] of pairs.entries()) {
    if (partner >= 0) continue;
    const { name } = rule.calls[row];
    const near = spare.find(index => calls[index].name === name), difference = near === undefined ? undefined : edges[row][near].difference;
    if (near !== undefined && difference) return explainArguments(calls, calls[near], difference);
    unmet.push(name);
  }
  const count = (names: readonly string[], name: string) => names.filter(other => other === name).length;
  const expected = rule.calls.map(call => call.name), actual = calls.map(call => call.name), extra = rule.extra === "forbid" ? spare : [];
  const sentences = new Set<string>();
  for (const name of [...unmet, ...extra.map(index => calls[index].name)]) {
    const [got, want] = [count(actual, name), count(expected, name)];
    sentences.add(got === 0 ? `${shown(name)} was never called.` : want === 0 ? `${shown(name)} was called but is not in the expected path.` : `${shown(name)} was called ${plural(got, "time")}. Expected ${want}.`);
  }
  return { reason: [...sentences].slice(0, 3).join(" "), spanIds: cite(extra.map(index => calls[index])) };
}
function explainOrder(rule: CallsRule, calls: readonly TimedCall[], edges: readonly Edge[][], reached: readonly number[]): Explanation {
  if (rule.extra === "allow") {
    const { name, args } = rule.calls[reached.length];
    return { reason: `${shown(name)} was not called ${args ? "with the expected arguments " : ""}after ${shown(rule.calls[reached.length - 1].name)}.`, spanIds: cite(calls.filter(call => call.name === name)) };
  }
  const step = edges.findIndex((row, index) => row[index].fit === "no"), { difference } = edges[step][step];
  if (difference) return explainArguments(calls, calls[step], difference);
  return { reason: `Step ${step + 1} was ${shown(calls[step].name)}. Expected ${shown(rule.calls[step].name)}.`, spanIds: [calls[step].spanId] };
}

function label({ order, extra, calls }: CallsRule): string {
  const names = calls.map(({ name, args }) => {
    if (!args) return name;
    return `${name} (${args.match === "exact" ? "all" : "some"} arguments${args.ignore ? `, ignoring ${args.ignore.join(", ")}` : ""})`;
  });
  return `Tool path in ${order === "same" ? "the same" : "any"} order, ${extra === "forbid" ? "no other calls" : "other calls allowed"}: ${names.join(", ")}`;
}

export const callsCheck: CheckModule<CallsRule> = {
  kind: "calls", version: "calls:2", parse,
  // A damaged saved rule still needs a version, so that its result can say what is wrong.
  versionOf: ({ calls }) => Array.isArray(calls) && calls.some(call => call?.args?.ignore?.some(path => path.split(".").includes(EVERY_ENTRY))) ? CALLS_WITH_ENTRIES_VERSION : "calls:2",
  evaluate: countedOnce(evaluate), label,
  schema: { type: "object", required: ["kind", "order", "extra", "calls"], additionalProperties: false, properties: {
    kind: { const: "calls" }, order: { enum: ["same", "any"], description: "same compares the order. any pairs each expected call with its own real call." },
    extra: { enum: ["forbid", "allow"], description: "allow tolerates calls that are not listed." },
    calls: { type: "array", minItems: 1, maxItems: CALLS_LIMITS.MAX_CALLS, description: "Calls that ended in an error count too.", items: { type: "object", required: ["name"], additionalProperties: false, properties: {
      name: { type: "string", minLength: 1, maxLength: 128 },
      args: { type: "object", required: ["match", "value"], additionalProperties: false, properties: {
        match: { enum: ["exact", "partial"], description: "partial allows extra object properties. Lists must match in full." }, value: {},
        ignore: { type: "array", maxItems: CALLS_LIMITS.MAX_IGNORED, items: { type: "string", minLength: 1, maxLength: 1024 }, description: "Dot paths removed from both sides before comparing. In a list, * means every entry, as in items.*.id." },
      } },
    } } },
  } },
};
