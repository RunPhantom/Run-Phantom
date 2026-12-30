import { OTLP_EVIDENCE_LIMITS, type EvidenceEvent, type EvidenceValue } from "../spans/otlp-evidence";
import { readCaptureReceipt } from "../spans/adapters/capture-visibility";
import { sanitizeWithReport, type SerializationLimits } from "../verification/serialization";
import { addAgentContext, CONTEXT_MARK_BYTES } from "./agent-context";
import { receiptOf } from "./long-attributes";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type CaseResult, type ReportedCheck, type Rule, type Snapshot, type SnapshotSpan, type ToolResultEvidence } from "./protocol";
import type { SchemaVerdict } from "./json-schema";
import { forbidsText } from "./checks/absent-text";
import { holdsMask } from "./checks/masks";
import { isCutJson } from "./empty-reply";
import { responseIdOf } from "../pricing/repeated-calls";
import { framedResult, hidesError } from "./framework-tools";
import { callId } from "./tool-response";
import { STEP_VALUE_LIMITS } from "./step-value-limits";
import { isToolName } from "./validation-primitives";
import { compareWithDeclared } from "./declared-input";
import { readRequests } from "./run-review/conversation";
import { modelEvents } from "./tool-requests";

export const SNAPSHOT_EXTRAS_READY = true;
const encoder = new TextEncoder();
const size = (value: unknown) => encoder.encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;

/** What the snapshot already worked out for each span. `text` is the cleaned payload, or null when it cannot be kept. */
export interface CapturedSpan {
  row: SnapshotSpan; complete: boolean; output: string | null; outputSource: ToolResultEvidence["source"];
  /** Null when they were withheld or malformed. */
  attributes: Record<string, unknown> | null; ancestors: readonly string[];
  /** Another span is certain to describe the same model call. */
  copy?: true;
}
/** Bytes of one result, of all results and of the whole run, and the limits inside one result. */
export interface ResultLimits { one: number; together: number; run: number; inside?: SerializationLimits }
const LONG: ResultLimits = { one: L.MAX_TOOL_RESULT_BYTES, together: L.MAX_TOOL_RESULT_TOTAL_BYTES, run: L.MAX_SNAPSHOT_WITH_RESULTS, inside: STEP_VALUE_LIMITS };
/** What a run could keep before results could be longer. A full experiment goes back to it, so it never keeps less than it did. */
const SHORT: ResultLimits = { one: 4 * 1024, together: 16 * 1024, run: L.MAX_SNAPSHOT };
export type CleanText = (value: unknown) => { value: string | null; redacted: boolean; truncated: boolean };

/** What a run is filled in with: read from its trace, or from the saved run when the trace is gone. A saved run may lack any of it. */
interface Filling {
  inventory?: Snapshot["toolInventory"]; earlier?: Snapshot["earlierText"]; markRepeats: (snapshot: Snapshot) => void;
  modelCalls?: { calls: number | null; repeats: number }; reported?: Snapshot["reportedChecks"];
  step: (tool: Snapshot["tools"][number]) => { problem: boolean; result: ToolResultEvidence | null } | null;
}
/**
 * Adds the evidence that newer checks read. It runs after the snapshot has been fitted to its limit and only uses the
 * room that is left, so it can never push out evidence that older checks rely on. Nothing here marks the snapshot as cut:
 * the state of a tool result stays on its own call, and a large result does not make a healthy run unusable.
 */
