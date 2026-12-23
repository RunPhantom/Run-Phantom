import type { CheckModule, CheckOutcome, LimitRule, Snapshot } from "../protocol";
import { fields, number } from "../validation-primitives";
import { canonical } from "../run-review/canonical";
import { isMasked } from "../tool-response";
import { isToolName } from "../validation-primitives";
import { compareExact, exactNumber, sumExact, toNumber, type ExactNumber } from "./exact-number";
import { boundsLabel, oneOf, parseToolName, plural, refuse, shown } from "./parsing";
import { holdsMask } from "./masks";
import { callsBeyondDoubt, cite, countedOnce, evidenceLoss, toolInventory, type TimedCall, type ToolCall } from "./tool-evidence";

const MEASURES = ["modelCalls", "toolCalls", "sameCalls", "toolTimeTotalMs", "toolTimeSlowestMs"] as const;

function parse(value: Record<string, unknown>): LimitRule {
  fields(value, ["kind", "measure", "tool", "min", "max"], "limit rule");
  const measure = oneOf(value.measure, MEASURES, "measure"), counts = measure === "modelCalls" || measure === "toolCalls" || measure === "sameCalls";
  const rule: LimitRule = { kind: "limit", measure };
  if (Object.hasOwn(value, "tool")) {
    if (measure === "modelCalls") return refuse("A limit on model calls cannot name a tool");
    rule.tool = parseToolName(value.tool);
  }
  if (Object.hasOwn(value, "min")) rule.min = number(value.min, "min", counts);
  if (Object.hasOwn(value, "max")) rule.max = number(value.max, "max", counts);
  if (measure === "sameCalls" && (rule.min !== undefined || !rule.max)) return refuse("A limit on calls with the same input needs a maximum of at least 1 and takes no minimum");
  if (rule.max === undefined && !rule.min) return refuse(rule.min === 0 ? "A minimum of 0 accepts every run" : "A limit needs a minimum or a maximum");
  if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) return refuse("min cannot be above max");
  return rule;
}

interface Measured { value: ExactNumber; sentence: string; spanIds: string[] }

function evaluate(rule: LimitRule, snapshot: Snapshot): CheckOutcome {
  const { kind: _kind, measure: _measure, tool: _tool, ...expected } = rule;
  if (rule.measure === "sameCalls") return { ...evaluateRepeats(rule, rule.max!, snapshot), expected };
  const measured = rule.measure === "modelCalls" ? measureModelCalls(rule, snapshot) : measureTools(rule, snapshot);
  if (typeof measured === "string") return { status: "inconclusive", reason: measured, expected };
  const actual = toNumber(measured.value), outcome = { actual, expected, spanIds: measured.spanIds };
  const against = (limit: number) => compareExact(measured.value, exactNumber(limit));
  if (rule.min !== undefined && against(rule.min) < 0) return { status: "fail", reason: `${measured.sentence} The minimum is ${rule.min}.`, ...outcome };
  if (rule.max !== undefined && against(rule.max) > 0) return { status: "fail", reason: `${measured.sentence} The maximum is ${rule.max}.`, ...outcome };
  return { status: "pass", reason: measured.sentence, ...outcome };
}

interface Repeats { most: ToolCall[]; possible: number; unread: ToolCall | null }
function countRepeats(calls: readonly ToolCall[]): Repeats {
  const groups = new Map<string, ToolCall[]>(), unread = new Map<string, ToolCall[]>(), largest = new Map<string, number>();
  for (const call of calls) {
    // Two masks look the same, whatever they hide.
    const known = evidenceLoss(call.arguments) === null && !holdsMask(call.arguments!.value), into = known ? groups : unread, key = known ? `${call.name}\n${canonical(call.arguments!.value)}` : call.name;
    const group = [...into.get(key) ?? [], call];
    into.set(key, group);
    if (known) largest.set(call.name, Math.max(largest.get(call.name) ?? 0, group.length));
  }
  const most = [...groups.values()].reduce<ToolCall[]>((best, group) => group.length > best.length ? group : best, []);
  let possible = most.length, doubtful: ToolCall | null = null;
  // Every call whose input is unknown may have repeated the most frequent one of its tool.
  for (const [name, lost] of unread) if ((largest.get(name) ?? 0) + lost.length > possible) { possible = (largest.get(name) ?? 0) + lost.length; doubtful = lost[0]; }
  return { most, possible, unread: doubtful };
}
function evaluateRepeats({ tool }: LimitRule, max: number, snapshot: Snapshot): CheckOutcome {
  const inventory = toolInventory(snapshot, tool === undefined ? undefined : [tool]), wanted = (call: ToolCall) => tool === undefined || call.name === tool;
  // Other calls may be missing, but what was recorded stays a fact.
  const recorded = inventory.calls ?? (snapshot.complete && snapshot.toolInventory === "reconciled" ? snapshot.tools.filter(call => isToolName(call.name) && !isMasked(call.name)) : []);
  const calls = recorded.filter(wanted), { most, possible, unread } = countRepeats(calls), repeated = () => `${shown(most[0].name)} was called ${plural(most.length, "time")} with the same input.`;
  if (most.length > max) return { status: "fail", reason: `${repeated()} The maximum is ${max}.`, actual: most.length, spanIds: cite(most) };
  if (inventory.gap !== null) return { status: "inconclusive", reason: inventory.gap };
  if (possible > max && unread) return { status: "inconclusive", reason: `The input of a call to ${shown(unread.name)} was not captured in full, so repeats cannot be counted.`, spanIds: cite([unread]) };
  const subject = tool === undefined ? "No tool was" : `${shown(tool)} was not`;
  if (!calls.length) return { status: "pass", reason: tool === undefined ? "No tool was called." : `${shown(tool)} was never called.`, actual: 0 };
  if (unread) return { status: "pass", reason: `${subject} called more than ${plural(max, "time")} with the same input.` };
  return { status: "pass", reason: most.length > 1 ? repeated() : `${subject} called twice with the same input.`, actual: most.length, spanIds: most.length > 1 ? cite(most) : [] };
}

