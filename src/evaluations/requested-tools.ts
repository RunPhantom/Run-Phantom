import { append, CUT_RESPONSE, holdsResponse, readToolRequests, ToolNames, unmatched, type ModelEvents, type SpanRequests } from "./tool-requests";
import { identity, MAX_REQUESTS, object, parseWhole, type ToolRequest } from "./tool-response";

export interface ToolEvidenceSpan {
  id: string; type: string | null;
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  /** The stored response text. */
  output?: string | null;
  /** A marker replaced the stored response text. It matters only if the attributes do not list the whole response. */
  responseWithheld?: boolean;
  parent: string | null;
  started: number | null;
  /** The span ended with an error. */
  failed?: boolean;
  /** Null when the stored events were withheld. */
  events: ModelEvents | null;
  toolName: string;
  /** Ancestors in the same agent loop, so the walk stops at the first tool call. */
  enclosing: readonly string[];
}
export interface ToolGap {
  /** Tools the model requested, or may have requested, without a recorded run that provably belongs to the request. */
  names: string[];
  /** Names that a response states without a request that could be read. Only a check for one of them is in doubt. */
  mentions: string[];
  /** Why any other tool may be missing as well. Null means that only the named ones are in doubt. */
  unknown: "unnamed" | "unreadable" | "silent" | null;
  /** How many model calls have no recorded response content. */
  silent: number;
}

/** Attributes that state what a span is. A span without them that lost attributes can be a model response or a tool run. */
const ROLES = ["runphantom.span.kind", "openinference.span.kind", "traceloop.span.kind", "gen_ai.operation.name", "ai.operationId", "llm.request.type"];
const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];

type Reading = Pick<SpanRequests, "silent" | "full"> & { span: ToolEvidenceSpan; generation: boolean };
const EVENT_ID = "gcp.vertex.agent.event_id", INVOCATION_ID = "gcp.vertex.agent.invocation_id";
const INPUT_TOKENS = "gen_ai.usage.input_tokens", OUTPUT_TOKENS = "gen_ai.usage.output_tokens", FINISH_REASONS = "gen_ai.response.finish_reasons";
/** Whether both spans state the same value for each key. A key that one of them lacks counts only if it is `optional`. */
function agree(left: ToolEvidenceSpan, right: ToolEvidenceSpan, keys: readonly string[], optional = false): boolean {
  return keys.every(key => {
    const [one, other] = [left, right].map(span => span.attributes?.[key] ?? "").map(String);
    return one === other && one !== "" || optional && (one === "" || other === "");
  });
}
/** The record that Logfire writes once a streamed reply has ended. */
function isStreamRecord({ attributes }: ToolEvidenceSpan, request: string): boolean {
  return attributes?.duration !== undefined && (/^streaming response\b/.test(String(attributes["logfire.msg_template"])) || object(parseWhole(request)).stream === true);
}
/**
 * Spans without a reply whose response is certain to be on another span. An SDK can describe one model call twice, but a
 * span nearby can also be another call, so both spans have to name the same one:
 *
 * - Google ADK puts the response on `call_llm` and the model call directly below it. Both state the id of one event.
 *   While a reply streams, ADK gives the outer span a new event id for each chunk. Then the only ADK call below it
 *   has to repeat the invocation, both token counts and the finish reason.
 * - Logfire ends the span of a streamed request before the reply arrives and writes a record beside it that repeats the
 *   request. Equal requests are told apart by their number only, so each of them needs a record.
 */
function answeredElsewhere(readings: readonly Reading[]): Set<string> {
  const found = new Set<string>(), spans = new Map(readings.map(reading => [reading.span.id, reading]));
  const children = new Map<string, Reading[]>(), streams = new Map<string, { requests: Reading[]; records: Reading[] }>();
  for (const reading of readings) {
    if (!reading.generation) continue;
    const { attributes, parent } = reading.span, request = attributes?.request_data;
    if (parent !== null && attributes?.[EVENT_ID]) append(children, parent, [reading]);
    if (typeof request !== "string" || attributes?.["error.type"] !== undefined) continue;
    const key = JSON.stringify([parent, request, attributes?.["gen_ai.input.messages"] ?? null]), group = streams.get(key) ?? { requests: [], records: [] };
    streams.set(key, group);
    if (reading.silent) group.requests.push(reading); else if (reading.full && isStreamRecord(reading.span, request)) group.records.push(reading);
  }
  for (const [parent, calls] of children) {
    const outer = spans.get(parent);
    if (!outer?.full || !outer.span.attributes?.[EVENT_ID]) continue;
    const same = calls.filter(({ span }) => agree(span, outer.span, [EVENT_ID])), [call] = same.length ? same : calls;
    const certain = same.length ? same.length === 1 && agree(call.span, outer.span, [OUTPUT_TOKENS], true)
      : calls.length === 1 && agree(call.span, outer.span, [INVOCATION_ID, INPUT_TOKENS, OUTPUT_TOKENS, FINISH_REASONS]);
    if (certain && call.silent) found.add(call.span.id);
  }
  for (const { requests, records } of streams.values()) {
    if (!requests.length || requests.length > records.length) continue;
    const asked = Math.max(...requests.map(({ span }) => span.started ?? Infinity)), answered = Math.min(...records.map(({ span }) => span.started ?? -1));
    // The record of a Responses request goes on with the events of the request.
    const events = ({ span }: Reading) => String(span.attributes?.events ?? "");
    const opened = requests.map(request => events(request).replace(/\]$/, "")), longest = opened.reduce((one, other) => other.length > one.length ? other : one);
    if (asked <= answered && opened.every(text => longest.startsWith(text)) && records.every(record => events(record).startsWith(longest))) for (const { span } of requests) found.add(span.id);
  }
  return found;
}

