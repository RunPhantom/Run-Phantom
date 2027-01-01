import { OTLP_EVIDENCE_LIMITS, type EvidenceEvent, type EvidenceValue } from "../spans/otlp-evidence";
import { readCaptureReceipt } from "../spans/adapters/capture-visibility";
import { sanitizeWithReport, type SerializationLimits } from "../verification/serialization";
import { receiptOf } from "./long-attributes";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type CaseResult, type ReportedCheck, type Rule, type Snapshot, type SnapshotSpan, type ToolResultEvidence } from "./protocol";
import type { SchemaVerdict } from "./json-schema";
import { forbidsText } from "./checks/absent-text";
import { isCardRecord, keepForJudge } from "./card-records";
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
/** Bytes of one result and the limits inside it. */
interface ResultLimits { one: number; inside?: SerializationLimits }
/** What a run keeps in any case. `addLongResults` only ever adds to it, so a full experiment can take that away again and nothing else changes. */
const SHORT = { one: 4 * 1024, together: 16 * 1024 }, LONG: ResultLimits = { one: L.MAX_TOOL_RESULT_BYTES, inside: STEP_VALUE_LIMITS };
export type CleanText = (value: unknown) => { value: string | null; redacted: boolean; truncated: boolean };

/**
 * Adds the evidence that newer checks read. It runs after the snapshot has been fitted to its limit and only uses the
 * room that is left, so it can never push out evidence that older checks rely on. Nothing here marks the snapshot as cut:
 * the state of a tool result stays on its own call, and a large result does not make a healthy run unusable.
 */
export function addSnapshotExtras(snapshot: Snapshot, earlier: NonNullable<Snapshot["earlierText"]>, spans: readonly CapturedSpan[], clean: CleanText, limit: number = L.MAX_SNAPSHOT): Snapshot {
  let room = limit - size(snapshot);
  const add = <K extends "toolInventory" | "modelCalls" | "repeatedModelCalls" | "reportedChecks">(key: K, value: Snapshot[K]): boolean => {
    const cost = size({ [key]: value });
    if (cost > room) return false;
    snapshot[key] = value; room -= cost;
    return true;
  };
  add("toolInventory", "reconciled");
  if (holdsMask(snapshot.output.value)) {
    snapshot.output.masked = true;
    // Without room for the mark, the response must not decide anything.
    if (size(snapshot) > limit) { delete snapshot.output.masked; snapshot.output.complete = false; }
  }
  keepEarlierText(snapshot, earlier, limit);
  markRepeats(snapshot, spans, limit);
  room = limit - size(snapshot);
  const counted = snapshot.complete ? countModelCalls(spans) : null;
  // Without room for the doubt, the number must not stand alone.
  add("modelCalls", counted?.repeats && !add("repeatedModelCalls", counted.repeats) ? null : counted?.calls ?? null);
  const reported = readReportedChecks(spans, clean);
  while (!add("reportedChecks", reported) && reported.items.length) { reported.items.pop(); reported.complete = false; }

  const byId = new Map(spans.map(span => [span.row.id, span]));
  let total = 0;
  for (const tool of snapshot.tools) {
    const span = byId.get(tool.spanId);
    if (!span) continue;
    if (!tool.error && recordsProblem(span)) {
      const mark = size({ problem: true });
      // Without room for the mark, the result is left out as well, so that this call cannot count as one that worked.
      if (mark > room) continue;
      tool.problem = true; room -= mark;
    }
    let result = readResult(span, clean, SHORT);
    const bytes = result.status === "available" ? size(result.value) : 0;
    if (total + bytes > SHORT.together || cost(result) > room) result = shed(result);
    else total += bytes;
    if (cost(result) > room) continue;
    tool.result = result; room -= cost(result);
  }
  uncompared.set(snapshot.tools, target => compareDeclared(target, spans, clean));
  return snapshot;
}
/** Puts longer results in the place of those that a run had to leave out. Has to run last, because they count for no other limit. */
export function addLongResults(snapshot: Snapshot, spans: readonly CapturedSpan[], clean: CleanText): Snapshot {
  const byId = new Map(spans.map(span => [span.row.id, span]));
  let total = snapshot.tools.reduce((sum, { result }) => sum + (result?.status === "available" ? size(result.value) : 0), 0), room = L.MAX_SNAPSHOT_WITH_RESULTS - size(snapshot);
  // A result that was dropped for want of room is shorter than one that was too long, so more of them fit.
  for (const left of ["shed", "truncated"] as const) for (const tool of snapshot.tools) {
    const span = byId.get(tool.spanId);
    if (tool.result?.status !== left || !span) continue;
    const read = readResult(span, clean, LONG);
    if (read.status !== "available") continue;
    const result: ToolResultEvidence = { ...read, long: left }, bytes = size(result.value), more = cost(result) - cost(tool.result);
    if (total + bytes > L.MAX_TOOL_RESULT_TOTAL_BYTES || more > room) continue;
    tool.result = result; total += bytes; room -= more;
  }
  return snapshot;
}
/** Reads results again that were hidden only for a record about a card. Runs last, and changes nothing in the snapshot. */
export function readCardsForJudge(snapshot: Snapshot, spans: readonly CapturedSpan[], clean: CleanText): void {
  const byId = new Map(spans.map(span => [span.row.id, span]));
  let total = snapshot.tools.reduce((sum, { result }) => sum + (result?.status === "available" ? size(result.value) : 0), 0);
  for (const { spanId, result } of snapshot.tools) {
    const span = byId.get(spanId);
    if (result?.status !== "redacted" || !span) continue;
    const read = readResult(span, clean, LONG, isCardRecord), bytes = size(read.value);
    if (read.status !== "available" || total + bytes > L.MAX_TOOL_RESULT_TOTAL_BYTES) continue;
    keepForJudge(result, read); total += bytes;
  }
}
/** The same run as it was before `addLongResults`, also when it was saved in between. */
export function withoutLongResults(snapshot: Snapshot): Snapshot {
  return { ...snapshot, tools: snapshot.tools.map(tool => tool.result?.long ? { ...tool, result: { status: tool.result.long, source: tool.result.source, format: null, value: null } } : tool) };
}

