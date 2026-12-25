import { normalizeOtelId } from "./ids";
import { inferSpanType, type CaptureVisibilityV1 } from "./spans/adapters/capture-visibility";
import { eventFinishReasons, leavesRequestOpen, type SpanEventInput } from "./spans/adapters/library-messages";
import { surroundingPayload } from "./spans/adapters/library-spans";
import { outputCompletionEvidence } from "./spans/completion";
import { normalizeSpan } from "./spans/normalize";
import type { NormalizedSpan } from "./spans/normalized";
import { isCapturedCategoricalTag } from "./captured-tags";
import { SEARCH_FILTER_LIMITS } from "./search-protocol";
import { captureOtlpEvidence, type OtlpEvidence } from "./spans/otlp-evidence";

export interface ParsedSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string; spanType: string;
  status: string; inputPayload?: string; outputPayload?: string; startTimeMs: number;
  endTimeMs: number; durationMs: number; model?: string; provider?: string;
  inputTokens?: number; outputTokens?: number; attributes: Record<string, string | number | boolean | string[]>;
  eventId?: string; eventName?: string; userId?: string; convoId?: string;
  replayRunId?: string;
  /** Every replay ID on this step. More than one means that it names two calls. */
  replayRunIds: string[];
  /** The run that whoever started the sending process gave it. Its spans can name themselves differently. */
  processRunId?: string;
  otlpEvidence: OtlpEvidence;
  /**
   * SDK-agnostic typed view of this span. Computed via the adapter dispatcher
   * at ingest time so consumers (replay engine, UI, MCP tools) read typed
   * fields without re-parsing `input_payload` strings. See `src/spans/`.
   */
  normalized: NormalizedSpan;
  captureVisibility?: CaptureVisibilityV1;
}

/**
 * Flattens one OTLP AnyValue.
 *
 * The proto defines seven variants, not four. Dropping arrayValue and
 * kvlistValue silently loses whole attributes that real exporters emit —
 * `gen_ai.request.stop_sequences` and OpenInference's message lists are arrays,
 * and Traceloop nests association properties as a kvlist — so those spans
 * arrived with the attribute missing rather than with a value we could not
 * type. Composite variants are JSON-encoded because the span attribute map is
 * flat by design; a consumer that wants structure re-parses the string.
 */
function anyValue(v: any): string | number | boolean | undefined {
  const decoded = decodeAnyValue(v);
  return decoded !== null && typeof decoded === "object" ? JSON.stringify(decoded) : decoded;
}

function decodeAnyValue(v: any): any {
  if (!v || typeof v !== "object") return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  // Flattening rounded int64s or nonfinite doubles would certify invented
  // numbers/nulls as captured arguments. Keep their unavailability explicit.
  if (v.intValue !== undefined) {
    const integer = Number(v.intValue);
    return Number.isSafeInteger(integer) ? integer : "[UNAVAILABLE]";
  }
  if (v.doubleValue !== undefined) {
    return typeof v.doubleValue === "number" && Number.isFinite(v.doubleValue) ? v.doubleValue : "[UNAVAILABLE]";
  }
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue !== undefined) {
    return (v.arrayValue.values ?? []).map(decodeAnyValue);
  }
  if (v.kvlistValue !== undefined) {
    const obj: Record<string, unknown> = Object.create(null);
    for (const kv of v.kvlistValue.values ?? []) {
      if (typeof kv?.key !== "string") continue;
      const inner = decodeAnyValue(kv.value);
      if (inner !== undefined) obj[kv.key] = inner;
    }
    return obj;
  }
  if (v.bytesValue !== undefined) {
    return typeof v.bytesValue === "string" ? v.bytesValue : String(v.bytesValue);
  }
  return undefined;
}

const ID_KEYS = new Set(["runphantom.event.id", "ai.telemetry.metadata.runphantom.eventId", "traceloop.association.properties.event_id",
  "runphantom.conversation.id", "ai.telemetry.metadata.runphantom.convoId", "traceloop.association.properties.convo_id", "gen_ai.conversation.id", "session.id",
  "runphantom.replay.run_id", "ai.telemetry.metadata.runphantom.replayRunId", "ai.telemetry.metadata.runphantom.properties.replayRunId", "traceloop.association.properties.replayRunId"]);