function measureModelCalls({ max }: LimitRule, { complete, modelCalls, agentCalls }: Snapshot): Measured | string {
  if (!complete) return "The trace has no finished end, so later model calls may be missing.";
  if (modelCalls === undefined || agentCalls === undefined) return "Saved before Run Phantom counted model calls. Run this case once more.";
  if (modelCalls === null || !Number.isSafeInteger(modelCalls) || modelCalls < 0) return "The number of model calls is not available.";
  // A run without a recorded call may still have made some. Calls inside a tool are not those of the agent, but enough of them break a maximum.
  if (modelCalls === 0 || agentCalls === "missing" && !(max !== undefined && modelCalls > max)) return "No model call was recorded for the agent, so the number of calls is not known. Turn on tracing of model calls in the exporter and capture the run again.";
  return { value: exactNumber(modelCalls), sentence: `The model was called ${plural(modelCalls, "time")}.`, spanIds: [] };
}

function measureTools(rule: LimitRule, snapshot: Snapshot): Measured | string {
  const { tool, max } = rule, inventory = toolInventory(snapshot, tool === undefined ? undefined : [tool]);
  if (inventory.gap === null) return measureCalls(rule, inventory.calls);
  // More calls only add to a count or a time, so what was recorded can already be too much.
  const recorded = measureCalls(rule, callsBeyondDoubt(snapshot));
  return max !== undefined && typeof recorded !== "string" && compareExact(recorded.value, exactNumber(max)) > 0 ? recorded : inventory.gap;
}
function measureCalls({ measure, tool }: LimitRule, every: readonly TimedCall[]): Measured | string {
  const calls = tool === undefined ? every : every.filter(call => call.name === tool);
  const spanIds = cite(calls), name = tool === undefined ? undefined : shown(tool);
  if (measure === "toolCalls") {
    return { value: exactNumber(calls.length), sentence: `${name === undefined ? "Tools were" : `${name} was`} called ${plural(calls.length, "time")}.`, spanIds };
  }
  if (!calls.length && name !== undefined) return `${name} was never called, so it has no time to compare.`;
  if (measure === "toolTimeTotalMs") {
    const value = sumExact(calls.map(duration));
    return { value, sentence: `${name === undefined ? "Tool calls" : `Calls to ${name}`} took ${toNumber(value)} ms in total.`, spanIds };
  }
  if (!calls.length) return { value: exactNumber(0), sentence: "No tool was called.", spanIds };
  let slowest = calls[0];
  for (const call of calls) if (compareExact(duration(call), duration(slowest)) > 0) slowest = call;
  return { value: duration(slowest), sentence: `The slowest ${name ?? "tool"} call took ${toNumber(duration(slowest))} ms.`, spanIds: [slowest.spanId] };
}
function duration({ startedAt, endedAt }: TimedCall): ExactNumber {
  const start = exactNumber(startedAt);
  return sumExact([exactNumber(endedAt), { units: -start.units, scale: start.scale }]);
}

function label({ measure, tool, min, max }: LimitRule): string {
  const subject = { modelCalls: "Model calls", toolCalls: tool ? `${tool} calls` : "Tool calls", sameCalls: `${tool ? `${tool} calls` : "Calls"} with the same input`, toolTimeTotalMs: tool ? `Total ${tool} time` : "Total tool time", toolTimeSlowestMs: `Slowest ${tool ?? "tool"} call` }[measure];
  return `${subject}: ${boundsLabel({ min, max })}${measure === "toolTimeTotalMs" || measure === "toolTimeSlowestMs" ? " ms" : ""}`;
}

const bound = { type: "number", minimum: 0, description: "Counts need a whole number. At least one bound is required." };
export const limitCheck: CheckModule<LimitRule> = {
  kind: "limit", version: "limit:2", parse, evaluate: countedOnce(evaluate), label,
  schema: { type: "object", required: ["kind", "measure"], additionalProperties: false, properties: {
    kind: { const: "limit" }, measure: { enum: MEASURES, description: "Counts and times include calls that ended in an error. A time limit on a tool that never ran is inconclusive. sameCalls is the most calls of one tool with the same input, takes only max, and finds an agent that loops." },
    tool: { type: "string", minLength: 1, maxLength: 128, description: "Not for modelCalls. Leave out to measure every tool." }, min: bound, max: bound,
  } },
};