export function addSnapshotExtras(snapshot: Snapshot, earlier: NonNullable<Snapshot["earlierText"]>, spans: readonly CapturedSpan[], clean: CleanText, limit: number = LONG.run, results: ResultLimits = LONG): Snapshot {
  const byId = new Map(spans.map(span => [span.row.id, span])), counted = snapshot.complete ? countModelCalls(spans) : null;
  fillIn(snapshot, { inventory: "reconciled", earlier, markRepeats: target => markRepeats(target, spans), modelCalls: { calls: counted?.calls ?? null, repeats: counted?.repeats ?? 0 }, reported: readReportedChecks(spans, clean),
    step: tool => { const span = byId.get(tool.spanId); return span ? { problem: !tool.error && recordsProblem(span), result: readResult(span, clean, results) } : null; } }, limit, results);
  uncompared.set(snapshot.tools, (target, limit) => compareDeclared(target, spans, clean, limit));
  return snapshot;
}
/** The only place that decides what a run keeps. A second one would sooner or later give up something else. */
function fillIn(snapshot: Snapshot, from: Filling, limit: number, results: ResultLimits): void {
  let room = limit - size(snapshot);
  const add = <K extends "toolInventory" | "modelCalls" | "repeatedModelCalls" | "reportedChecks">(key: K, value: Snapshot[K]): boolean => {
    const cost = size({ [key]: value });
    if (cost > room) return false;
    snapshot[key] = value; room -= cost;
    return true;
  };
  if (from.inventory) add("toolInventory", from.inventory);
  if (holdsMask(snapshot.output.value)) {
    snapshot.output.masked = true;
    // Without room for the mark, the response must not decide anything.
    if (size(snapshot) > limit) { delete snapshot.output.masked; snapshot.output.complete = false; }
  }
  if (from.earlier) keepEarlierText(snapshot, from.earlier, limit);
  from.markRepeats(snapshot);
  // Without room for the marks, nobody may count these calls.
  if (size(snapshot) > limit) { for (const tool of snapshot.tools) delete tool.sameCallAs; if (snapshot.toolInventory) snapshot.toolInventory = "shed"; }
  room = limit - size(snapshot);
  const { modelCalls } = from;
  // Without room for the doubt, the number must not stand alone.
  if (modelCalls) add("modelCalls", modelCalls.repeats && !add("repeatedModelCalls", modelCalls.repeats) ? null : modelCalls.calls);
  const reported = from.reported && { ...from.reported, items: [...from.reported.items] };
  while (reported && !add("reportedChecks", reported) && reported.items.length) { reported.items.pop(); reported.complete = false; }

  let total = 0;
  const keep = (tool: Snapshot["tools"][number], read: ToolResultEvidence) => {
    const bytes = read.status === "available" ? size(read.value) : 0, fits = total + bytes <= results.together && cost(read) <= room, result = fits ? read : shed(read);
    if (fits) total += bytes;
    if (cost(result) <= room) { tool.result = result; room -= cost(result); }
  };
  const found: Array<{ tool: Snapshot["tools"][number]; result: ToolResultEvidence }> = [];
  for (const tool of snapshot.tools) {
    const step = from.step(tool);
    if (!step) continue;
    if (step.problem) {
      const mark = size({ problem: true });
      // Without room for the mark, the result is left out as well, so that this call cannot count as one that worked.
      if (mark > room) continue;
      tool.problem = true; room -= mark;
    }
    if (!step.result) continue;
    if (results === SHORT) keep(tool, step.result); else found.push({ tool, result: step.result });
  }
  const short = areShort(found.map(({ result }) => result), room - (results.run - SHORT.run));
  for (const isShort of [true, false]) found.forEach(({ tool, result }, index) => { if (short[index] === isShort) keep(tool, result); });
}