/** An ID is only compared, so an int64 that a number cannot hold keeps its digits instead of becoming unavailable. */
function attributeValue(key: string, value: any): string | number | boolean | undefined {
  const digits: unknown = ID_KEYS.has(key) ? value?.intValue : undefined;
  return typeof digits === "string" && /^-?\d{1,19}$/.test(digits) && !Number.isSafeInteger(Number(digits)) ? digits : anyValue(value);
}

/** Traceloop can nest its association properties in one attribute. They are read as if each had its own. */
function withAssociations(attrs: any[]): any[] {
  const prefix = "traceloop.association.properties", keys = new Set(attrs.map((a: any) => a?.key));
  const nested = attrs.flatMap((a: any) => a?.key === prefix ? a.value?.kvlistValue?.values ?? [] : []).filter((a: any) => typeof a?.key === "string" && !keys.has(`${prefix}.${a.key}`));
  return nested.length ? [...attrs, ...nested.map((a: any) => ({ key: `${prefix}.${a.key}`, value: a.value }))] : attrs;
}

function getAttr(attrs: any[], key: string): string | number | boolean | undefined {
  const a = attrs?.find((x: any) => x.key === key);
  if (!a?.value) return undefined;
  return attributeValue(key, a.value);
}

function collectAttrs(
  attrs: any[] | undefined,
  into: Record<string, string | number | boolean>,
  unavailableTags = false,
): void {
  for (const a of attrs ?? []) {
    if (typeof a?.key !== "string") continue;
    if (unavailableTags && a.key === "tags") { into.tags = "[UNAVAILABLE]"; continue; }
    const v = attributeValue(a.key, a.value);
    if (v !== undefined) into[a.key] = v;
  }
}

