import { emptyReplyGap } from "../empty-reply";
import { DuplicateJsonKeyError } from "../json-evidence";
import { UNAVAILABLE_EVIDENCE, type CheckOutcome, type JsonSource, type Snapshot, type Status, type ValueSource } from "../protocol";
import { fields, object } from "../validation-primitives";
import { selectPath } from "../../verification/state-select";
import { findJson, notJson, readJson } from "./json-in-text";
import { oneOf, parseFlag, parsePath, parseToolName, refuse, shown } from "./parsing";
import { holdsMask, isMasked, isMaskedAt } from "./masks";
import { callsBeyondDoubt, cite, evidenceLoss, isAfter, toolInventory, type TimedCall } from "./tool-evidence";

/**
 * `reason` is copied into CI reports, so it must never hold captured text. Captured text belongs in `actual`.
 * `actual` and `expected` default to the value read and to what the whole rule expects. Without a value, `actual` is left out:
 * `undefined` inside a list would mark the saved result as cut.
 */
export interface Judgement { status: Status; reason: string; actual?: unknown; expected?: unknown }
interface Reading extends Judgement { spanIds: string[] }

export function parseSource(value: unknown, allowText: true): ValueSource;
export function parseSource(value: unknown, allowText: false): JsonSource;
export function parseSource(value: unknown, allowText: boolean): ValueSource {
  const source = object(value, "source");
  if (source.in === "response" && allowText) { fields(source, ["in"], "source"); return { in: "response" }; }
  if (source.in === "responseJson") {
    fields(source, ["in", "path", "inText"], "source");
    return { in: "responseJson", path: parsePath(source.path, "Path", true), ...(parseFlag(source, "inText") ? { inText: true } : {}) };
  }
  if (source.in !== "toolArgument" && source.in !== "toolResult") return refuse("The source of the value is not supported");
  fields(source, ["in", "tool", "path", "calls"], "source");
  return { in: source.in, tool: parseToolName(source.tool), path: parsePath(source.path, "Path", true), calls: oneOf(source.calls, ["any", "every", "last"], "calls") };
}

/** Reads the source and combines the judgement of each captured call. An absent path fails before `judge` is asked. */
export function judgeSource(from: ValueSource, snapshot: Snapshot, expected: unknown, judge: (value: unknown) => Judgement): CheckOutcome {
  return { expected, ...from.in === "response" || from.in === "responseJson" ? readResponse(from, snapshot, judge) : readCalls(from, snapshot, judge) };
}

const unknown = (reason: string, spanIds: string[] = []): Reading => ({ status: "inconclusive", reason, spanIds });
const fail = (reason: string, spanIds: string[]): Reading => ({ status: "fail", reason, spanIds });

function readPath(root: unknown, path: string, where: string, spanIds: string[], judge: (value: unknown) => Judgement): Reading {
  const selected = selectPath(root, path);
  if (isMaskedAt(root, path)) return unknown(`${path === "" ? where : `${where}, ${shown(path)}`}: the value was masked.`, spanIds);
  if (!selected.found) return fail(`${where}: ${shown(path)} is absent.`, spanIds);
  const judged = judge(selected.value);
  return { actual: selected.value, ...judged, reason: `${path === "" ? where : `${where}, ${shown(path)}`}: ${judged.reason}`, spanIds };
}

function readResponse(from: Extract<ValueSource, { in: "response" | "responseJson" }>, snapshot: Snapshot, judge: (value: unknown) => Judgement): Reading {
  const { value, complete, spanId } = snapshot.output, spanIds = spanId === null ? [] : [spanId];
  if (!snapshot.complete) return unknown("The trace has no finished end, so its response cannot be checked.", spanIds);
  const unproven = emptyReplyGap(snapshot.output);
  if (unproven !== null) return unknown(unproven, spanIds);
  if (!complete || value === null) return unknown("No complete response was captured.", spanIds);
  if (UNAVAILABLE_EVIDENCE.test(value)) return unknown("The response is redacted or shortened.", spanIds);
  if (from.in === "response") return readPath(value, "", "Response", spanIds, judge);
  const json = from.inText ? findJson(value) : readJson(value);
  if (json.found === "value") return readPath(json.value, from.path, "Response JSON", spanIds, judge);
  if (json.found === "unclear") return unknown(`Response JSON: ${json.cause instanceof DuplicateJsonKeyError ? "a field appears twice, so its value is unclear" : "a number is too long to compare exactly"}.`, spanIds);
  if (!from.inText) return fail(notJson(value), spanIds);
  // A mask can be what broke the JSON, what hides it, or a second value beside it.
  if (holdsMask(value)) return unknown("Part of the response was masked, so its JSON cannot be read.", spanIds);
  if (json.found === "several") return unknown("The response holds more than one JSON value, so it is unclear which one to check.", spanIds);
  if (json.found === "mixed") return unknown("The JSON in the response is mixed with other text, so it is unclear what to check.", spanIds);
  return fail(json.found === "broken" ? "The JSON in the response is not valid or not complete." : "The response holds no JSON object with fields.", spanIds);
}