/** Comparing takes too long to do for every run that somebody opens, so it waits here until a check asks. */
const uncompared = new WeakMap<Snapshot["tools"], (snapshot: Snapshot, limit: number) => void>();
/** The same run with the `SHORT` limits: how to build it, and then the built one, until its experiment is stored. */
const unbuilt = new WeakMap<Snapshot["tools"], { build: () => Snapshot; context: Snapshot["context"] }>(), shorter = new WeakMap<Snapshot["tools"], Snapshot>();
/** All that depends on the limits. Whatever else a caller has changed since, such as a run that turned out to be unfinished, stays. */
const FILLED = ["output", "tools", "toolInventory", "earlierText", "modelCalls", "repeatedModelCalls", "reportedChecks", "agentDefinitions", "context", "otherRequests"] as const;
/** Keeps the order of the keys, because the tag of a snapshot depends on it. */
function takeShort(run: Snapshot, short: Snapshot): Snapshot {
  for (const key of FILLED) if (short[key] === undefined) Reflect.deleteProperty(run, key); else Object.assign(run, { [key]: short[key] });
  return run;
}
const shortVersion = (run: Snapshot, short: Snapshot) => takeShort({ ...run }, short);
/** What an experiment may have saved in place of a freshly loaded run. */
export function shortOf(run: Snapshot): Snapshot {
  const short = unbuilt.get(run.tools)?.build();
  return short ? shortVersion(run, short) : run;
}
/** Fills a run in with the limits for long results. `fill` has to give the same for the same run and limits. */
export function withLongResults(run: Snapshot, fill: (run: Snapshot, results: ResultLimits) => void): Snapshot {
  const base = structuredClone(run);
  let isBuilt = false;
  const build = () => { if (!isBuilt) fill(base, SHORT); isBuilt = true; return base; };
  fill(run, LONG);
  // Long results may use only what is left, so they never cost a run its context.
  if (run.context?.messages.status === "shed") { const before = build(); if (before.context?.messages.status !== "shed") run = before; }
  unbuilt.set(run.tools, { build: run === base ? () => structuredClone(base) : build, context: run.context });
  return run;
}
/** Has to run before a snapshot is judged or saved. It lets go of the trace, so a later call changes nothing. */
export function addDeclared(snapshot: Snapshot, isNeeded: boolean): void {
  const compare = uncompared.get(snapshot.tools), source = unbuilt.get(snapshot.tools), before = source?.build();
  uncompared.delete(snapshot.tools); unbuilt.delete(snapshot.tools);
  if (isNeeded) compare?.(snapshot, LONG.run);
  if (!source || !before) return;
  uncompared.delete(before.tools);
  // A prompt run puts its own instructions here.
  if (snapshot.context !== source.context) before.context = snapshot.context;
  if (isNeeded) compare?.(before, SHORT.run);
  if (isCompared(before) && !isCompared(snapshot)) takeShort(snapshot, before); else shorter.set(snapshot.tools, before);
}
const isCompared = ({ tools, otherRequests }: Snapshot) => !!otherRequests || tools.some(tool => tool.declared);
function compareDeclared(snapshot: Snapshot, spans: readonly CapturedSpan[], clean: CleanText, limit: number): void {
  const ids = new Map(spans.map(({ row, attributes }) => [row.id, stepCallId(attributes)]));
  const requests = spans.flatMap(({ row, attributes, output }) => row.span_type === "LLM_GENERATION" && attributes
    ? readRequests(attributes, output, modelEvents(receiptOf(row))?.events ?? []).map(({ id, ...request }) => ({ ...request, id: callId(id), spanId: row.id })) : []);
  const found = compareWithDeclared(snapshot.tools.map(tool => ({ tool, id: ids.get(tool.spanId) ?? ids.get(tool.sameCallAs ?? "") ?? null })), requests, spans.map(({ attributes }) => attributes));
  const safe = (verdict: SchemaVerdict): SchemaVerdict => verdict.fits !== "no" ? verdict : { fits: "no", problems: verdict.problems.map(problem => clean(problem).value ?? "A field with a masked name does not fit") };
  for (const [tool, verdict] of found.steps) tool.declared = safe(verdict);
  if (found.requests.length) snapshot.otherRequests = found.requests.map(({ declared, ...request }) => ({ ...request, declared: safe(declared) }));
  // A part of the verdicts could pass a run that another part would fail.
  if (size(snapshot) > limit) dropDeclared(snapshot);
}
const dropDeclared = (snapshot: Snapshot) => { delete snapshot.otherRequests; for (const tool of snapshot.tools) delete tool.declared; };

function keepEarlierText(snapshot: Snapshot, { complete, items }: NonNullable<Snapshot["earlierText"]>, limit: number): void {
  const kept = snapshot.earlierText = { complete, items: [...items] };
  while (kept.items.length && (size(kept.items) > L.MAX_EARLIER_TEXT_BYTES || size(snapshot) > limit)) { kept.items.pop(); kept.complete = false; }
  // Without room even for the mark, the response must not decide anything.
  if (size(snapshot) > limit) { delete snapshot.earlierText; snapshot.output.complete = false; }
}