// Only an explicit span tags array supplies complete membership evidence.
// Other composites and legacy JSON strings retain their scalar representation.
function capturedTags(attrs: any[], droppedAttributesCount: unknown): string[] | "[UNAVAILABLE]" | undefined {
  let wire: any, occurrences = 0;
  for (const attribute of attrs) if (attribute?.key === "tags") { occurrences++; wire = attribute.value; }
  if (occurrences > 1) return "[UNAVAILABLE]";
  if (!wire || typeof wire !== "object" || !Object.hasOwn(wire, "arrayValue")) return undefined;
  if (droppedAttributesCount !== undefined && (typeof droppedAttributesCount !== "number"
    || !Number.isSafeInteger(droppedAttributesCount) || droppedAttributesCount !== 0)) return "[UNAVAILABLE]";
  if (Object.keys(wire).length !== 1 || !wire.arrayValue || typeof wire.arrayValue !== "object"
    || Array.isArray(wire.arrayValue) || Object.keys(wire.arrayValue).some(key => key !== "values")) return "[UNAVAILABLE]";
  const values = Object.hasOwn(wire.arrayValue, "values") ? wire.arrayValue.values : [];
  if (!Array.isArray(values) || values.length > SEARCH_FILTER_LIMITS.tags) return "[UNAVAILABLE]";
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const tag = value?.stringValue;
    if (!value || Object.keys(value).length !== 1 || !isCapturedCategoricalTag(tag) || seen.has(tag)) return "[UNAVAILABLE]";
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

function first(attrs: any[], ...keys: string[]): string | number | boolean | undefined {
  for (const k of keys) { const v = getAttr(attrs, k); if (v !== undefined) return v; }
  return undefined;
}

const MAX_RESOURCE_RUN_ID = 128;
/**
 * OTEL_RESOURCE_ATTRIBUTES is the only way to name a run from outside without editing the agent. It describes the whole
 * process and never replaces an ID on a span. An unclear value names nothing instead of the wrong run.
 */
function resourceRunId(attrs: any[] | undefined): string | undefined {
  const values = (attrs ?? []).filter((a: any) => a?.key === "runphantom.event.id");
  const id: unknown = values.length === 1 ? values[0].value?.stringValue : undefined;
  return typeof id === "string" && id.trim() && id.length <= MAX_RESOURCE_RUN_ID ? id : undefined;
}

/** Unlike `status`, tells an explicit OK apart from the default, which says nothing about the outcome. */
function spanOutcome(code: number | string | undefined): "OK" | "ERROR" | "UNSET" {
  if (status(code) === "ERROR") return "ERROR";
  return Number(code) === 1 || /^(STATUS_CODE_)?OK$/i.test(String(code)) ? "OK" : "UNSET";
}

function status(code: number | string | undefined): string {
  // OTLP JSON requires numeric enums. Also accept named enums from exporters
  // using generic protobuf JSON so their errors do not silently become OK.
  if (typeof code === "string") {
    const name = code.toUpperCase();
    if (name === "STATUS_CODE_ERROR" || name === "ERROR") return "ERROR";
    if (name === "STATUS_CODE_OK" || name === "OK") return "OK";
    const numeric = Number(code);
    if (Number.isFinite(numeric)) return status(numeric);
    return "OK";
  }
  if (code === 1) return "OK";
  if (code === 2) return "ERROR";
  // OTel spec: UNSET is the default for ended spans that completed without
  // an explicit error. Instrumentation libraries are only supposed to call
  // setStatus(OK) to override an explicit ERROR — most (Vercel AI SDK,
  // Traceloop) leave successful spans at UNSET. Run Phantom only sees
  // ended spans (OTel exports on end), so coerce UNSET → OK so downstream
  // "is this run finished?" logic doesn't get stuck waiting for an explicit
  // OK that's never coming. Manual-SDK synthetic spans that legitimately
  // mean "still in flight" go through `upsertEventSpan` directly, not this
  // path, so their UNSET-during-begin signal is preserved.
  return "OK";
}

/** OpenTelemetry sets `error.type` only when an operation ended with an error, so it decides when the exporter left the status unset. */
function endedOutcome(code: number | string | undefined, errorType: unknown): "OK" | "ERROR" | "UNSET" {
  const stated = spanOutcome(code);
  return stated === "UNSET" && typeof errorType === "string" && errorType.trim() ? "ERROR" : stated;
}

// The value was cast, not checked, so an exporter sending this attribute as a
// string wrote that string straight into a REAL column — every later duration
// sort, sum and format then operated on text.
function numericAttr(value: string | number | boolean | undefined): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Why a span failed, or undefined when it did not. Successful spans also carry events with a `message`, such as the
 * reply in `gen_ai.choice` or a log line, and adapters treat any message found here as a failed call.
 */
function spanErrorMessage(spanStatus: any, events: readonly SpanEventInput[], errorType: unknown): string | undefined {
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  const described = text(spanStatus?.message);
  if (described) return described;
  const outcome = endedOutcome(spanStatus?.code, errorType);
  if (outcome !== "OK") {
    const exceptions = events.filter(({ name, attributes }) => name === "exception" || attributes["exception.message"] !== undefined || attributes["exception.type"] !== undefined);
    // A type alone says too little to call a step failed that did not report an error.
    for (const key of ["exception.message", "message", ...(outcome === "ERROR" ? ["exception.type"] : [])]) {
      for (const { attributes } of exceptions) { const message = text(attributes[key]); if (message) return message; }
    }
  }
  if (outcome !== "ERROR") return undefined;
  for (const { name, attributes } of events) {
    const message = name.startsWith("gen_ai.") ? undefined : text(attributes.message);
    if (message) return message;
  }
  return undefined;
}

/** The parent of a root is left out, empty or all zeros depending on the exporter. */
function parentId(value: string | undefined): string | undefined {
  const id = normalizeOtelId(value, 8);
  return id && !/^0{16}$/.test(id) ? id : undefined;
}

/** Events are extra evidence, so one that cannot be read must not reject the span. */
function spanEvents(events: unknown): SpanEventInput[] {
  if (!Array.isArray(events)) return [];
  return events.flatMap(event => {
    if (!event || typeof event !== "object") return [];
    const attributes: Record<string, unknown> = Object.create(null);
    for (const entry of Array.isArray(event.attributes) ? event.attributes : []) {
      if (typeof entry?.key !== "string") continue;
      try {
        const value = decodeAnyValue(entry.value);
        if (value !== undefined) attributes[entry.key] = value;
      } catch { /* The attribute is malformed. The stored receipt counts it as invalid. */ }
    }
    return [{ name: typeof event.name === "string" ? event.name : "", attributes }];
  });
}

function otlpNanosToMs(value: unknown): number {
  if (value === undefined || value === null || value === "") return 0;
  try {
    return Number(BigInt(value as string | number | bigint) / 1_000_000n);
  } catch {
    return Number.NaN;
  }
}

/**
 * Replaces NUL with U+FFFD in stored text.
 *
 * SQLite's LENGTH() and SUBSTR() stop at the first NUL even though the value
 * round-trips intact, so a payload containing one reported only the characters
 * before it — every size hint, preview and payload_total_chars silently wrong,
 * and the span looked far smaller than it was. A NUL carries nothing a reader
 * can use, so the visible replacement character is both honest and measurable.
 */
function stripNul<T extends string | undefined>(value: T): T {
  return (typeof value === "string" && value.includes("\0")
    ? value.replace(/\0/g, "\uFFFD")
    : value) as T;
}

/** Replay exporters echo this stitch key so the received trace replaces the placeholder created when replay began. */
export function replayRunIdOf(read: (key: string) => unknown): string | undefined {
  return replayRunIdsOf(read).next().value ?? undefined;
}
/** Some agents use row numbers as IDs. Stored and compared as text, they stay the same ID. */
export const idText = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
/** Every spelling that a step uses, the one that counts for stitching first. */
export function* replayRunIdsOf(read: (key: string) => unknown): Generator<string, undefined> {
  for (const key of ["ai.telemetry.metadata.runphantom.replayRunId",
    // Exporters that flatten nested metadata emit this spelling instead of the JSON blob read below.
    "ai.telemetry.metadata.runphantom.properties.replayRunId", "runphantom.replay.run_id", "traceloop.association.properties.replayRunId"]) {
    const value = idText(read(key));
    if (value !== undefined) yield value;
  }
  const properties = read("ai.telemetry.metadata.runphantom.properties");
  if (typeof properties !== "string" || !properties) return undefined;
  try {
    const { replayRunId } = JSON.parse(properties) as { replayRunId?: unknown };
    const value = idText(replayRunId);
    if (value !== undefined) yield value;
  } catch { return undefined; /* properties wasn't JSON; nothing to do */ }
}

export function parseOtlpRequest(body: any, ambiguousTags?: WeakSet<object>): ParsedSpan[] {
  const spans: ParsedSpan[] = [];
  if (!body?.resourceSpans) return spans;
  for (const rs of body.resourceSpans) {
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const attrs = withAssociations(s.attributes ?? []);
        const tags = ambiguousTags?.has(s) ? "[UNAVAILABLE]" : capturedTags(attrs, s.droppedAttributesCount);
        // BigInt() throws SyntaxError on anything non-numeric, so a single bad
        // timestamp from one exporter used to abort the whole batch with a 500.
        // Yield NaN instead and let the ingest validator reject that span with a
        // 400 that actually says which field was wrong.
        const startMs = otlpNanosToMs(s.startTimeUnixNano);
        const endMs = otlpNanosToMs(s.endTimeUnixNano);
        // Some exporters send a step when it starts, without an end or with 0. It is open, not a success, and is stored
        // like an open step of a coding agent: the grader knows it by its end of 0.
        const open = endMs === 0 && startMs > 0;
        // Resource and scope attributes were discarded, so `service.name`,
        // `deployment.environment` and the instrumentation scope never reached
        // the span — the fields you need to tell two services apart in one trace.
        // Least-specific first: a span attribute of the same key still wins.
        const allAttrs: Record<string, string | number | boolean> = Object.create(null);
        collectAttrs(rs.resource?.attributes, allAttrs);
        collectAttrs(ss.scope?.attributes, allAttrs);
        if (typeof ss.scope?.name === "string" && ss.scope.name) {
          allAttrs["otel.scope.name"] = ss.scope.name;
        }
        if (typeof ss.scope?.version === "string" && ss.scope.version) {
          allAttrs["otel.scope.version"] = ss.scope.version;
        }
        collectAttrs(attrs, allAttrs, tags === "[UNAVAILABLE]");
        for (const [k, v] of Object.entries(allAttrs)) {
          if (typeof v === "string") allAttrs[k] = stripNul(v);
        }
        if (typeof s.status?.code === "number" || typeof s.status?.code === "string") {
          allAttrs["otel.status.code"] = s.status.code;
        }
        const events = spanEvents(s.events);
        const errorMessage = spanErrorMessage(s.status, events, getAttr(attrs, "error.type"));
        if (errorMessage) allAttrs["otel.status.message"] = errorMessage;

        const operationId = getAttr(attrs, "ai.operationId") as string | undefined;
        const traceloopKind = getAttr(attrs, "traceloop.span.kind") as string | undefined;
        const runPhantomSpanKind = getAttr(attrs, "runphantom.span.kind") as string | undefined;
        const legacyToolName = first(attrs, "ai.toolCall.name", "tool.name", "lk.function_tool.name");
        const spanType = inferSpanType(operationId, traceloopKind, typeof legacyToolName === "string" && !!legacyToolName, runPhantomSpanKind, allAttrs);
        // The reply is read from the events too. Without the reason beside it, a reply that was cut off looks finished.
        const unstated = ["", "[]", "undefined"].includes(String(allAttrs["gen_ai.response.finish_reasons"]).trim());
        const finish = spanType === "TOOL_CALL" || !unstated ? [] : eventFinishReasons(events);
        // The stored copy of the events can lose the end of a long message, and with it a request for a tool. Here it is still whole.
        // A reply in the attributes is kept in full, and only the provider can say that a stream has ended.
        if (spanType === "LLM_GENERATION" && unstated && !finish.length && allAttrs["gen_ai.output.messages"] === undefined
          && outputCompletionEvidence(allAttrs) === "not-streaming" && leavesRequestOpen({}, events)) finish.push("tool_calls");
        if (finish.length) allAttrs["gen_ai.response.finish_reasons"] = JSON.stringify(finish);
        const toolName = legacyToolName ?? (spanType === "TOOL_CALL" ? getAttr(attrs, "gen_ai.tool.name") : undefined);
        const toolCallName = typeof toolName === "string" && toolName ? toolName : undefined;

        // For tool calls, prefer the actual tool name over generic wrapper
        // span names like "ai.toolCall" or Traceloop's "foo.tool".
        let name = s.name as string;
        if (toolCallName) name = toolCallName;
        else if (spanType === "TOOL_CALL" && traceloopKind === "tool") {
          const traceloopEntityName = getAttr(attrs, "traceloop.entity.name") as string | undefined;
          name = traceloopEntityName || name.replace(/\.tool$/, "");
        }

        // Adapters know which attributes hold the canonical input/output payload
        // for their SDK and produce a typed `normalized` view in a single pass,
        // so downstream consumers don't need to coalesce or try/catch-and-guess.
        const otlpEvidence = captureOtlpEvidence(s, rs, ss);
        const match = normalizeSpan({
          traceId: normalizeOtelId(s.traceId, 16) ?? s.traceId, spanId: normalizeOtelId(s.spanId, 8) ?? s.spanId, otlpEvidence,
          spanName: name,
          attrs: allAttrs,
          events,
          spanType,
          operationId,
          traceloopKind,
        });

        let inputPayload = match.inputPayload;
        let outputPayload = match.outputPayload;

        // Fallback for spans no adapter recognized — e.g. internal Express
        // middleware or otel-instrumented HTTP calls — so the "raw view" tab
        // still has something to render.
        if (inputPayload === undefined && outputPayload === undefined) {
          inputPayload = first(attrs, "runphantom.input", "traceloop.entity.input", "tool.input", "input.value") as string | undefined;
          if (!match.outputUnavailable) {
            outputPayload = first(attrs, "runphantom.output", "traceloop.entity.output", "tool.output", "output.value") as string | undefined;
          }
          if (inputPayload === undefined && outputPayload === undefined) ({ input: inputPayload, output: outputPayload } = surroundingPayload(spanType, allAttrs, events));
        }

        const model = first(attrs, "gen_ai.response.model", "ai.response.model", "llm.response.model_name", "gen_ai.request.model", "ai.model.id", "llm.request.model", "llm.model_name", "llm.request.model_name") as string | undefined;
        const provider = first(attrs, "gen_ai.provider.name", "ai.model.provider", "gen_ai.system", "llm.provider", "llm.system") as string | undefined;
        const inputTokens = first(attrs, "ai.usage.inputTokens", "ai.usage.promptTokens", "ai.usage.prompt_tokens", "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt") as number | undefined;
        const outputTokens = first(attrs, "ai.usage.outputTokens", "ai.usage.completionTokens", "ai.usage.completion_tokens", "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion") as number | undefined;

        const eventId = idText(first(attrs, "ai.telemetry.metadata.runphantom.eventId", "runphantom.event.id", "traceloop.association.properties.event_id"));
        const eventName = first(attrs, "ai.telemetry.metadata.runphantom.eventName", "runphantom.event.name", "traceloop.association.properties.event_name") as string | undefined;
        const userId = first(attrs, "ai.telemetry.metadata.runphantom.userId", "runphantom.user.id", "traceloop.association.properties.user_id", "user.id") as string | undefined;
        const convoId = idText(first(attrs, "ai.telemetry.metadata.runphantom.convoId", "runphantom.conversation.id", "traceloop.association.properties.convo_id", "gen_ai.conversation.id", "session.id"));
        const replayRunIds = [...replayRunIdsOf(key => getAttr(attrs, key))], [replayRunId] = replayRunIds;

        const processRunId = resourceRunId(rs.resource?.attributes);

        spans.push({
          traceId: normalizeOtelId(s.traceId, 16) ?? s.traceId,
          spanId: normalizeOtelId(s.spanId, 8) ?? s.spanId,
          parentSpanId: parentId(s.parentSpanId),
          name, spanType,
          // Imported observations do not acquire an ended-runtime guarantee from OTLP's UNSET default.
          status: match.normalized.capture?.contract === "runphantom.codex-hook.observation/v1"
            ? "UNSET"
            : typeof allAttrs.captureContract === "string" && allAttrs.captureContract.startsWith("runphantom.cursor-hook.observation/")
              ? status(s.status?.code) === "ERROR" ? "ERROR" : "UNSET"
              : endedOutcome(s.status?.code, getAttr(attrs, "error.type")) === "ERROR" ? "ERROR" : open ? "UNSET" : "OK",
          inputPayload: stripNul(inputPayload), outputPayload: stripNul(outputPayload),
          startTimeMs: startMs, endTimeMs: endMs,
          durationMs: match.normalized.capture?.contract === "runphantom.codex-hook.observation/v1" ? 0 : numericAttr(getAttr(attrs, "traceloop.entity.duration_ms")) ?? (open ? 0 : endMs - startMs),
          model, provider,
          inputTokens: typeof inputTokens === "number" ? inputTokens : undefined,
          outputTokens: typeof outputTokens === "number" ? outputTokens : undefined,
          attributes: tags === undefined ? allAttrs : { ...allAttrs, tags },
          eventId, eventName, userId, convoId, replayRunId, replayRunIds, ...(processRunId ? { processRunId } : {}),
          otlpEvidence,
          ...(match.captureVisibility ? { captureVisibility: match.captureVisibility } : {}),
          normalized: match.normalized,
        });
      }
    }
  }
  return spans;
}
