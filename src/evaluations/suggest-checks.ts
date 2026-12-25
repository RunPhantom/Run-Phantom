import { toolInventory, evidenceLoss, type TimedCall } from "./checks/tool-evidence";
import { callOutcome } from "./checks/call-outcome";
import { limitCheck } from "./checks/limit";
import { plural, shown } from "./checks/parsing";
import { EVALUATION_LIMITS as L, type Rule, type Snapshot } from "./protocol";
import { subjectOf } from "./call-subject";
import { countAttempts } from "./tool-policy";
import { parseRule } from "./validation";

/** `selected` marks checks that describe what went wrong. The others are only worth offering. */
export interface CheckSuggestion { rule: Rule; selected: boolean; why: string }

const MAX_VALUES = 2, MAX_PAIRS = 2, MAX_PLAIN_TOOLS = 3, ALLOWANCE = 1.2, LOOP = 3;
const names = (calls: readonly TimedCall[]) => [...new Set(calls.map(call => call.name))];
const uses = (calls: readonly TimedCall[], name: string) => calls.filter(call => call.name === name).length;

interface Repeat { name: string; input: unknown; times: number }
function repeats(calls: readonly TimedCall[]): Repeat[] {
  const groups = new Map<string, TimedCall[]>();
  for (const call of calls) {
    if (evidenceLoss(call.arguments) !== null) continue;
    const key = JSON.stringify([call.name, call.arguments!.value]);
    groups.set(key, [...groups.get(key) ?? [], call]);
  }
  return [...groups.values()].filter(group => group.length > 1).map(group => ({ name: group[0].name, input: group[0].arguments!.value, times: group.length }));
}
type CountRule = Extract<Rule, { kind: "toolCount" | "limit" }>;
const statusOf = (rule: CountRule, snapshot: Snapshot) => (rule.kind === "toolCount" ? countAttempts(rule, snapshot) : limitCheck.evaluate(rule, snapshot)).status;
/** From the strictest to the loosest that this run still breaks. */
function repeatLimits({ name, input, times }: Repeat, calls: readonly TimedCall[]): CountRule[] {
  const groupBy = subjectOf(input, calls.filter(call => call.name === name).map(call => call.arguments?.value));
  return [...groupBy === null ? [] : [{ kind: "toolCount" as const, name, groupBy, max: 1 }],
    ...Array.from({ length: times - 1 }, (_, index) => ({ kind: "limit" as const, measure: "sameCalls" as const, tool: name, max: index + 1 }))];
}

/** Amounts, order numbers and other figures that the good reply states and this one does not. */
function missingFigures(good: string, reply: string): string[] {
  const found = good.match(/[$€£]\s?\d[\d,]*(?:\.\d+)?|(?<![\w.])\d[\d,]*(?:\.\d+)?%?(?![\w])/gu) ?? [];
  return [...new Set(found.map(item => item.replace(/,$/, "")))].filter(item => item.length > 1 && !reply.includes(item)).slice(0, MAX_VALUES);
}