const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];
const stepCallId = (attributes: CapturedSpan["attributes"]) => callId(...CALL_IDS.map(key => attributes?.[key]));
function markRepeats(snapshot: Snapshot, spans: readonly CapturedSpan[]): void {
  const first = new Map<string, Snapshot["tools"]>(), ids = new Map(spans.map(({ row, attributes }) => [row.id, stepCallId(attributes)]));
  for (const tool of snapshot.tools) {
    const id = ids.get(tool.spanId), { startedAt, endedAt } = tool;
    if (!id || startedAt === null || endedAt === null) continue;
    const others = first.get(id) ?? [], same = others.find(other => other.name === tool.name && startedAt <= other.endedAt! && other.startedAt! <= endedAt);
    if (same) tool.sameCallAs = same.spanId; else first.set(id, [...others, tool]);
  }
  // Without a shared ID, two steps of different libraries can still be one call: a tool and the MCP request inside it, or two instrumentations side by side. Each library records a call once.
  const byId = new Map(spans.map(span => [span.row.id, span])), scopeOf = (tool: Snapshot["tools"][number]) => byId.get(tool.spanId)?.attributes?.["otel.scope.name"], claimed = new Map<string, Set<unknown>>();
  const inside = (tool: Snapshot["tools"][number], other: Snapshot["tools"][number]) => !!byId.get(tool.spanId)?.ancestors.includes(other.spanId);
  const inputOf = ({ arguments: input }: Snapshot["tools"][number]) => input?.status === "available" ? stable(input.value) : null;
  const firsts = snapshot.tools.filter(tool => tool.sameCallAs === undefined && tool.startedAt !== null && tool.endedAt !== null);
  for (const tool of snapshot.tools) if (tool.sameCallAs) claimed.set(tool.sameCallAs, (claimed.get(tool.sameCallAs) ?? new Set()).add(scopeOf(tool)));
  for (const [index, tool] of firsts.entries()) {
    const scope = scopeOf(tool), id = ids.get(tool.spanId), input = inputOf(tool);
    // An MCP server can record the call once more inside the request of its client.
    const around = snapshot.tools.find(other => other.sameCallAs !== undefined && other.name === tool.name && inside(tool, other));
    if (around) { tool.sameCallAs = around.sameCallAs; continue; }
    if (typeof scope !== "string") continue;
    const same = firsts.slice(0, index).find(other => {
      const from = scopeOf(other);
      if (other.sameCallAs !== undefined || other.name !== tool.name || typeof from !== "string" || from === scope || claimed.get(other.spanId)?.has(scope) || tool.startedAt! > other.endedAt! || other.startedAt! > tool.endedAt!) return false;
      if (inside(tool, other) || inside(other, tool)) return true;
      const otherId = ids.get(other.spanId), otherInput = inputOf(other);
      return !(id && otherId && id !== otherId) && (input === null || otherInput === null || input === otherInput);
    });
    if (!same) continue;
    // Steps that were read as copies of this one belong to the same call.
    for (const copy of snapshot.tools) if (copy.sameCallAs === tool.spanId) copy.sameCallAs = same.spanId;
    tool.sameCallAs = same.spanId;
    claimed.set(same.spanId, (claimed.get(same.spanId) ?? new Set()).add(scope));
  }
}
/** The same text for the same value, whatever the order of its keys. */
const stable = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) ?? "";
const PROBLEMS = ["error.type", "error.message", "exception.type", "exception.message"];
function recordsProblem({ row, attributes, output }: CapturedSpan): boolean {
  if (attributes && hidesError(attributes, output)) return true;
  if (PROBLEMS.some(key => typeof attributes?.[key] === "string" && attributes[key].trim() !== "")) return true;
  const raw = receiptOf(row);
  return !!raw && raw.includes('"exception"') && (size(raw) > OTLP_EVIDENCE_LIMITS.bytes || (readCaptureReceipt(raw)?.events?.some(event => event.name === "exception") ?? true));
}
const cost = (result: ToolResultEvidence) => size({ result });
const shed = ({ source }: ToolResultEvidence): ToolResultEvidence => ({ status: "shed", source, format: null, value: null });

/**
 * How many model calls may be a second record of another one. Two tracing libraries give both the same response ID and
 * overlapping times. A server that numbers its responses repeats an ID as well, but for one call after the other.
 */
