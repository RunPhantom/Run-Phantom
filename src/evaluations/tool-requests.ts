import { UNAVAILABLE_EVIDENCE } from "./protocol";

/** Null fields are unknown: usage-only telemetry can show that a tool was requested without naming it. */
export interface ToolRequest { id: string | null; name: string | null }
export interface SpanEvent { name: string; attributes: Record<string, unknown> }
export interface SpanRequests {
  /** Calls the model asked for in this span's response. */
  response: ToolRequest[];
  /** Calls after the last user message in this span's input. Each list describes the same turn, so they are never added up. */
  turns: ToolRequest[][];
  unreadable: boolean;
}

// Snapshots list at most 200 tools, so a longer response can never be matched in full.
export const MAX_REQUESTS = 201;
const MAX_DEPTH = 12;
const CALL_LISTS = new Set(["ai.response.toolCalls", "lk.response.function_calls"]);
const RESPONSES = /^(?:output\.value|traceloop\.entity\.output|runphantom\.output|gen_ai\.completion(?:\.\d+\.content)?)$/;
const HISTORIES = /^(?:gen_ai\.(?:input\.messages|prompt)|ai\.prompt(?:\.messages)?|input\.value|traceloop\.entity\.input|lk\.chat_ctx|runphantom\.input)$/;
const INDEXED_CALL = /^((llm\.output_messages)\.\d+\.(?:message\.)?tool_calls\.\d+|(gen_ai\.completion)\.\d+\.(?:tool_calls\.\d+|function_call))\.(?:.+\.)?(id|name|arguments)$/;
const INDEXED_MESSAGE = /^(gen_ai\.prompt|llm\.input_messages)\.(\d+)\.(?:message\.)?(?:(role|content|tool_call_id|name)|tool_calls\.(\d+)\.(?:.+\.)?(id|name))$/;
const HOSTED_CALL = /^(web_search|file_search|computer|code_interpreter|image_generation|local_shell|shell|apply_patch)_call$/;
const REQUEST_TYPES = /^(?:(?:server_|mcp_)?tool[-_](?:call|use)|(?:function|custom_tool|mcp)_call)$/;
const RESULT_TYPES = /(?:^|[-_])tool[-_]result$|^tool_call_response$|_call_output$/;
const FINISH_KEY = /(?:^|[._])(?:finish_?reasons?|stop_?reason)$/i;
const TOOL_FINISH = /\b(?:tool[-_]?(?:calls?|use)|function[-_]?call)\b/i;

type Entry = Record<string, unknown>;
function object(value: unknown): Entry { return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {}; }
/** Append in place: a long trace repeats the same keys thousands of times. */
export function append<K, V>(map: Map<K, V[]>, key: K, items: readonly V[]): void {
  const list = map.get(key);
  if (list) list.push(...items); else map.set(key, [...items]);
}
export function firstText(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string" && value.length > 0) ?? null;
}
function request(value: unknown): ToolRequest {
  const call = object(value), definition = object(call.function ?? call.custom);
  // OpenAI Responses items carry their own id beside the call_id that the tool result refers to.
  return { id: firstText(call.call_id, call.tool_call_id, call.toolCallId, call.tool_use_id, call.toolUseId, call.id),
    name: firstText(definition.name, call.name, call.toolName, HOSTED_CALL.exec(String(call.type))?.[1]) };
}

function collect(value: unknown, found: ToolRequest[], finishes: unknown[], depth = 0): void {
  if (!value || typeof value !== "object" || depth > MAX_DEPTH || found.length >= MAX_REQUESTS) return;
  if (Array.isArray(value)) { for (const item of value) collect(item, found, finishes, depth + 1); return; }
  const item = value as Entry;
  if (typeof item.type === "string" && (REQUEST_TYPES.test(item.type) || HOSTED_CALL.test(item.type))) { found.push(request(item)); return; }
  for (const [key, child] of Object.entries(item)) {
    if ((key === "tool_calls" || key === "toolCalls") && Array.isArray(child)) found.push(...child.slice(0, MAX_REQUESTS).map(request));
    else if ((key === "function_call" || key === "functionCall" || key === "toolUse") && child && typeof child === "object") found.push(request(child));
    else if (FINISH_KEY.test(key)) finishes.push(child);
    else collect(child, found, finishes, depth + 1);
  }
}
/** One provider envelope can list a call twice under the same id. */
function distinct(calls: ToolRequest[]): ToolRequest[] {
  const seen = new Set<string>();
  return calls.filter(({ id }) => id === null || !seen.has(id) && seen.add(id));
}