/** Comparing takes too long to do for every run that somebody opens, so it waits here until a check asks. */
const uncompared = new WeakMap<Snapshot["tools"], (snapshot: Snapshot) => void>();
/** Has to run before a snapshot is judged or saved. It lets go of the trace, so a later call changes nothing. */
export function addDeclared(snapshot: Snapshot, isNeeded: boolean): void {
  const compare = uncompared.get(snapshot.tools);
  uncompared.delete(snapshot.tools);
  if (isNeeded) compare?.(snapshot);
}
function compareDeclared(snapshot: Snapshot, spans: readonly CapturedSpan[], clean: CleanText): void {
  const ids = new Map(spans.map(({ row, attributes }) => [row.id, stepCallId(attributes)]));
  const requests = spans.flatMap(({ row, attributes, output }) => row.span_type === "LLM_GENERATION" && attributes
    ? readRequests(attributes, output, modelEvents(receiptOf(row))?.events ?? []).map(({ id, ...request }) => ({ ...request, id: callId(id), spanId: row.id })) : []);
  const found = compareWithDeclared(snapshot.tools.map(tool => ({ tool, id: ids.get(tool.spanId) ?? ids.get(tool.sameCallAs ?? "") ?? null })), requests, spans.map(({ attributes }) => attributes));
  const safe = (verdict: SchemaVerdict): SchemaVerdict => verdict.fits !== "no" ? verdict : { fits: "no", problems: verdict.problems.map(problem => clean(problem).value ?? "A field with a masked name does not fit") };
  for (const [tool, verdict] of found.steps) tool.declared = safe(verdict);
  if (found.requests.length) snapshot.otherRequests = found.requests.map(({ declared, ...request }) => ({ ...request, declared: safe(declared) }));
  // A part of the verdicts could pass a run that another part would fail.
  if (size(withoutLongResults(snapshot)) > L.MAX_SNAPSHOT) dropDeclared(snapshot);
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
function markRepeats(snapshot: Snapshot, spans: readonly CapturedSpan[], limit: number): void {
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
  // Without room for the marks, nobody may count these calls.
  if (size(snapshot) > limit) { for (const tool of snapshot.tools) delete tool.sameCallAs; if (snapshot.toolInventory) snapshot.toolInventory = "shed"; }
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

function readResult({ row, complete, output, outputSource: source, attributes }: CapturedSpan, clean: CleanText, limits: ResultLimits, isHarmless?: typeof isCardRecord): ToolResultEvidence {
  const unavailable = (status: Exclude<ToolResultEvidence["status"], "available">): ToolResultEvidence => ({ status, source, format: null, value: null });
  if (!complete) return unavailable("incomplete");
  if (row.unavailable?.output || row.unavailable?.attributes) return unavailable("withheld");
  if (output === null) return unavailable(row.output_payload === null ? "missing" : "withheld");
  if (typeof output !== "string") return unavailable("invalid");
  const safe = clean(output);
  if (safe.redacted) return unavailable("redacted");
  if (safe.value === null || safe.truncated || size(safe.value) > limits.one) return unavailable("truncated");
  const read = (text: string, inside = false): ToolResultEvidence => {
    try {
      const parsed = parseUniqueJsonEvidence(text), framed = !inside && attributes ? framedResult(attributes, parsed) : null;
      if (typeof framed?.content === "string") {
        const inner = clean(framed.content);
        return inner.redacted ? unavailable("redacted") : inner.value === null || inner.truncated ? unavailable("truncated") : read(inner.value, true);
      }
      const { value, redacted, truncation } = sanitizeWithReport(framed ? framed.content : parsed, { limits: limits.inside, isHarmless });
      return redacted ? unavailable("redacted") : truncation ? unavailable("truncated") : { status: "available", source, format: "json", value };
    } catch (error) {
      if (error instanceof LossyJsonNumberError) return unavailable("truncated");
      return error instanceof DuplicateJsonKeyError || isCutJson(text) ? unavailable("invalid") : { status: "available", source, format: "text", value: text };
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
const readsWords = (rule: Rule) => rule.kind === "rubric" || forbidsText(rule);
const readsResults = (rule: Rule) => rule.kind === "rubric" ? rule.evidence?.toolResults === true : rule.kind === "calls" ? rule.calls.some(call => call.succeeded) : (rule.kind === "value" || rule.kind === "shape") && rule.from.in === "toolResult";
/**
 * Makes an experiment fit its limit by giving up evidence that no older check reads. Long results go first, run by run,
 * beginning with the runs that have the most of them. `shedUnread` comes next, so a check that is added later can still find
 * what no check reads yet. Cases whose checks do not read tool results lose them before the others.
 * A dataset that fitted before these fields existed always fits.
 */
export function fitSnapshotExtras<T extends FrozenCase>(cases: readonly T[], limit: number, shedUnread?: () => void): void {
  const measure = () => size(cases.map(item => ({ case: item.case, snapshot: item.snapshot })));
  let total = measure();
  const reads = (item: T) => item.case.rules.some(readsResults), unread = cases.filter(item => !reads(item)), read = cases.filter(reads);
  const goBack = (item: T) => { const before = withoutLongResults(item.snapshot); return { item, before, saves: size(item.snapshot) - size(before) }; };
  for (const { item, before, saves } of total > limit ? [unread, read].flatMap(list => list.map(goBack).filter(({ saves }) => saves > 0).sort((a, b) => b.saves - a.saves)) : []) {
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
  const dropRest = (snapshot: Snapshot) => { dropDeclared(snapshot); delete snapshot.reportedChecks; delete snapshot.modelCalls; delete snapshot.repeatedModelCalls; delete snapshot.nothingHidden; if (snapshot.toolInventory) snapshot.toolInventory = "shed"; };
  for (const change of [shedResults, dropResults]) { give(unread, change); give(read, change); }
  // The mark stays, because nothing may take a missing text for one that nobody wrote.
  const shedWords = (snapshot: Snapshot) => { if (snapshot.earlierText?.items.length) snapshot.earlierText = { complete: false, items: [] }; };
  give(cases.filter(item => !item.case.rules.some(readsWords)), shedWords);
  give(cases.filter(item => !item.case.rules.some(rule => rule.kind === "reported")), snapshot => { delete snapshot.reportedChecks; });
  give(cases, dropRest);
  give(cases, shedWords);
}