function countRepeats(calls: readonly CapturedSpan[]): number {
  const ends = new Map<string, number>();
  let repeats = 0;
  for (const { attributes, row } of [...calls].sort((a, b) => a.row.start_time_ms! - b.row.start_time_ms!)) {
    const id = responseIdOf(attributes);
    if (id === undefined) continue;
    const before = ends.get(id), start = row.start_time_ms!, end = row.end_time_ms!;
    if (before !== undefined && (start < before || start === end && start === before)) repeats++;
    ends.set(id, Math.max(before ?? 0, end));
  }
  return repeats;
}

/** SDKs that wrap a model call in a span of their own name the inner one after it: ai.generateText and ai.generateText.doGenerate. */
function countModelCalls(spans: readonly CapturedSpan[]): { calls: number; repeats: number } | null {
  const calls = new Map(spans.filter(span => span.row.span_type === "LLM_GENERATION" && !span.copy).map(span => [span.row.id, span]));
  const wrappers = new Set<string>();
  const enclosing = ({ ancestors }: CapturedSpan) => ancestors.flatMap(id => calls.get(id) ?? []);
  for (const call of calls.values()) for (const outer of enclosing(call)) {
    const inner = call.attributes?.["ai.operationId"], name = outer.attributes?.["ai.operationId"];
    if (typeof inner === "string" && typeof name === "string" && inner.startsWith(`${name}.`)) wrappers.add(outer.row.id);
  }
  const real = [...calls.values()].filter(call => !wrappers.has(call.row.id));
  // Any other nesting may describe one request twice, so the count is unknown.
  return real.some(call => enclosing(call).some(outer => !wrappers.has(outer.row.id))) ? null : { calls: real.length, repeats: countRepeats(real) };
}

function readResult({ row, complete, output, outputSource: source, attributes }: CapturedSpan, clean: CleanText, results: ResultLimits): ToolResultEvidence {
  const unavailable = (status: Exclude<ToolResultEvidence["status"], "available">): ToolResultEvidence => ({ status, source, format: null, value: null });
  if (!complete) return unavailable("incomplete");
  if (row.unavailable?.output || row.unavailable?.attributes) return unavailable("withheld");
  if (output === null) return unavailable(row.output_payload === null ? "missing" : "withheld");
  if (typeof output !== "string") return unavailable("invalid");
  const safe = clean(output);
  if (safe.redacted) return unavailable("redacted");
  if (safe.value === null || safe.truncated || size(safe.value) > results.one) return unavailable("truncated");
  const isLong = size(safe.value) > SHORT.one, mark = (long: boolean) => long ? { long: true as const } : {};
  const read = (text: string, inside = false): ToolResultEvidence => {
    try {
      const parsed = parseUniqueJsonEvidence(text), framed = !inside && attributes ? framedResult(attributes, parsed) : null;
      if (typeof framed?.content === "string") {
        const inner = clean(framed.content);
        return inner.redacted ? unavailable("redacted") : inner.value === null || inner.truncated ? unavailable("truncated") : read(inner.value, true);
      }
      const content = framed ? framed.content : parsed, { value, redacted, truncation } = sanitizeWithReport(content, { limits: results.inside });
      return redacted ? unavailable("redacted") : truncation ? unavailable("truncated")
        : { status: "available", source, format: "json", value, ...mark(isLong || !!results.inside && !!sanitizeWithReport(content).truncation) };
    } catch (error) {
      if (error instanceof LossyJsonNumberError) return unavailable("truncated");
      return error instanceof DuplicateJsonKeyError || isCutJson(text) ? unavailable("invalid") : { status: "available", source, format: "text", value: text, ...mark(isLong) };
    }
  };
  return read(safe.value);
}

const CHECK_EVENT = "runphantom.check", MAX_REASON_CHARACTERS = 240;
/** Only events that the capture itself counts can hide a report, so most spans need no parsing. */
const MAY_MATTER = /"runphantom\.check"|"dropped(?:Events|EventsCount)":[1-9]/;

