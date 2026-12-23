import { OTLP_EVIDENCE_LIMITS, type EvidenceEvent, type EvidenceValue } from "../spans/otlp-evidence";
import { readCaptureReceipt } from "../spans/adapters/capture-visibility";
import { sanitizeWithReport } from "../verification/serialization";
import { hasDuplicateJsonKeys } from "../json-keys";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type CaseResult, type ReportedCheck, type Rule, type Snapshot, type SnapshotSpan, type ToolResultEvidence } from "./protocol";
import { toolCoverageGap, type ToolEvidenceSpan } from "./requested-tools";
import { isToolName } from "./validation-primitives";

export const SNAPSHOT_EXTRAS_READY = true;
const encoder = new TextEncoder();
const size = (value: unknown) => encoder.encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;

/** What the snapshot already worked out for each span. `text` is the cleaned payload, or null when it cannot be kept. */
export interface CapturedSpan {
  row: SnapshotSpan; complete: boolean; output: string | null; outputSource: ToolResultEvidence["source"];
  attributes: Record<string, unknown>; ancestors: readonly string[];
  /** The span as the older tool checks see it: its attributes, without payloads and events. */
  request: ToolEvidenceSpan;
}
export type CleanText = (value: unknown) => { value: string | null; redacted: boolean; truncated: boolean };

/**
 * Adds the evidence that newer checks read. It runs after the snapshot has been fitted to its limit and only uses the
 * room that is left, so it can never push out evidence that older checks rely on. Nothing here marks the snapshot as cut:
 * the state of a tool result stays on its own call, and a large result does not make a healthy run unusable.
 */
export function addSnapshotExtras(snapshot: Snapshot, spans: readonly CapturedSpan[], clean: CleanText): Snapshot {
  let room = L.MAX_SNAPSHOT - size(snapshot);
  const add = <K extends "toolInventory" | "modelCalls" | "reportedChecks">(key: K, value: Snapshot[K]): boolean => {
    const cost = size({ [key]: value });
    if (cost > room) return false;
    snapshot[key] = value; room -= cost;
    return true;
  };
  if (requestsAreMatched(spans)) add("toolInventory", "reconciled");
  add("modelCalls", snapshot.complete ? countModelCalls(spans) : null);
  const reported = readReportedChecks(spans, clean);
  while (!add("reportedChecks", reported) && reported.items.length) { reported.items.pop(); reported.complete = false; }

  const byId = new Map(spans.map(span => [span.row.id, span]));
  let total = 0;
  for (const tool of snapshot.tools) {
    const span = byId.get(tool.spanId);
    if (!span) continue;
    let result = readResult(span, clean);
    const bytes = result.status === "available" ? size(result.value) : 0;
    if (total + bytes > L.MAX_TOOL_RESULT_TOTAL_BYTES || cost(result) > room) result = shed(result);
    else total += bytes;
    if (cost(result) > room) continue;
    tool.result = result; room -= cost(result);
  }
  return snapshot;
}

/** Events that hold a reply. The others repeat the prompt, with the tools that earlier turns asked for. */
const REPLY_EVENTS = new Set(["gen_ai.choice", "gen_ai.content.completion", "gen_ai.client.inference.operation.details"]);
const NOT_A_REPLY = /(?:^|\.)(?:input|prompt|request|system)/;
const REPLY_KEYS = /^(?:gen_ai\.output\.messages|ai\.response\.toolCalls|lk\.response\.function_calls|output\.value|traceloop\.entity\.output|runphantom\.output|gen_ai\.completion(?:\.\d+\.content)?)$/;

/**
 * Whether every tool that the model asked for has a step. Older checks read only attributes, and trust a trace that
 * records some tools even when a reply is cut. Newer checks also need every reply to be readable, wherever it was captured.
 */