function readCalls(from: Extract<ValueSource, { tool: string }>, snapshot: Snapshot, judge: (value: unknown) => Judgement): Reading {
  const inventory = toolInventory(snapshot, [from.tool]), name = shown(from.tool);
  const calls = (inventory.gap === null ? inventory.calls : callsBeyondDoubt(snapshot)).filter(call => call.name === from.tool);
  // Beside missing calls, a recorded one can only break a check of every call.
  if (inventory.gap !== null && (from.calls !== "every" || !calls.length)) return unknown(inventory.gap);
  if (!calls.length) return fail(`${name} was never called.`, []);
  const read = (call: TimedCall): Reading => {
    const evidence = from.in === "toolArgument" ? call.arguments : call.result, spanIds = [call.spanId];
    const where = `${name} call ${calls.indexOf(call) + 1} ${from.in === "toolArgument" ? "input" : "result"}`;
    const text = from.in === "toolResult" && call.result?.format === "text";
    const loss = evidenceLoss(evidence) ?? (from.in === "toolResult" && (call.result?.format === null || text && typeof evidence?.value !== "string") ? "are not usable" : null);
    if (loss) return unknown(`${where}: the contents ${loss}.`, spanIds);
    if (text && from.path !== "" && !isMasked(evidence?.value)) return fail(`${where}: the result is plain text, so ${shown(from.path)} is absent.`, spanIds);
    return readPath(evidence?.value, from.path, where, spanIds, judge);
  };
  if (from.calls === "last") {
    // Another call is later if it starts once this one has ended, or if it both starts and ends after it. A call that only starts later and ends at the same moment leaves both.
    const isLater = (other: TimedCall, call: TimedCall) => isAfter(other, call) || other.startedAt > call.startedAt && other.endedAt > call.endedAt;
    const latest = calls.filter(call => !calls.some(other => isLater(other, call))), last = latest.map(read);
    return last.every(reading => reading.status === last[0].status) ? last[0] : unknown(`Calls to ${name} overlap, so the last one is unclear.`, cite(latest));
  }
  const settles: Status = from.calls === "any" ? "pass" : "fail";
  const readings: Reading[] = [];
  for (const call of calls) {
    const reading = read(call);
    if (reading.status === settles) return reading;
    readings.push(reading);
  }
  if (inventory.gap !== null) return unknown(inventory.gap);
  const open = readings.find(reading => reading.status === "inconclusive");
  if (open || readings.length === 1) return open ?? readings[0];
  const values = readings.flatMap(reading => "actual" in reading ? [reading.actual] : []);
  return { status: from.calls === "any" ? "fail" : "pass", ...(values.length ? { actual: values } : {}), spanIds: cite(calls),
    reason: from.calls === "any" ? `None of the ${calls.length} calls to ${name} meets this check. ${readings[0].reason}` : `All ${calls.length} calls to ${name} meet this check.` };
}

/** Starts a rule's label: "Every refund call: result status". */
export function sourceLabel(from: ValueSource): string {
  if (from.in === "response") return "Response";
  if (from.in === "responseJson") return `${from.inText ? "JSON in the response" : "Response JSON"}${from.path === "" ? "" : `${from.inText ? ":" : ""} ${from.path}`}`;
  const calls = { any: "At least one", every: "Every", last: "Last" }[from.calls];
  return `${calls} ${from.tool} call: ${from.in === "toolArgument" ? "input" : "result"}${from.path === "" ? "" : ` ${from.path}`}`;
}

const path = { type: "string", maxLength: 1024, description: "Own-property names separated by dots. An empty string reads the whole value. An absent path fails." };
export const JSON_SOURCE_SCHEMAS = [
  { type: "object", properties: { in: { const: "responseJson" }, path, inText: { const: true, description: "Also reads one JSON object or list inside a code block or between words. With two of them nothing is decided." } }, required: ["in", "path"], additionalProperties: false },
  { type: "object", properties: { in: { enum: ["toolArgument", "toolResult"] }, tool: { type: "string", minLength: 1, maxLength: 128 }, path,
    calls: { enum: ["any", "every", "last"], description: "Which calls to this tool must meet the check. A tool that was never called fails." } }, required: ["in", "tool", "path", "calls"], additionalProperties: false },
] as const;

/** JSON types in the words a person sees in a reason. */
export function typeWord(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  switch (typeof value) {
    case "string": return "text";
    case "number": return "a number";
    case "boolean": return "true or false";
    default: return "an object";
  }
}