function readReportedChecks(spans: readonly CapturedSpan[], clean: CleanText): NonNullable<Snapshot["reportedChecks"]> {
  const items: ReportedCheck[] = [];
  let complete = true;
  for (const { row } of spans) {
    const raw = receiptOf(row);
    if (raw === null) { complete = false; continue; }
    if (!raw || !MAY_MATTER.test(raw)) continue;
    const evidence = size(raw) > OTLP_EVIDENCE_LIMITS.bytes ? undefined : readCaptureReceipt(raw);
    if (!evidence || evidence.capture.droppedEvents || evidence.droppedEventsCount) complete = false;
    for (const event of evidence?.events ?? []) {
      if (event.name !== CHECK_EVENT) continue;
      const item = readReport(event, row.id, clean);
      if (!item || items.length >= L.MAX_REPORTED_CHECKS) complete = false; else items.push(item);
    }
  }
  return { complete, items };
}

/** Returns null when the report does not say which check it belongs to. It might then be a second report of any check. */
function readReport(event: EvidenceEvent, spanId: string, clean: CleanText): ReportedCheck | null {
  const field = (name: string) => event.attributes.filter(({ key }) => key === `${CHECK_EVENT}.${name}`).map(({ value }) => plain(value));
  const names = field("name"), [name] = names;
  if (names.length !== 1 || !isToolName(name) || clean(name).value !== name) return null;
  const unreadable = (problem: string): ReportedCheck => ({ name, result: "inconclusive", score: null, reason: `Run Phantom could not read this report: ${problem}.`, version: null, spanId });
  const [results, scores, reasons, versions] = ["result", "score", "reason", "version"].map(field);
  if ([results, scores, reasons, versions].some(values => values.length > 1)) return unreadable("a field appears twice");
  if (event.droppedAttributesCount) return unreadable("some of its fields were dropped");
  const [result] = results, [score = null] = scores, [version = null] = versions, reason = clean(reasons[0]);
  if (result !== "pass" && result !== "fail" && result !== "inconclusive") return unreadable("the result must be pass, fail or inconclusive");
  if (score !== null && (typeof score !== "number" || !(score >= 0 && score <= 1))) return unreadable("the score must be a number from 0 to 1");
  if (version !== null && (typeof version !== "string" || version.length > 64 || clean(version).value !== version)) return unreadable("the version must be text of at most 64 characters");
  return { name, result, score, version, spanId, reason: reason.value === null || UNAVAILABLE_EVIDENCE.test(reason.value) ? null : [...reason.value].slice(0, MAX_REASON_CHARACTERS).join("") };
}
function plain(value: EvidenceValue): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("doubleValue" in value) return value.doubleValue;
  if ("intValue" in value) return Number(value.intValue);
  return undefined;
}