/** Close the JSON around the entries that were written in full before the cut. */
function beforeCut(text: string): unknown {
  const open: string[] = [];
  let quoted = false, escaped = false, end = 0, closers = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") { if (open.push(char === "{" ? "}" : "]") > 64) return null; }
    else if (char === "}" || char === "]") open.pop();
    else if (char === ",") { end = i; closers = [...open].reverse().join(""); }
  }
  for (const candidate of [text + [...open].reverse().join(""), text.slice(0, end) + closers]) {
    try { return JSON.parse(candidate); } catch { /* the last entry is itself incomplete */ }
  }
  return null;
}
function decode(value: unknown): { value: unknown; cut: boolean } {
  if (typeof value !== "string") return { value, cut: false };
  try { return { value: JSON.parse(value), cut: false }; } catch {
    if (UNAVAILABLE_EVIDENCE.exec(value)?.[0] === value.trim()) return { value: null, cut: true };
    // Exporters cut long attributes. Prose is a readable reply, but half a JSON document can hide a request.
    return /^\s*(?:\{\s*"|\[\s*\{)/.test(value) ? { value: beforeCut(value), cut: true } : { value, cut: false };
  }
}

/** Requests that nothing on the recorded side accounts for. A recorded entry covers one request, matched by id, then name. */
export function unmatched(requests: readonly ToolRequest[], recorded: readonly ToolRequest[]): ToolRequest[] {
  const used = new Set<ToolRequest>(), byId = new Map<string, ToolRequest[]>(), byName = new Map<string, ToolRequest[]>();
  for (const entry of recorded) for (const [index, key] of [[byId, entry.id], [byName, entry.name]] as const) {
    if (key !== null) append(index, key, [entry]);
  }
  const claim = (options: ToolRequest[] | undefined) => {
    for (let next = options?.pop(); next; next = options!.pop()) if (!used.has(next)) { used.add(next); return true; }
    return false;
  };
  // Most specific first, so a request known only by name cannot claim an entry that another request identifies.
  const named = requests.filter(call => call.id === null || !claim(byId.get(call.id)))
    .filter(call => call.name === null || !claim(byName.get(call.name)));
  const unnamed = recorded.filter(entry => !used.has(entry) && entry.name === null);
  const left = named.filter(call => call.name === null || !claim(unnamed));
  const rest = recorded.filter(entry => !used.has(entry));
  return left.filter(call => call.name !== null || !claim(rest));
}

/** Several attributes can describe one response, in full or in part. Together they name each call once. */
function combine(descriptions: Iterable<ToolRequest[]>): ToolRequest[] {
  const lists = [...descriptions], all: ToolRequest[] = [];
  for (const calls of lists) all.push(...unmatched(calls.filter(call => call.name !== null), all));
  for (const calls of lists) all.push(...unmatched(calls, all));
  return all;
}

const resultOf = (part: Entry) => part.functionResponse ?? part.function_response ?? part.toolResult;
function toolResult(value: unknown): ToolRequest | null {
  const part = object(value), nested = resultOf(part);
  return nested || typeof part.type === "string" && RESULT_TYPES.test(part.type) ? request(nested ?? part) : null;
}
/**
 * Calls and results after the last user message ran in this turn, and earlier ones belong to earlier turns. Providers
 * also send tool results in the user role, and those do not start a turn. Returns nothing if a message has no known role.
 */
function turnCalls(conversation: unknown, names: Map<string, string>): ToolRequest[] {
  const source = object(conversation);
  const list = [conversation, source.messages, source.items, source.input, source.contents].find(Array.isArray)?.flat() ?? [];
  let calls: ToolRequest[] = [], results: ToolRequest[] = [];
  for (const raw of list) {
    const outer = object(raw), item = firstText(outer.role) ? outer : object(outer.kwargs ?? outer.data ?? outer);
    const role = firstText(item.role, item.type);
    if (!role) return [];
    const content = item.parts ?? (typeof item.content === "string" && item.content.startsWith("[") ? decode(item.content).value : item.content);
    const parts = Array.isArray(content) ? content : [], replies = parts.flatMap(part => toolResult(part) ?? []);
    if (role === "user" || role === "human") {
      if (firstText(item.tool_call_id)) replies.push(request(item));
      else if (!replies.length || replies.length < parts.length) { calls = []; results = []; }
      results.push(...replies);
    } else if (role === "tool" || role === "function" || RESULT_TYPES.test(role)) {
      results.push(...replies.length ? replies : [request(item)]);
    } else {
      const found: ToolRequest[] = [];
      collect({ ...item, parts: null, content }, found, []);
      for (const call of found) if (call.id && call.name) names.set(call.id, call.name);
      calls.push(...distinct(found));
    }
  }
  return [...calls, ...unmatched(results.map(result => ({ ...result, name: result.name ?? names.get(result.id ?? "") ?? null })), calls)];
}

function indexedMessages(attributes: Entry): unknown[][] {
  const conversations = new Map<string, Map<number, Entry & { tool_calls: Entry[] }>>();
  for (const [key, value] of Object.entries(attributes)) {
    const part = INDEXED_MESSAGE.exec(key);
    if (!part || !Number.isSafeInteger(Number(part[2]))) continue;
    const messages = conversations.get(part[1]) ?? new Map<number, Entry & { tool_calls: Entry[] }>();
    const message = messages.get(Number(part[2])) ?? { tool_calls: [] };
    if (part[3]) message[part[3]] = value;
    else {
      let call = message.tool_calls.find(entry => entry.index === part[4]);
      if (!call) message.tool_calls.push(call = { index: part[4] });
      call[part[5]] = value;
    }
    messages.set(Number(part[2]), message); conversations.set(part[1], messages);
  }
  return [...conversations.values()].map(messages => [...messages].sort(([a], [b]) => a - b).map(([, message]) => message));
}

/** Read the evidence one span holds about tool use. `events` is null when the stored events were withheld. */
export function readToolRequests(attributes: Entry, events: readonly SpanEvent[] | null, generation: boolean, names: Map<string, string>): SpanRequests {
  const indexed = new Map<string, ToolRequest>(), descriptions = new Map<string, ToolRequest[]>();
  const finishes: unknown[] = [], conversations: unknown[] = generation ? indexedMessages(attributes) : [];
  let described = false, unreadable = false;
  const describe = (key: string, value: unknown, cut: boolean) => {
    const found: ToolRequest[] = [];
    if (CALL_LISTS.has(key) && Array.isArray(value)) found.push(...value.slice(0, MAX_REQUESTS).map(request));
    else collect(value, found, finishes);
    // Each completion choice holds its own part of the response. A call cut before its name says nothing useful.
    const part = key.replace(/\.\d+\./, "."), calls = distinct(found).filter(call => !cut || call.name !== null);
    append(descriptions, part, calls);
  };
  const read = (key: string, raw: unknown): "response" | "cut" | null => {
    if (generation && HISTORIES.test(key)) {
      // The end of a cut history, where this turn is, is missing.
      const history = decode(raw);
      if (!history.cut) conversations.push(history.value);
    } else if (typeof raw === "string" && (key === "gen_ai.output.messages" || CALL_LISTS.has(key) || generation && RESPONSES.test(key))) {
      const response = decode(raw);
      describe(key, response.value, response.cut);
      return response.cut ? "cut" : "response";
    }
    return null;
  };
  for (const [key, value] of Object.entries(attributes)) {
    const part = INDEXED_CALL.exec(key);
    if (part) {
      let call = indexed.get(part[1]);
      if (!call) { indexed.set(part[1], call = { id: null, name: null }); append(descriptions, part[2] ?? part[3], [call]); }
      if (part[4] !== "arguments") call[part[4] as "id" | "name"] = firstText(value);
      described = true;
    } else if (generation && FINISH_KEY.test(key)) finishes.push(value);
    else {
      const outcome = read(key, value);
      described ||= outcome === "response"; unreadable ||= outcome === "cut";
    }
  }
  let cutEvent = generation && events === null;
  const messages: unknown[] = [];
  for (const event of events ?? []) {
    const role = /^gen_ai\.(system|user|assistant|tool)\.message$/.exec(event.name)?.[1];
    if (!role && event.name !== "gen_ai.choice") {
      for (const [key, value] of Object.entries(event.attributes)) cutEvent = read(key, value) === "cut" || cutEvent;
      continue;
    }
    const body: Entry = {};
    let cut = false;
    for (const [key, value] of Object.entries(event.attributes)) {
      const field = decode(value);
      cut ||= field.cut;
      if (key === "gen_ai.event.content") Object.assign(body, object(field.value)); else body[key] = field.value;
    }
    if (role) messages.push({ ...body, role });
    else { describe(event.name, body, cut); cutEvent ||= cut; }
  }
  if (messages.length) conversations.push(messages);
  let response = combine(descriptions.values());
  // Object generation can use a forced tool internally and still return the object as its reply.
  if (!response.length && !Object.hasOwn(attributes, "ai.response.object") && finishes.some(reason => TOOL_FINISH.test(JSON.stringify(reason) ?? ""))) {
    response = [{ id: null, name: null }];
  }
  for (const call of response) if (call.id && call.name) names.set(call.id, call.name);
  // Stored event values are capped far below attributes, so a cut event matters only when nothing else holds the response.
  return { response, turns: conversations.map(conversation => turnCalls(conversation, names)).filter(calls => calls.length), unreadable: unreadable || cutEvent && !described };
}

function eventValue(value: unknown): unknown {
  const [kind, inner] = Object.entries(object(value))[0] ?? [];
  if (kind === "arrayValue") return (object(inner).values as unknown[]).map(eventValue);
  if (kind === "kvlistValue") return eventAttributes(object(inner).values);
  return inner;
}
function eventAttributes(list: unknown): Entry {
  return Object.fromEntries((Array.isArray(list) ? list : []).map(item => [String(object(item).key), eventValue(object(item).value)]));
}
/** Model events from stored OTLP evidence. */
export function modelEvents(evidence: string | null | undefined): SpanEvent[] {
  if (!evidence?.includes('"gen_ai.')) return [];
  let events: unknown;
  try { events = object(JSON.parse(evidence)).events; } catch { return []; }
  return (Array.isArray(events) ? events : []).map(object).filter(event => typeof event.name === "string" && event.name.startsWith("gen_ai."))
    .map(event => ({ name: event.name as string, attributes: eventAttributes(event.attributes) }));
}
