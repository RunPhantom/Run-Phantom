import type { CheckModule, CheckOutcome, LimitRule, Snapshot } from "../protocol";
import { fields, number } from "../validation-primitives";
import { canonical } from "../run-review/canonical";
import { isMasked } from "../tool-response";
import { isToolName } from "../validation-primitives";
import { compareExact, exactNumber, sumExact, toNumber, type ExactNumber } from "./exact-number";
import { boundsLabel, oneOf, parseToolName, plural, refuse, shown } from "./parsing";
import { holdsMask } from "./masks";
import { callsBeyondDoubt, cite, countedOnce, evidenceLoss, toolInventory, type TimedCall } from "./tool-evidence";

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

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const LANGCHAIN_FIELDS = ["input_str", "inputs", "tags", "metadata", "kwargs"];
/** Some tracers wrap the input in facts about this one call, such as its ID and step number, so no two would ever be the same. */
function ownInput(value: unknown): unknown {
  if (!isObject(value)) return value;
  if (typeof value.input_str === "string" && Object.keys(value).length === LANGCHAIN_FIELDS.length && LANGCHAIN_FIELDS.every(key => Object.hasOwn(value, key))) return value.inputs ?? value.input_str;
  const { _meta, ...rest } = value;
  return _meta === undefined ? value : rest;
}
const CALL_ID = /^(?:(?:lc_)?tool_?)?call_?id$|^tool_?use_?id$/i, CUT = /[[<(][^\])>]{0,40}\btruncated\b[^\])>]{0,40}[\])>]/i;
/** Two inputs that look the same prove a repeat only if nothing in them was hidden or cut. */
function isDoubtful(value: unknown): boolean {
  if (typeof value === "string") return CUT.test(value) || holdsMask(value);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => !Array.isArray(value) && (CALL_ID.test(key) || holdsMask(key)) || isDoubtful(item));
}