/** Proposes checks from a run, and from a good run with the same input when there is one. Never proposes a check that cannot be saved. */
export function suggestChecks(run: Snapshot, good: Snapshot | null = null, linkedTool: string | null = null): CheckSuggestion[] {
  const found: CheckSuggestion[] = [];
  const add = (rule: Rule, selected: boolean, why: string) => {
    let parsed: Rule;
    try { parsed = parseRule(rule); } catch { return; }
    const key = JSON.stringify(parsed);
    if (!found.some(item => JSON.stringify(item.rule) === key)) found.push({ rule: parsed, selected, why });
  };
  // Steps that may repeat another one are no reason to suggest a limit.
  const certain = (snapshot: Snapshot) => toolInventory(snapshot).calls?.filter(call => !call.sameCallAs) ?? null;
  const calls = certain(run), goodCalls = good && certain(good);
  /** Tools that a chosen check wants called less often, or without an error. An agent that never calls them would pass such a check. */
  const blamed = new Set<string>();

  if (calls) {
    const covered = new Set<string>();
    for (const repeat of repeats(calls)) {
      const { name, times } = repeat;
      if (goodCalls && repeats(goodCalls).some(item => item.name === name && item.times >= times)) continue;
      const limits = repeatLimits(repeat, calls), limit = !good ? limits[0] : limits.find(rule => statusOf(rule, good) === "pass") ?? limits.find(rule => statusOf(rule, good) !== "fail");
      if (!limit) continue;
      covered.add(name); blamed.add(name);
      add(limit, true, `This run called ${shown(name)} ${plural(times, "time")} with the same input.`);
    }
    if (repeats(calls).some(({ times }) => times >= LOOP)) add({ kind: "limit", measure: "sameCalls", max: 2 }, false, "This finds a loop with any tool.");
    for (const name of goodCalls ? names(calls) : []) {
      const [here, there] = [uses(calls, name), uses(goodCalls!, name)];
      if (!there || here <= there || covered.has(name)) continue;
      blamed.add(name);
      add({ kind: "toolCount", name, groupBy: "", max: there }, true, `The good run called ${shown(name)} ${plural(there, "time")}. This run called it ${here}.`);
    }
  }

  const failedSteps = run.metrics.errorSpans;
  if (failedSteps) {
    const failed = run.tools.filter(tool => tool.error), list = [...new Set(failed.map(tool => tool.name))].slice(0, 3).map(shown).join(", ");
    const tolerated = good?.metrics.errorSpans ?? 0, why = list ? `${list} failed in this run.` : `${plural(failedSteps, "step")} failed in this run.`;
    // A good run that needed second tries as well would fail a stricter check.
    if (tolerated < failedSteps) add({ kind: "errors", max: tolerated }, true, why);
    else add({ kind: "errors", max: 0 }, false, why);
    for (const { name } of failed) blamed.add(name);
    const recovered = calls && failed.length === failedSteps && failed.every(tool => calls.some(call => call.name === tool.name && !call.error && call.startedAt > (tool.startedAt ?? Infinity)));
    if (recovered) add({ kind: "errors", max: failedSteps }, false, `${list} failed and then worked. Use this instead to allow it.`);
  }
  const goodOutcomes = goodCalls?.map(call => ({ name: call.name, state: callOutcome(call, good!).state })) ?? null;
  const worksInGood = (name: string) => !goodOutcomes || goodOutcomes.some(item => item.name === name && item.state === "worked");
  const outcomes = (calls ?? []).map(call => ({ call, outcome: callOutcome(call, run) }));
  // A tool that failed and then worked did what it was asked for.
  const broken = [...new Set(outcomes.filter(({ outcome }) => outcome.state === "failed").map(({ call }) => call.name))].filter(name => outcomes.every(({ call, outcome }) => call.name !== name || outcome.state === "failed"));
  for (const name of broken.slice(0, MAX_PLAIN_TOOLS)) {
    const marked = run.tools.some(tool => tool.name === name && tool.error);
    add({ kind: "calls", order: "any", extra: "allow", calls: [{ name, succeeded: true }] }, !marked && worksInGood(name), marked ? `${shown(name)} failed. This allows a retry that works.` : `${shown(name)} returned an error, although its step did not fail.`);
  }
  for (const name of [...blamed].filter(name => outcomes.some(({ call }) => call.name === name) && (!goodCalls || uses(goodCalls, name))).slice(0, MAX_PLAIN_TOOLS)) {
    // A result that does not say whether the call worked would leave a check on it undecided in every good run as well.
    const worked = outcomes.some(({ call, outcome }) => call.name === name && outcome.state === "worked") && worksInGood(name);
    add(worked ? { kind: "calls", order: "any", extra: "allow", calls: [{ name, succeeded: true }] } : { kind: "tools", operation: "required", names: [name] }, true, `Without this, an agent that never calls ${shown(name)} would pass.`);
  }

  if (calls && goodCalls) {
    const missing = names(goodCalls).filter(name => !uses(calls, name));
    if (missing.length) add({ kind: "tools", operation: "required", names: missing.slice(0, 20) }, true, "The good run called this and this run did not.");
    const first = (from: readonly TimedCall[], name: string) => from.findIndex(call => call.name === name);
    const order = names(goodCalls).filter(name => uses(calls, name));
    let pairs = 0;
    for (let index = 1; index < order.length && pairs < MAX_PAIRS; index++) {
      const [before, after] = [order[index - 1], order[index]];
      if (first(calls, after) > first(calls, before)) continue;
      pairs++;
      add({ kind: "tools", operation: "sequence", names: [before, after] }, true, `The good run called ${shown(before)} first.`);
    }
  }

  // Limits alone would pass a run that does nothing at all.
  const chosen = found.filter(item => item.selected), shared = goodCalls && calls ? names(goodCalls).filter(name => uses(calls, name)) : [];
  if (shared.length && chosen.length && !chosen.some(({ rule }) => rule.kind === "calls" || rule.kind === "tools")) add({ kind: "tools", operation: "required", names: shared.slice(0, 20) }, true, "Both runs called this. Without it, a run that does nothing would pass.");

  if (good?.output.complete && good.output.value !== null) {
    for (const value of missingFigures(good.output.value, run.output.value ?? "")) add({ kind: "output", operation: "contains", value }, false, "The good run's response says this.");
  }
  for (const [metric, label] of good ? [["totalTokens", "tokens"], ["durationMs", "ms"], ["toolCalls", "tool calls"]] as const : []) {
    const [here, there] = [run.metrics[metric], good!.metrics[metric]];
    if (here !== null && there && here > there * ALLOWANCE) {
      add({ kind: "budget", metric, max: Math.ceil(there * ALLOWANCE) }, false, `The good run used ${Math.round(there).toLocaleString("en-US")} ${label}. This run used ${Math.round(here).toLocaleString("en-US")}.`);
    }
  }

  if (linkedTool !== null) add({ kind: "tools", operation: "required", names: [linkedTool] }, !found.some(item => item.selected), `You opened this from ${shown(linkedTool)}.`);
  if (!found.length) {
    for (const name of calls ? names(calls).slice(0, MAX_PLAIN_TOOLS) : []) add({ kind: "tools", operation: "required", names: [name] }, false, "This run called it.");
    add({ kind: "errors", max: 0 }, false, "No step may fail.");
  }
  return found.slice(0, L.MAX_RULES * 2);
}
