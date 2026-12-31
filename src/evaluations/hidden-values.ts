import { hasDuplicateJsonKeys } from "../json-keys";
import { OTLP_EVIDENCE_LIMITS, type EvidenceAttribute, type EvidenceValue, type OtlpEvidence } from "../spans/otlp-evidence";
import { redactNestedText, redactText } from "../verification/serialization";
import { holdsMask } from "./checks/masks";
import { receiptOf } from "./long-attributes";
import { UNAVAILABLE_EVIDENCE, type SnapshotSpan } from "./protocol";
import { isSensitiveName, sanitizeSnapshotText } from "./snapshot-text";

/**
 * Where a value stands. `evidence` is what a check can send, and there the rules for short values hold without an exception. Elsewhere some
 * names are harmless, each only in its own place, because an agent uses the same names for credentials.
 */
type Place = "evidence" | "step" | "model" | "frame" | "metadata" | "tools" | "logprobs";
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);

/** Counts of tokens have names that look like credentials, so only a number counts as one. */
const USAGE = /(?:^|[._-])(?:input|output|prompt|completion|candidates|total|max|min|cached?|reasoning|thinking|read|write|creation|audio|text|image|num|new|budget|prediction)_tokens(?:$|[._-])|(?:^|[._-])tokens?_(?:count|usage|detail)s?$/i;
const KIND = /^(?:TEXT|IMAGE|AUDIO|VIDEO|DOCUMENT)$/;
const isCount = (value: unknown): boolean => typeof value === "number" || Array.isArray(value) && value.every(isCount) || isFields(value) && Object.entries(value).every(([key, inner]) => inner === null || isCount(inner) || key === "modality" && KIND.test(String(inner)));
const isId = (value: unknown) => typeof value === "string" || typeof value === "number";
const SESSION = /^session[-_]?id$/i;
/** Exporters repeat the ID of the session beside every step. */
const SESSION_ATTRIBUTE = /^(?:(?:ai\.telemetry|langsmith|langfuse\.(?:trace|observation))\.metadata\.session_?id|traceloop\.association\.properties\.session_?id|langsmith\.trace\.session_id|gcp\.vertex\.agent\.session_id)$/i;
const METADATA = /^(?:metadata|(?:langfuse\.(?:trace|observation)|langsmith|ai\.telemetry)\.metadata|traceloop\.association\.properties)$/;
const FRAME = /^traceloop\.entity\.(?:input|output)$/;
const TOOLS = /^(?:gen_ai\.tool\.definitions|gen_ai\.request\.tools|ai\.prompt\.tools|lk\.function_tools|llm\.request\.tools|llm\.request\.functions\.\d+\.parameters|llm\.tools\.\d+\.tool\.json_schema)$/;
/** What a tool was given or gave back, in a message or in an attribute of its own. */
const TOOL_VALUE = /(?:^|\.)(?:arguments|args|input|parameters|content|result|response|(?:function|tool)_?response)$/i, TOOL_FIELD = /^(?:arguments|args|input|parameters|result|(?:function|tool)_?response)$/i;
const TOOL_MESSAGE = /tool_?(?:result|call_response)|(?:function|tool)_call_output/i;
const LOGPROBS = /^(?:top_)?logprobs(?:_?result)?$/i;
const DECLARED = new Set(["properties", "$defs", "definitions"]);
/** What a schema can say about a field without giving it a value. A `$ref` is not among them, because its definition stands elsewhere. */
const isText = (value: unknown) => typeof value === "string", isNumber = (value: unknown) => typeof value === "number", isFlag = (value: unknown) => typeof value === "boolean";
const isKind = (value: unknown): boolean => isText(value) && /^(?:string|number|integer|boolean|object|array|null)$/i.test(value as string) || Array.isArray(value) && value.every(isKind);
const isSchema = (value: unknown): boolean => isFlag(value) || isFields(value) && Object.entries(value).every(([key, inner]) => SCHEMA_WORDS.get(key)?.(inner) ?? false);
const areSchemas = (value: unknown): boolean => Array.isArray(value) ? value.every(isSchema) : isFields(value) && Object.values(value).every(isSchema);
const SCHEMA_WORDS = new Map<string, (value: unknown) => boolean>([
  ["type", isKind], ["default", value => value === null], ["required", value => Array.isArray(value) && value.every(isText)], ["items", value => isSchema(value) || Array.isArray(value) && areSchemas(value)],
  ...["title", "description", "format", "pattern"].map(key => [key, isText] as const), ...["nullable", "uniqueItems"].map(key => [key, isFlag] as const),
  ...["minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum"].map(key => [key, isNumber] as const), ...["additionalProperties", "additionalItems", "contains", "propertyNames", "not"].map(key => [key, isSchema] as const),
  ...["properties", "patternProperties", "$defs", "definitions", "anyOf", "oneOf", "allOf", "prefixItems"].map(key => [key, areSchemas] as const),
]);
const declaresOnly = (value: unknown): boolean => isFields(value) && ["type", "anyOf", "oneOf", "allOf"].some(key => Object.hasOwn(value, key)) && isSchema(value);

