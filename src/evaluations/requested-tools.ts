import { append, firstText, MAX_REQUESTS, readToolRequests, unmatched, type SpanEvent, type ToolRequest } from "./tool-requests";

export interface ToolEvidenceSpan {
  id: string; type: string | null;
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  events: readonly SpanEvent[] | null;
  toolName: string;
  /** Ancestors in the same agent loop, so the walk stops at the first tool call. */
  enclosing: readonly string[];
}
export interface ToolGap {
  /** Tools the model requested without a recorded execution for each request. */
  names: string[];
  /** Why other tools may be missing as well. Null means that only the named ones are in doubt. */
  unknown: "unnamed" | "unreadable" | null;
}

const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];

/**
 * A trace without tool spans proves that no tool ran only if the model never asked for one. Returns what the recorded
 * calls may lack: a request without its own execution, or anything at all when a response cannot be read in a trace
 * that records no executions. Recorded calls stay certain either way. Null means that nothing is missing.
 */
export function toolCoverageGap(spans: readonly ToolEvidenceSpan[]): ToolGap | null {
  const executed: ToolRequest[] = spans.filter(span => span.type === "TOOL_CALL")
    .map(span => ({ id: firstText(...CALL_IDS.map(key => span.attributes?.[key])), name: span.toolName }));
  const names = new Map<string, string>();
  const readings = spans.filter(span => span.type !== "TOOL_CALL").map(span => {
    const generation = span.type === "LLM_GENERATION";
    return { span, ...(span.attributes ? readToolRequests(span.attributes, span.events, generation, names) : { response: [], turns: [], unreadable: generation }) };
  });
  // SDK wrappers repeat the response of the generation they enclose, so inner spans are counted first.
  const enclosed = new Map<string, ToolRequest[]>();
  const requests: ToolRequest[] = [];
  for (const { span, response } of [...readings].sort((a, b) => b.span.enclosing.length - a.span.enclosing.length)) {
    const own = unmatched(response, enclosed.get(span.id) ?? []);
    requests.push(...own);
    for (const id of own.length ? span.enclosing : []) append(enclosed, id, own);
  }
  const turns = readings.flatMap(reading => reading.turns).map(calls => calls.map(call => ({ ...call, name: call.name ?? names.get(call.id ?? "") ?? null })));
  // A result whose request was never captured is one more call, unless a request without an id could be the same one.
  const strays = new Map(turns.flat().flatMap(call => call.id !== null && call.name === null ? [[call.id, call] as const] : []));
  requests.push(...unmatched([...strays.values()], requests.filter(call => call.id === null || strays.has(call.id))));

  // The responses and every follow-up input each describe calls from this run. Each has to be covered on its own.
  const missing = [requests, ...turns].flatMap(calls => unmatched(calls, executed));
  const unknown = missing.some(call => call.name === null) || readings.some(({ response }) => response.length >= MAX_REQUESTS) ? "unnamed"
    : !executed.length && readings.some(reading => reading.unreadable) ? "unreadable" : null;
  return missing.length || unknown ? { names: [...new Set(missing.flatMap(call => call.name ?? []))], unknown } : null;
}