/**
 * ADK writes `lookup_order_0` for the first call of a response if the model gave it no id, and the run gets an id of its
 * own. Such an id is a place in a list. It names the call only if a run repeats it.
 */
function withoutPlace(call: ToolRequest, ids: ReadonlySet<string | null>): ToolRequest {
  const { id, name } = call;
  return id !== null && name !== null && !ids.has(id) && id.startsWith(`${name}_`) && /^\d{1,3}$/.test(id.slice(name.length + 1)) ? { ...call, id: null } : call;
}

/**
 * What the recorded runs may lack, or null when they cover everything the model asked for. The evidence rule in
 * `tool-evidence.ts` turns this into a state for each tool. Recorded runs stay certain either way.
 */
export function toolCoverageGap(spans: readonly ToolEvidenceSpan[]): ToolGap | null {
  const executed: ToolRequest[] = spans.filter(span => span.type === "TOOL_CALL")
    .map(span => ({ id: identity(...CALL_IDS.map(key => span.attributes?.[key])), name: span.toolName }));
  const names = new ToolNames();
  const readings = spans.filter(span => span.type !== "TOOL_CALL").map(span => {
    const roleless = (span.type === "INTERNAL" || span.type === null) && !ROLES.some(key => span.attributes?.[key] !== undefined);
    const generation = span.type === "LLM_GENERATION" || roleless && !!span.attributes && holdsResponse(span.attributes);
    const events = generation && span.responseWithheld && span.events ? { ...span.events, events: [...span.events.events, CUT_RESPONSE] } : span.events;
    const unclassified = roleless && !!span.events?.lostAttributes;
    const reading = span.attributes ? readToolRequests(span.attributes, events, generation, names, span.output, span.failed) : { response: [], turns: [], mentions: new Set<string>(), possible: new Set<string>(), repeated: new Set<string>(), unreadable: generation, silent: false, full: false };
    const replies = !/^(?:embedding|rerank)/i.test(String(span.attributes?.["llm.request.type"] ?? ""));
    return { span, generation, ...reading, unreadable: reading.unreadable || unclassified, silent: reading.silent && replies };
  });
  const repeated = answeredElsewhere(readings), silent = readings.filter(reading => reading.silent && !repeated.has(reading.span.id)).length;
  // SDK wrappers repeat the response of the generation they enclose, so inner spans are counted first.
  const enclosed = new Map<string, ToolRequest[]>();
  const requests: ToolRequest[] = [];
  for (const { span, response } of [...readings].sort((a, b) => b.span.enclosing.length - a.span.enclosing.length)) {
    const own = unmatched(response, enclosed.get(span.id) ?? [], true);
    requests.push(...own);
    for (const id of own.length ? span.enclosing : []) append(enclosed, id, own);
  }
  const turns = readings.flatMap(reading => reading.turns).map(calls => calls.map(call => names.resolve(call)));
  // A result whose request was never captured is one more call, unless a request without an id could be the same one.
  const strays = new Map(turns.flat().flatMap(call => call.id !== null && call.name === null ? [[call.id, call] as const] : []));
  requests.push(...unmatched([...strays.values()], requests.filter(call => call.id === null || strays.has(call.id)), true));

  // The responses and every follow-up input each describe calls from this run. Each has to be covered on its own.
  const ids = new Set(executed.map(call => call.id));
  const missing = [requests, ...turns].flatMap(calls => unmatched(calls.map(call => withoutPlace(call, ids)), executed));
  const unknown = missing.some(call => call.name === null || call.joined) || readings.some(({ response }) => response.length >= MAX_REQUESTS) ? "unnamed"
    : readings.some(reading => reading.unreadable) ? "unreadable" : silent ? "silent" : null;
  const ran = new Set(executed.map(call => call.name));
  const mentions = [...new Set(readings.flatMap(reading => [...reading.mentions, ...[...reading.repeated].filter(name => !ran.has(name))]))];
  // The shape gives no id, so not even a recorded run with the same name shows that this was its request.
  const possible = readings.flatMap(reading => [...reading.possible]);
  return missing.length || unknown || mentions.length || possible.length
    ? { names: [...new Set([...missing.flatMap(call => call.name ?? []), ...possible])], mentions, unknown, silent } : null;
}
