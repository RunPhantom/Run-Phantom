import { UNAVAILABLE_EVIDENCE } from "./protocol";

/** Null fields are unknown: usage-only telemetry can show that a tool was requested without naming it. */
interface ToolRequest { id: string | null; name: string | null }
interface Response { requests: ToolRequest[]; unreadable: boolean }
export interface ToolEvidenceSpan {
  id: string; type: string | null;
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  toolName: string;
  /** Ancestors in the same agent loop, so the walk stops at the first tool call. */
  enclosing: readonly string[];
}

// Snapshots list at most 200 tools, so a longer response can never be matched in full.
const MAX_REQUESTS = 201, MAX_DEPTH = 12;
const CALL_LISTS = new Set(["ai.response.toolCalls", "lk.response.function_calls"]);
const ENVELOPES = /^(?:output\.value|traceloop\.entity\.output|runphantom\.output|gen_ai\.completion(?:\.\d+\.content)?)$/;
const INDEXED = /^(llm\.output_messages\.\d+\.(?:message\.)?tool_calls\.\d+|gen_ai\.completion\.\d+\.(?:tool_calls\.\d+|function_call))\.(?:.+\.)?(id|name|arguments)$/;
const REQUEST_TYPES = /^(?:(?:server_|mcp_)?tool[-_](?:call|use)|(?:function|custom_tool|mcp|web_search|file_search|computer|code_interpreter|image_generation|local_shell|shell|apply_patch)_call)$/;
const FINISH_KEY = /(?:^|[._])(?:finish_?reasons?|stop_?reason)$/i;
const TOOL_FINISH = /\b(?:tool[-_]?(?:calls?|use)|function[-_]?call)\b/i;
const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];

function text(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string" && value.length > 0) ?? null;
}
function request(value: unknown): ToolRequest {
  const call = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const definition = (call.function && typeof call.function === "object" ? call.function : {}) as Record<string, unknown>;
  // OpenAI Responses items carry their own id beside the call_id that the tool result refers to.
  return { id: text(call.call_id, call.toolCallId, call.toolUseId, call.id), name: text(definition.name, call.name, call.toolName) };
}

function collect(value: unknown, found: ToolRequest[], finishes: unknown[], depth = 0): void {
  if (!value || typeof value !== "object" || depth > MAX_DEPTH || found.length >= MAX_REQUESTS) return;
  if (Array.isArray(value)) { for (const item of value) collect(item, found, finishes, depth + 1); return; }
  const item = value as Record<string, unknown>;
  if (typeof item.type === "string" && REQUEST_TYPES.test(item.type)) { found.push(request(item)); return; }
  for (const [key, child] of Object.entries(item)) {
    if ((key === "tool_calls" || key === "toolCalls") && Array.isArray(child)) found.push(...child.slice(0, MAX_REQUESTS).map(request));
    else if ((key === "function_call" || key === "functionCall" || key === "toolUse") && child && typeof child === "object") found.push(request(child));
    else if (FINISH_KEY.test(key)) finishes.push(child);
    else collect(child, found, finishes, depth + 1);
  }
}

/** Providers and SDKs can describe one response in several attributes. The fullest description wins; they are never added up. */
function readResponse(attributes: Record<string, unknown>, generation: boolean): Response {
  const indexed = new Map<string, ToolRequest>();
  const finishes: unknown[] = [];
  let fullest: ToolRequest[] = [], unreadable = false;
  for (const [key, value] of Object.entries(attributes)) {
    const part = INDEXED.exec(key);
    if (part) {
      const call = indexed.get(part[1]) ?? { id: null, name: null };
      if (part[2] !== "arguments") call[part[2] as "id" | "name"] = text(value);
      indexed.set(part[1], call);
      continue;
    }
    if (generation && FINISH_KEY.test(key)) { finishes.push(value); continue; }
    if (typeof value !== "string" || !(key === "gen_ai.output.messages" || CALL_LISTS.has(key) || generation && ENVELOPES.test(key))) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch {
      // Exporters cut long attributes. Prose is a readable reply, but half a JSON document can hide a request.
      unreadable ||= /^\s*(?:\{\s*"|\[\s*\{)/.test(value) || UNAVAILABLE_EVIDENCE.exec(value)?.[0] === value.trim();
      continue;
    }
    const found: ToolRequest[] = [];
    if (CALL_LISTS.has(key) && Array.isArray(parsed)) found.push(...parsed.slice(0, MAX_REQUESTS).map(request));
    else collect(parsed, found, finishes);
    const unique = found.filter((call, index) => call.id === null || found.findIndex(other => other.id === call.id) === index);
    if (unique.length > fullest.length) fullest = unique;
  }
  if (indexed.size > fullest.length) fullest = [...indexed.values()];
  // Object generation can use a forced tool internally and still return the object as its reply.
  if (!fullest.length && !Object.hasOwn(attributes, "ai.response.object") && finishes.some(reason => TOOL_FINISH.test(JSON.stringify(reason) ?? ""))) {
    fullest = [{ id: null, name: null }];
  }
  return { requests: fullest, unreadable };
}

/**
 * A trace without tool spans proves that no tool ran only if the model never asked for one. Returns why the recorded
 * calls cannot be complete: a request without its own execution, or responses that cannot be read in a trace that
 * records no executions at all.
 */
export function toolCoverageGap(spans: readonly ToolEvidenceSpan[]): "unrecorded" | "unreadable" | null {
  const executed = spans.filter(span => span.type === "TOOL_CALL")
    .map(span => ({ id: text(...CALL_IDS.map(key => span.attributes?.[key])), name: span.toolName }));
  const recordsTools = executed.length > 0;
  const responses = spans.filter(span => span.type !== "TOOL_CALL").map(span => ({ span, ...(span.attributes
    ? readResponse(span.attributes, span.type === "LLM_GENERATION") : { requests: [], unreadable: span.type === "LLM_GENERATION" }) }));
  // SDK wrappers repeat the response of the generation they enclose. Separate generations may legitimately reuse an id.
  const nested = new Map<string, Set<string | null>>();
  for (const { span, requests } of responses) for (const id of requests.length ? span.enclosing : []) {
    const ids = nested.get(id) ?? new Set<string | null>();
    for (const call of requests) ids.add(call.id);
    nested.set(id, ids);
  }
  const requests = responses.flatMap(({ span, requests: calls }) => {
    const inner = nested.get(span.id);
    return inner ? calls.filter(call => call.id !== null && !inner.has(call.id) && !inner.has(null)) : calls;
  });
  if (requests.length > executed.length) return "unrecorded";
  const claim = (matches: (call: { id: string | null; name: string }) => boolean) => {
    const index = executed.findIndex(matches);
    if (index >= 0) executed.splice(index, 1);
    return index >= 0;
  };
  // Most specific first, so a request known only by name cannot claim a span that another request identifies.
  const unidentified = requests.filter(call => call.id === null || !claim(tool => tool.id === call.id));
  const unmatched = unidentified.filter(call => call.name === null || !claim(tool => tool.name === call.name));
  if (unmatched.some(call => call.name !== null || !claim(() => true))) return "unrecorded";
  return !recordsTools && responses.some(response => response.unreadable) ? "unreadable" : null;
}
