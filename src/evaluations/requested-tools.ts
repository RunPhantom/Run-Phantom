import { append, CUT_RESPONSE, holdsResponse, readToolRequests, ToolNames, unmatched, type ModelEvents } from "./tool-requests";
import { identity, MAX_REQUESTS, type ToolRequest } from "./tool-response";

export interface ToolEvidenceSpan {
  id: string; type: string | null;
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  /** The stored response text. */
  output?: string | null;
  /** A marker replaced the stored response text. It matters only if the attributes do not list the whole response. */
  responseWithheld?: boolean;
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
  unknown: "unnamed" | "unreadable" | null;
}

/** Attributes that state what a span is. A span without them that lost attributes can be a model response or a tool run. */
const ROLES = ["runphantom.span.kind", "openinference.span.kind", "traceloop.span.kind", "gen_ai.operation.name", "ai.operationId", "llm.request.type"];
const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];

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
    const reading = span.attributes ? readToolRequests(span.attributes, events, generation, names, span.output, span.failed) : { response: [], turns: [], mentions: new Set<string>(), possible: new Set<string>(), repeated: new Set<string>(), unreadable: generation };
    return { span, ...reading, unreadable: reading.unreadable || unclassified };
  });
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
  const missing = [requests, ...turns].flatMap(calls => unmatched(calls, executed));
  const unknown = missing.some(call => call.name === null || call.joined) || readings.some(({ response }) => response.length >= MAX_REQUESTS) ? "unnamed"
    : readings.some(reading => reading.unreadable) ? "unreadable" : null;
  const ran = new Set(executed.map(call => call.name));
  const mentions = [...new Set(readings.flatMap(reading => [...reading.mentions, ...[...reading.repeated].filter(name => !ran.has(name))]))];
  // The shape gives no id, so not even a recorded run with the same name shows that this was its request.
  const possible = readings.flatMap(reading => [...reading.possible]);
  return missing.length || unknown || mentions.length || possible.length
    ? { names: [...new Set([...missing.flatMap(call => call.name ?? []), ...possible])], mentions, unknown } : null;
}
