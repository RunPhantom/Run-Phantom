import type { CheckModule, CheckOutcome, LimitRule, Snapshot } from "../protocol";
import { fields, number } from "../validation-primitives";
import { compareExact, exactNumber, sumExact, toNumber, type ExactNumber } from "./exact-number";
import { boundsLabel, oneOf, parseToolName, plural, refuse, shown } from "./parsing";
import { callsBeyondDoubt, cite, countedOnce, toolInventory, type TimedCall } from "./tool-evidence";

const MEASURES = ["modelCalls", "toolCalls", "toolTimeTotalMs", "toolTimeSlowestMs"] as const;

function parse(value: Record<string, unknown>): LimitRule {
  fields(value, ["kind", "measure", "tool", "min", "max"], "limit rule");
  const measure = oneOf(value.measure, MEASURES, "measure"), counts = measure === "modelCalls" || measure === "toolCalls";
  const rule: LimitRule = { kind: "limit", measure };
  if (Object.hasOwn(value, "tool")) {
    if (measure === "modelCalls") return refuse("A limit on model calls cannot name a tool");
    rule.tool = parseToolName(value.tool);
  }
  if (Object.hasOwn(value, "min")) rule.min = number(value.min, "min", counts);
  if (Object.hasOwn(value, "max")) rule.max = number(value.max, "max", counts);
  if (rule.max === undefined && !rule.min) return refuse(rule.min === 0 ? "A minimum of 0 accepts every run" : "A limit needs a minimum or a maximum");
  if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) return refuse("min cannot be above max");
  return rule;
}

interface Measured { value: ExactNumber; sentence: string; spanIds: string[] }

function evaluate(rule: LimitRule, snapshot: Snapshot): CheckOutcome {
  const { kind: _kind, measure: _measure, tool: _tool, ...expected } = rule;
  const { repeatedModelCalls: repeats = 0, ...once } = snapshot;
  if (rule.measure === "modelCalls" && repeats && snapshot.modelCalls) {
    const [most, least] = [snapshot.modelCalls, snapshot.modelCalls - repeats].map(modelCalls => evaluate(rule, { ...once, modelCalls }));
    // Too many with every record and too few without the repeated ones is no failure that both readings share.
    const agreed = most.status === least.status && !(most.status === "fail" && rule.min !== undefined && rule.max !== undefined && snapshot.modelCalls > rule.max && snapshot.modelCalls - repeats < rule.min);
    return agreed ? most : { status: "inconclusive", reason: "Two records of a model call carry the same response ID at the same time, so they may describe one call or two.", expected };
  }
  const measured = rule.measure === "modelCalls" ? measureModelCalls(rule, snapshot) : measureTools(rule, snapshot);
  if (typeof measured === "string") return { status: "inconclusive", reason: measured, expected };
  const actual = toNumber(measured.value), outcome = { actual, expected, spanIds: measured.spanIds };
  const against = (limit: number) => compareExact(measured.value, exactNumber(limit));
  if (rule.min !== undefined && against(rule.min) < 0) return { status: "fail", reason: `${measured.sentence} The minimum is ${rule.min}.`, ...outcome };
  if (rule.max !== undefined && against(rule.max) > 0) return { status: "fail", reason: `${measured.sentence} The maximum is ${rule.max}.`, ...outcome };
  return { status: "pass", reason: measured.sentence, ...outcome };
}

function measureModelCalls({ max }: LimitRule, { complete, modelCalls, agentCalls, otherAgentAsked }: Snapshot): Measured | string {
  if (!complete) return "The trace has no finished end, so later model calls may be missing.";
  // Recorded calls stay a fact, so enough of them break a maximum even in a run that nobody checked for missing ones.
  if (modelCalls === undefined || agentCalls === undefined && !(modelCalls !== null && max !== undefined && modelCalls > max)) return "Saved before Run Phantom counted model calls. Run this case once more.";
  if (modelCalls === null || !Number.isSafeInteger(modelCalls) || modelCalls < 0) return "The number of model calls is not available.";
  // A run without a recorded call may still have made some. Calls inside a tool are not those of the agent, but enough of them break a maximum.
  if (modelCalls === 0 || agentCalls === "missing" && !(max !== undefined && modelCalls > max)) return otherAgentAsked ? "Model calls were recorded only for an agent with another name, so the number of calls of this agent is not known. Trace the model calls of the main agent as well, or give both agent steps one name if they are the same agent."
    : "No model call was recorded for the agent, so the number of calls is not known. Turn on tracing of model calls in the exporter and capture the run again.";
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
  const subject = { modelCalls: "Model calls", toolCalls: tool ? `${tool} calls` : "Tool calls", toolTimeTotalMs: tool ? `Total ${tool} time` : "Total tool time", toolTimeSlowestMs: `Slowest ${tool ?? "tool"} call` }[measure];
  return `${subject}: ${boundsLabel({ min, max })}${measure === "toolTimeTotalMs" || measure === "toolTimeSlowestMs" ? " ms" : ""}`;
}

const bound = { type: "number", minimum: 0, description: "Counts need a whole number. At least one bound is required." };
export const limitCheck: CheckModule<LimitRule> = {
  kind: "limit", version: "limit:2", parse, evaluate: countedOnce(evaluate), label,
  schema: { type: "object", required: ["kind", "measure"], additionalProperties: false, properties: {
    kind: { const: "limit" }, measure: { enum: MEASURES, description: "Counts and times include calls that ended in an error. A time limit on a tool that never ran is inconclusive." },
    tool: { type: "string", minLength: 1, maxLength: 128, description: "Only for the three tool measures. Leave out to measure every tool." }, min: bound, max: bound,
  } },
};