interface RepeatedStep { call: TimedCall; key: string | null; loss: string }
/** One call can have two steps: they share its ID, or one lies inside the other with the same input. */
function mayBeOneCall(a: RepeatedStep, b: RepeatedStep): boolean {
  if (a.call.name !== b.call.name) return false;
  if ((a.call.sameCallAs ?? a.call.spanId) === (b.call.sameCallAs ?? b.call.spanId)) return true;
  const inside = (inner: TimedCall, outer: TimedCall) => inner.startedAt >= outer.startedAt && inner.endedAt <= outer.endedAt && (outer.endedAt > outer.startedAt || inner.startedAt === outer.startedAt);
  return a.key !== null && a.key === b.key && (inside(a.call, b.call) || inside(b.call, a.call));
}
interface Repeats { certain: TimedCall[]; steps: TimedCall[]; possible: number; unread: RepeatedStep | null }
function countRepeats(calls: readonly TimedCall[]): Repeats {
  const steps = calls.map((call): RepeatedStep => {
    const loss = evidenceLoss(call.arguments), input = loss === null ? ownInput(call.arguments!.value) : null;
    return loss !== null ? { call, key: null, loss } : isDoubtful(input) ? { call, key: null, loss: "hold a hidden or shortened value" } : { call, key: `${call.name}\n${canonical(input)}`, loss: "" };
  });
  // Every step stands for a call of its own at most, and every cluster for one call at least.
  const clusters: RepeatedStep[][] = [];
  for (const step of steps) {
    const joined = clusters.filter(cluster => cluster.some(other => mayBeOneCall(other, step)));
    for (const cluster of joined) clusters.splice(clusters.indexOf(cluster), 1);
    clusters.push([...joined.flat(), step]);
  }
  const certain = new Map<string, TimedCall[]>(), every = new Map<string, TimedCall[]>();
  const add = (into: Map<string, TimedCall[]>, key: string, call: TimedCall) => into.set(key, [...into.get(key) ?? [], call]);
  for (const cluster of clusters) {
    const known = cluster.filter(({ key }) => key !== null);
    if (new Set(known.map(({ key }) => key)).size === 1) add(certain, known[0].key!, known[0].call);
  }
  for (const { key, call } of steps) if (key !== null) add(every, key, call);
  const largest = (from: Map<string, TimedCall[]>, name?: string) => [...from.values()].reduce<TimedCall[]>((best, group) => (name === undefined || group[0].name === name) && group.length > best.length ? group : best, []);
  const most = largest(every);
  let possible = most.length, unread: RepeatedStep | null = null;
  // Every call whose input is unknown may have repeated the most frequent one of its tool.
  for (const step of steps) {
    if (step.key !== null) continue;
    const count = largest(every, step.call.name).length + steps.filter(other => other.key === null && other.call.name === step.call.name).length;
    if (count > possible) { possible = count; unread = step; }
  }
  return { certain: largest(certain), steps: most, possible, unread };
}
/** Other calls may be missing, but a recorded step with a clear name and time stays a fact. */
function recordedCalls(snapshot: Snapshot): TimedCall[] {
  if (!snapshot.complete || snapshot.toolInventory !== "reconciled" || new Set(snapshot.tools.map(({ spanId }) => spanId)).size !== snapshot.tools.length) return [];
  return snapshot.tools.filter((call): call is TimedCall => isToolName(call.name) && !isMasked(call.name) && call.startedAt !== null && call.endedAt !== null && call.endedAt >= call.startedAt);
}
function evaluateRepeats({ tool, max = 1 }: LimitRule, snapshot: Snapshot): CheckOutcome {
  const inventory = toolInventory(snapshot, tool === undefined ? undefined : [tool]), expected = { max };
  const calls = (inventory.calls ?? recordedCalls(snapshot)).filter(call => tool === undefined || call.name === tool), { certain, steps, possible, unread } = countRepeats(calls);
  const repeated = (group: readonly TimedCall[]) => `${shown(group[0].name)} was called ${plural(group.length, "time")} with the same input.`;
  if (certain.length > max) return { status: "fail", reason: `${repeated(certain)} The maximum is ${max}.`, actual: certain.length, expected, spanIds: cite(certain) };
  if (inventory.gap !== null) return { status: "inconclusive", reason: inventory.gap, expected };
  if (steps.length > max) return { status: "inconclusive", reason: `Some steps of ${shown(steps[0].name)} may describe the same call, so repeats cannot be counted.`, expected, spanIds: cite(steps) };
  if (possible > max && unread) return { status: "inconclusive", reason: `The arguments of a call to ${shown(unread.call.name)} ${unread.loss}, so repeats cannot be counted.`, expected, spanIds: [unread.call.spanId] };
  const subject = tool === undefined ? "No tool was" : `${shown(tool)} was not`;
  if (!calls.length) return { status: "pass", reason: tool === undefined ? "No tool was called." : `${shown(tool)} was never called.`, actual: 0, expected };
  if (possible > certain.length) return { status: "pass", reason: `${subject} called more than ${plural(max, "time")} with the same input.`, expected };
  return { status: "pass", reason: certain.length > 1 ? repeated(certain) : `${subject} called twice with the same input.`, actual: certain.length, expected, spanIds: certain.length > 1 ? cite(certain) : [] };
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
  const subject = { modelCalls: "Model calls", toolCalls: tool ? `${tool} calls` : "Tool calls", sameCalls: `${tool ? `${tool} calls` : "Calls"} with the same input`, toolTimeTotalMs: tool ? `Total ${tool} time` : "Total tool time", toolTimeSlowestMs: `Slowest ${tool ?? "tool"} call` }[measure];
  return `${subject}: ${boundsLabel({ min, max })}${measure === "toolTimeTotalMs" || measure === "toolTimeSlowestMs" ? " ms" : ""}`;
}

const evaluateOnce = countedOnce(evaluate);
const bound = { type: "number", minimum: 0, description: "Counts need a whole number. At least one bound is required." };
export const limitCheck: CheckModule<LimitRule> = {
  kind: "limit", version: "limit:2", parse, evaluate: (rule, snapshot) => rule.measure === "sameCalls" ? evaluateRepeats(rule, snapshot) : evaluateOnce(rule, snapshot), label,
  schema: { type: "object", required: ["kind", "measure"], additionalProperties: false, properties: {
    kind: { const: "limit" }, measure: { enum: MEASURES, description: "Counts and times include calls that ended in an error. A time limit on a tool that never ran is inconclusive. sameCalls is the most calls of one tool with the same input, takes only max, and finds an agent that loops." },
    tool: { type: "string", minLength: 1, maxLength: 128, description: "Not for modelCalls. Leave out to measure every tool." }, min: bound, max: bound,
  } },
};