type FrozenCase = Pick<CaseResult, "case" | "snapshot">;
export const sizeWithoutResults = (snapshot: Snapshot) => size({ ...snapshot, tools: snapshot.tools.map(({ result: _result, ...tool }) => tool) });
/** Which results a run could keep with the `SHORT` limits. They come first, so a long page never costs a run its short results. */
function areShort(results: readonly ToolResultEvidence[], room: number): boolean[] {
  let total = 0;
  return results.map(result => {
    const bytes = result.status === "available" ? size(result.value) : 0;
    const fits = !result.long && total + bytes <= SHORT.together && cost(result) <= room;
    if (fits) total += bytes;
    room -= Math.min(room, cost(fits ? result : shed(result)));
    return fits;
  });
}
const readsWords = (rule: Rule) => rule.kind === "rubric" || forbidsText(rule);
const readsResults = (rule: Rule) => rule.kind === "rubric" ? rule.evidence?.toolResults === true : rule.kind === "calls" ? rule.calls.some(call => call.succeeded) : (rule.kind === "value" || rule.kind === "shape") && rule.from.in === "toolResult";
/** A saved run that is graded again has let go of its trace, so its `SHORT` version is filled in from what was saved. */
function savedShort(saved: Snapshot): Snapshot {
  const { context, agentDefinitions, otherRequests, toolInventory, earlierText, modelCalls, repeatedModelCalls, reportedChecks, ...run } = structuredClone(saved);
  const limit = SHORT.run - (context ? CONTEXT_MARK_BYTES : 0), filled = new Map(run.tools.map(({ spanId, sameCallAs, problem, result, declared }) => [spanId, { sameCallAs, problem, result, declared }]));
  delete run.output.masked;
  for (const tool of run.tools) { delete tool.sameCallAs; delete tool.problem; delete tool.result; delete tool.declared; }
  const short: Snapshot = run;
  fillIn(short, { inventory: toolInventory, earlier: earlierText, reported: reportedChecks, ...(modelCalls === undefined ? {} : { modelCalls: { calls: modelCalls, repeats: repeatedModelCalls ?? 0 } }),
    markRepeats: ({ tools }) => { for (const tool of tools) { const same = filled.get(tool.spanId)?.sameCallAs; if (same !== undefined) tool.sameCallAs = same; } },
    step: ({ spanId }) => { const { problem, result } = filled.get(spanId)!; return { problem: !!problem, result: !result ? null : result.long ? { status: "truncated", source: result.source, format: null, value: null } : result }; } }, limit, SHORT);
  addAgentContext(short, context, SHORT.run);
  // Longer definitions than a short run had room for may be saved. No check reads them, so they never cost it the context.
  if (agentDefinitions && size({ ...short, agentDefinitions }) + 32 <= (context ? SHORT.run : limit)) short.agentDefinitions = agentDefinitions;
  if (otherRequests) short.otherRequests = otherRequests;
  for (const tool of short.tools) { const declared = filled.get(tool.spanId)?.declared; if (declared) tool.declared = declared; }
  if (size(short) > SHORT.run) dropDeclared(short);
  return short;
}
function goBack<T extends FrozenCase>(item: T): Array<{ item: T; before: Snapshot; saves: number }> {
  const kept = shorter.get(item.snapshot.tools) ?? savedShort(item.snapshot);
  const before = structuredClone(shortVersion(item.snapshot, kept));
  const saves = size(item.snapshot) - size(before);
  return saves > 0 ? [{ item, before, saves }] : [];
}
/**
 * Makes an experiment fit its limit by giving up evidence that no older check reads. First runs go back to the `SHORT`
 * limits, those with the most to give first. `shedUnread` comes next, so a check that is added later can still find what no
 * check reads yet. Then cases whose checks do not read tool results lose them before the others.
 * A dataset that fitted before these fields existed always fits.
 */
export function fitSnapshotExtras<T extends FrozenCase>(cases: readonly T[], limit: number, shedUnread?: () => void): void {
  const measure = () => size(cases.map(item => ({ case: item.case, snapshot: item.snapshot })));
  let total = measure();
  const reads = (item: T) => item.case.rules.some(readsResults), unread = cases.filter(item => !reads(item)), read = cases.filter(reads);
  for (const { item, before, saves } of total > limit ? [unread, read].flatMap(list => list.flatMap(goBack).sort((a, b) => b.saves - a.saves)) : []) {
    if (total <= limit) break;
    item.snapshot = before; total -= saves;
  }
  if (total > limit && shedUnread) { shedUnread(); total = measure(); }
  const give = (list: readonly T[], change: (snapshot: Snapshot) => void) => {
    for (const { snapshot } of list) {
      if (total <= limit) return;
      const before = size(snapshot);
      change(snapshot);
      total -= before - size(snapshot);
    }
  };
  const shedResults = ({ tools }: Snapshot) => { for (const tool of tools) if (tool.result?.status === "available") tool.result = shed(tool.result); };
  const dropResults = ({ tools }: Snapshot) => { for (const tool of tools) delete tool.result; };
  const dropRest = (snapshot: Snapshot) => { dropDeclared(snapshot); delete snapshot.reportedChecks; delete snapshot.modelCalls; delete snapshot.repeatedModelCalls; if (snapshot.toolInventory) snapshot.toolInventory = "shed"; };
  for (const change of [shedResults, dropResults]) { give(unread, change); give(read, change); }
  // The mark stays, because nothing may take a missing text for one that nobody wrote.
  const shedWords = (snapshot: Snapshot) => { if (snapshot.earlierText?.items.length) snapshot.earlierText = { complete: false, items: [] }; };
  give(cases.filter(item => !item.case.rules.some(readsWords)), shedWords);
  give(cases.filter(item => !item.case.rules.some(rule => rule.kind === "reported")), snapshot => { delete snapshot.reportedChecks; });
  give(cases, dropRest);
  give(cases, shedWords);
}