/** How JSON begins, also inside a quoted text. A text that begins so and cannot be parsed was cut or broken, and what it lost is not known. */
const JSON_START = /^(?:"\s*)?(?:\{\s*\\*["}]|\[\s*(?:\\*[[{"\]]|(?:-?\d[\d.]*|true|false|null)\s*,))/;
const NAMED_VALUE = /["']([\w.-]{1,64})\\*["']\s*:(\s*\d+(?![\w.]))?/g;
const MAX_DEPTH = 32, MAX_NODES = 20_000;
interface Budget { nodes: number }

function hidesText(text: string, place: Place, budget: Budget, depth: number): boolean {
  if (UNAVAILABLE_EVIDENCE.test(text) || redactNestedText(text) !== text) return true;
  const trimmed = text.trim(), isStructure = JSON_START.test(trimmed);
  if (isStructure || trimmed.startsWith('"') && trimmed.endsWith('"')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { if (isStructure) return true; }
    // JSON inside a text is whatever somebody wrote, except in a list of tools, where libraries quote every tool.
    if (parsed !== undefined) return hasDuplicateJsonKeys(trimmed) || hides(parsed, depth === 0 || place === "tools" || place === "evidence" ? place : "step", budget, depth + 1);
  }
  return holdsMask(text) || [...text.matchAll(NAMED_VALUE)].some(([, key, count]) => isSensitiveName(key) && !(count && USAGE.test(key)));
}
function hides(value: unknown, place: Place, budget: Budget, depth: number): boolean {
  if (++budget.nodes > MAX_NODES || depth > MAX_DEPTH) return true;
  if (typeof value === "string") return hidesText(value, place, budget, depth);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => hides(item, place, budget, depth + 1));
  const fields = value as Fields, at = place === "model" && (TOOL_MESSAGE.test(String(fields.type)) || fields.role === "tool") ? "step" : place;
  return Object.entries(fields).some(([key, inner]) => {
    if (at === "tools" && DECLARED.has(key) && isFields(inner)) return Object.entries(inner).some(([name, field]) => isSensitiveName(name) && !declaresOnly(field) || hides(field, at, budget, depth + 1));
    return isSensitiveName(key) && !isHarmless(key, inner, fields, at) || hides(inner, placeBelow(key, at, depth), budget, depth + 1);
  });
}
function isHarmless(key: string, value: unknown, holder: Fields, place: Place): boolean {
  if (place === "evidence" || redactText(key) !== key) return false;
  if (value === null || USAGE.test(key) && isCount(value)) return true;
  if (place === "metadata") return SESSION.test(key) && isId(value);
  if (place === "logprobs") return key === "token" && ["logprob", "log_probability", "logProbability"].some(name => typeof holder[name] === "number");
  // What a model signs its thoughts with opens nothing.
  return place === "model" && typeof value === "string" && (/^thought_?signature$/i.test(key) || key === "signature" && /^(?:thinking|reasoning)$/.test(String(holder.type)));
}
function placeBelow(key: string, place: Place, depth: number): Place {
  if (place === "frame") return key === "metadata" && depth === 1 ? "metadata" : "step";
  if (place === "metadata") return "step";
  if (place !== "model") return place;
  // The request to a model lists its tools at the top, or below its configuration.
  if (depth <= 2 && (key === "tools" || key === "functions")) return "tools";
  return LOGPROBS.test(key) ? "logprobs" : TOOL_FIELD.test(key) ? "step" : "model";
}
function hidesAttribute(key: string, value: unknown, type: SnapshotSpan["span_type"], budget: Budget): boolean {
  if (isSensitiveName(key) && !isHarmless(key, value, {}, "step") && !(SESSION_ATTRIBUTE.test(key) && isId(value))) return true;
  const isOutside = type !== "TOOL_CALL" && type !== "AGENT_ROOT";
  return hides(value, METADATA.test(key) ? "metadata" : type === "TOOL_CALL" ? "step" : TOOLS.test(key) ? "tools" : FRAME.test(key) ? isOutside ? "frame" : "step" : TOOL_VALUE.test(key) ? "step" : "model", budget, 0);
}

/** A receipt replaces the value of every sensitive field, also when it is only a number of tokens, so it never shows that such a value was harmless. */
function hidesInReceipt(receipt: string, stored: Fields, budget: Budget): boolean {
  if (!receipt) return false;
  const { attributes = [], resource, scope, events = [], links = [], status, traceState, droppedAttributesCount, droppedEventsCount, droppedLinksCount, capture } = JSON.parse(receipt) as Partial<OtlpEvidence>;
  const beside = [...events, ...links], own = [...attributes, ...resource?.attributes ?? [], ...scope?.attributes ?? []];
  if (droppedAttributesCount || droppedEventsCount || droppedLinksCount || capture?.droppedAttributes || capture?.droppedEvents || capture?.droppedLinks || [resource, scope, ...beside].some(source => source?.droppedAttributesCount)) return true;
  // A long list is cut without a mark in its place.
  if (beside.length && (capture?.truncatedValues ?? 0) > receipt.split("[TRUNCATED]").length - 1) return true;
  if ([status?.message, traceState, ...events.map(event => event.name), ...links.map(link => link.traceState)].some(text => text && hidesText(text, "step", budget, 0))) return true;
  const read = ({ key, value }: EvidenceAttribute) => hidesAttribute(key, plain(value), "TOOL_CALL", budget);
  // The attributes are stored in full beside the receipt, but of several with one name only the last.
  const times = new Map<string, number>();
  for (const { key } of own) times.set(key, (times.get(key) ?? 0) + 1);
  const isEmpty = ({ value }: EvidenceAttribute) => "stringValue" in value && value.stringValue === "[UNAVAILABLE]";
  return beside.some(source => source.attributes.some(read)) || own.some(attribute => (times.get(attribute.key)! > 1 || !Object.hasOwn(stored, attribute.key) && !isEmpty(attribute)) && read(attribute));
}
/** A name that a list of fields repeats must not hide the first value, so the fields stay a list. */
function plain(value: EvidenceValue): unknown {
  if ("arrayValue" in value) return value.arrayValue.values.length >= OTLP_EVIDENCE_LIMITS.valueItems ? "[TRUNCATED]" : value.arrayValue.values.map(plain);
  if ("kvlistValue" in value) return value.kvlistValue.values.map(({ key, value: inner }) => ({ [key]: plain(inner) }));
  return "intValue" in value ? Number(value.intValue) : Object.values(value)[0];
}

/**
 * Whether the recorded text of a run was read to its end and holds nothing that is hidden or looks like a credential. False
 * also when that cannot be said, because a value is too large to read, was dropped or is cut JSON. It has to be asked before
 * anything is shortened: the state of a value says why it is missing, not what it held. `chosen` is the step that gave the reply.
 */
export function holdsNothingHidden(spans: readonly SnapshotSpan[], chosen: string | null): boolean {
  return spans.every(row => {
    const budget = { nodes: 0 }, receipt = receiptOf(row), attributes = row.whole ? row.whole.attributes : row.attributes;
    if (row.shortened || row.unavailable?.input || row.unavailable?.output || row.unavailable?.attributes && !row.whole || receipt === null || attributes === null && row.whole) return false;
    try {
      const stored: unknown = attributes === null ? {} : JSON.parse(attributes);
      if (!isFields(stored) || attributes !== null && hasDuplicateJsonKeys(attributes) || Object.entries(stored).some(([key, value]) => hidesAttribute(key, value, row.span_type, budget))) return false;
      const isEvidence = row.span_type === "TOOL_CALL" || row.span_type === "AGENT_ROOT" || row.id === chosen;
      const hidesPayload = (text: string | null) => {
        if (text === null) return false;
        if (isEvidence) { const { value, redacted } = sanitizeSnapshotText(text); return redacted || value === null || hidesText(text, "evidence", budget, 0); }
        // A step often repeats one of its attributes, which was read above in its place.
        return !Object.values(stored).includes(text) && hidesText(text, row.span_type === "LLM_GENERATION" ? "model" : "step", budget, 0);
      };
      return !hidesText(row.name, "step", budget, 0) && !hidesPayload(row.input_payload) && !hidesPayload(row.output_payload) && !hidesInReceipt(receipt, stored, budget);
    } catch { return false; }
  });
}