function requestsAreMatched(spans: readonly CapturedSpan[]): boolean {
  if (toolCoverageGap(spans.map(span => span.request))) return false;
  const models = spans.filter(({ row }) => row.span_type === "LLM_GENERATION");
  // Without a recorded reply, the output of the run is the only place that can show a request.
  const replying = new Set(models.length && models.every(hasReply) ? models : [...models, ...spans.filter(({ row }) => row.span_type !== "TOOL_CALL" && row.span_type !== "LLM_GENERATION" && !row.parent_span_id)]);
  let readable = true;
  const merged = spans.map((span): ToolEvidenceSpan => {
    if (!replying.has(span)) return span.request;
    const { row, output, request } = span, attributes = replyAttributes(span), events = readReplyEvents(row);
    if (!attributes || row.unavailable?.output || row.output_payload !== null && output === null || !events) { readable = false; return request; }
    const recorded = Object.entries(attributes).flatMap(([key, value]) => REPLY_KEYS.test(key) ? [value] : []);
    // The payload is then only the text of that reply, and a reply may talk about tools.
    const payload = recorded.some(isStructured) ? null : output, replies = [...recorded, payload, ...events];
    if (replies.some(isUnreadable)) { readable = false; return request; }
    // These names are read as further descriptions of the same reply, so a request in several places counts once.
    return { ...request, type: "LLM_GENERATION", attributes: { ...attributes, "gen_ai.completion.998.content": JSON.stringify(decoded(events)), "gen_ai.completion.999.content": JSON.stringify(decoded(payload)) } };
  });
  return readable && !toolCoverageGap(merged);
}
const hasReply = (span: CapturedSpan) => span.output !== null || !!readReplyEvents(span.row)?.length
  || Object.keys(replyAttributes(span) ?? {}).some(key => /finish|stop_reason|completion|output|tool_?calls|response\.(?:text|object)/i.test(key) && !/usage|token|request|input|\.type$/i.test(key));
/** Returns null when the attributes cannot be read. */
function replyAttributes({ row, attributes, request }: CapturedSpan): Record<string, unknown> | null {
  if (request.attributes) return attributes;
  const kept = row.reply?.attributes;
  return kept && !hasDuplicateJsonKeys(kept) ? JSON.parse(kept) as Record<string, unknown> : null;
}
const receiptOf = ({ reply, unavailable, otlp_evidence }: SnapshotSpan) => reply ? reply.receipt : unavailable?.otlpEvidence ? null : otlp_evidence ?? "";
/** Returns null when part of a reply may be missing. */
function readReplyEvents(row: SnapshotSpan): Array<Record<string, unknown>> | null {
  const raw = receiptOf(row);
  if (raw === null) return null;
  if ( !/"gen_ai\.(?:choice|content\.completion|client\.inference)|"dropped(?:Events|EventsCount|AttributesCount)":[1-9]/.test(raw)) return [];
  const evidence = size(raw) > OTLP_EVIDENCE_LIMITS.bytes ? undefined : readCaptureReceipt(raw);
  if (!evidence || evidence.capture.droppedEvents || evidence.droppedEventsCount || evidence.droppedAttributesCount) return null;
  const events = evidence.events.filter(event => REPLY_EVENTS.has(event.name));
  return events.some(event => event.droppedAttributesCount) ? null
    : events.map(event => Object.fromEntries(event.attributes.filter(({ key }) => !NOT_A_REPLY.test(key)).map(({ key, value }) => [key, plain(value) ?? value])));
}
function isStructured(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try { const parsed: unknown = JSON.parse(value); return parsed !== null && typeof parsed === "object"; } catch { return false; }
}
/** Half a JSON document can hide a request, and so can text in a form that nobody parses here. Prose cannot. */
function isUnreadable(value: unknown): boolean {
  if (value && typeof value === "object") return Object.values(value).some(isUnreadable);
  if (typeof value !== "string") return false;
  if (UNAVAILABLE_EVIDENCE.exec(value)?.[0] === value.trim()) return true;
  try { JSON.parse(value); return false; } catch { return isCut(value) || /["']?(?:tool_?calls?|tool_?use|function_?call)["']?\s*:|["'](?:tool_?calls?|tool_?use|function_?call)["']/i.test(value); }
}
/** Whether text that starts as JSON ends before its brackets close. JSON followed by a sentence is whole. */
function isCut(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  let depth = 0, quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) { if (character === "\\") index++; else if (character === '"') quoted = false; }
    else if (character === '"') quoted = depth > 0;
    else if (character === "[" || character === "{") depth++;
    else if ((character === "]" || character === "}") && depth) depth--;
  }
  return depth > 0;
}
/** Some exporters write JSON inside a JSON string. */
function decoded(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (typeof value === "string") { try { const inner: unknown = JSON.parse(value); return inner && typeof inner === "object" || typeof inner === "string" ? decoded(inner, depth + 1) : value; } catch { return value; } }
  if (Array.isArray(value)) return value.map(item => decoded(item, depth + 1));
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decoded(item, depth + 1)])) : value;
}
const cost = (result: ToolResultEvidence) => size({ result });
const shed = ({ source }: ToolResultEvidence): ToolResultEvidence => ({ status: "shed", source, format: null, value: null });

/** SDKs that wrap a model call in a span of their own name the inner one after it: ai.generateText and ai.generateText.doGenerate. */
function countModelCalls(spans: readonly CapturedSpan[]): number | null {
  const calls = new Map(spans.filter(span => span.row.span_type === "LLM_GENERATION").map(span => [span.row.id, span]));
  const wrappers = new Set<string>();
  const enclosing = ({ ancestors }: CapturedSpan) => ancestors.flatMap(id => calls.get(id) ?? []);
  for (const call of calls.values()) for (const outer of enclosing(call)) {
    const inner = replyAttributes(call)?.["ai.operationId"], name = replyAttributes(outer)?.["ai.operationId"];
    if (typeof inner === "string" && typeof name === "string" && inner.startsWith(`${name}.`)) wrappers.add(outer.row.id);
  }
  const real = [...calls.values()].filter(call => !wrappers.has(call.row.id));
  // Any other nesting may describe one request twice, so the count is unknown.
  return real.some(call => enclosing(call).some(outer => !wrappers.has(outer.row.id))) ? null : real.length;
}

/** Half a JSON document is not the text a tool returned. A log line that starts with a bracket is. */
const CUT_JSON = /^\s*(?:\{\s*"|\[\s*[{[])/;
function readResult({ row, complete, output, outputSource: source }: CapturedSpan, clean: CleanText): ToolResultEvidence {
  const unavailable = (status: Exclude<ToolResultEvidence["status"], "available">): ToolResultEvidence => ({ status, source, format: null, value: null });
  if (!complete) return unavailable("incomplete");
  if (row.unavailable?.output || row.unavailable?.attributes) return unavailable("withheld");
  if (output === null) return unavailable(row.output_payload === null ? "missing" : "withheld");
  if (typeof output !== "string") return unavailable("invalid");
  const safe = clean(output);
  if (safe.redacted) return unavailable("redacted");
  if (safe.value === null || safe.truncated || size(safe.value) > L.MAX_TOOL_RESULT_BYTES) return unavailable("truncated");
  try {
    const { value, redacted, truncation } = sanitizeWithReport(parseUniqueJsonEvidence(safe.value));
    return redacted ? unavailable("redacted") : truncation ? unavailable("truncated") : { status: "available", source, format: "json", value };
  } catch (error) {
    if (error instanceof LossyJsonNumberError) return unavailable("truncated");
    return error instanceof DuplicateJsonKeyError || CUT_JSON.test(safe.value) ? unavailable("invalid") : { status: "available", source, format: "text", value: safe.value };
  }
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
const readsResults = (rule: Rule) => (rule.kind === "value" || rule.kind === "shape") && rule.from.in === "toolResult";
/**
 * Makes an experiment fit its limit by giving up evidence that no older check reads. Cases whose checks do not read
 * tool results lose them first. A dataset that fitted before these fields existed always fits.
 */
export function fitSnapshotExtras<T extends FrozenCase>(cases: readonly T[], limit: number): void {
  let total = size(cases.map(item => ({ case: item.case, snapshot: item.snapshot })));
  const reads = (item: T) => item.case.rules.some(readsResults), unread = cases.filter(item => !reads(item)), read = cases.filter(reads);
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
  const dropRest = (snapshot: Snapshot) => { delete snapshot.reportedChecks; delete snapshot.modelCalls; delete snapshot.toolInventory; };
  for (const change of [shedResults, dropResults]) { give(unread, change); give(read, change); }
  give(cases.filter(item => !item.case.rules.some(rule => rule.kind === "reported")), snapshot => { delete snapshot.reportedChecks; });
  give(cases, dropRest);
}
