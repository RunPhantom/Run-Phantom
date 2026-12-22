import { UNAVAILABLE_EVIDENCE } from "./protocol";
import { inNamespace } from "./tool-matching";
import { OTLP_EVIDENCE_LIMITS as STORED } from "../spans/otlp-evidence";

/** Null fields are unknown: usage-only telemetry can show that a tool was requested without naming it. */
export interface ToolRequest {
  id: string | null;
  name: string | null;
  /** The id and the name come from separate descriptions that share neither, so they may belong to two calls. */
  joined?: true;
}
export interface SpanEvent { name: string; attributes: Record<string, unknown> }
export interface ModelEvents {
  events: SpanEvent[];
  /** The exporter reports that it left attributes out of the span. */
  lostAttributes: boolean;
  /** Events were left out and no model event is left, so nothing shows whether one held the response. */
  lostEvents: boolean;
}
export interface SpanRequests {
  /** Calls the model asked for in this span's response. */
  response: ToolRequest[];
  /** Calls after the last user message in this span's input. Each list describes the same turn, so they are never added up. */
  turns: ToolRequest[][];
  /** Part of the response is missing, so it may hide any request. */
  unreadable: boolean;
}

// Snapshots list at most 200 tools, so a longer response can never be matched in full.
export const MAX_REQUESTS = 201;
const MAX_DEPTH = 12;
const CALL_LISTS = new Set(["ai.response.toolCalls", "lk.response.function_calls"]);
const RESPONSES = /^(?:output\.value|traceloop\.entity\.output|runphantom\.output|gen_ai\.completion(?:\.\d+\.content)?|llm\.output_messages\.\d+\.(?:message\.)?content)$/;
const HISTORIES = /^(?:gen_ai\.(?:input\.messages|prompt)|ai\.prompt(?:\.messages)?|input\.value|traceloop\.entity\.input|lk\.chat_ctx|runphantom\.input)$/;
const INDEXED_CALL = /^((llm\.output_messages)\.\d+\.(?:message\.)?(?:tool_calls\.\d+|function_call(?=_))|(gen_ai\.completion)\.\d+\.(?:tool_calls\.\d+|function_call))(?:\.(?:.+\.)?|_)(id|name|arguments)$/;
const INPUT_EVENT = /^gen_ai\.(?:system|user|assistant|tool)\.message$/;
const INDEXED_TEXT = /^(?:llm\.output_messages|gen_ai\.completion)\.\d+\..*content/;
const REPLY = /^(?:ai\.response\.(?:text|object)|lk\.response\.text)$/;
const INDEXED_MESSAGE = /^(gen_ai\.prompt|llm\.input_messages)\.(\d+)\.(?:message\.)?(?:(role|content|tool_call_id|name)|tool_calls\.(\d+)\.(?:.+\.)?(id|name))$/;
const HOSTED_CALL = /^(web_search|file_search|computer|code_interpreter|image_generation|local_shell|shell|apply_patch)_call$/;
const REQUEST_TYPES = /^(?:(?:server_|mcp_)?tool[-_](?:call|use)|(?:function|custom_tool|mcp)_call)$/;
const RESULT_TYPES = /(?:^|[-_])tool[-_]result$|^tool_call_response$|_call_output$/;
const CONTAINERS = new Set(["content", "parts", "message", "messages", "choices", "output", "candidates", "generations", "kwargs", "additional_kwargs", "function_call", "functionCall", "toolUse"]);
const TEXT_TYPES = /^(?:text|output_text|summary_text|reasoning|reasoning_text|thinking|refusal)$/;
const FINISH_KEY = /(?:^|[._])(?:finish_?reasons?|stop_?reason)$/i;
const CALL_KEYS = new Set(["tool_calls", "toolCalls", "function_call", "functionCall", "toolUse"]);
/** The start of a JSON document that could list requests. Citations and intervals such as `[1]` and `[0, 5)` cannot. */
const DOCUMENT = /^[\s,;]*(?:\{\s*(?:["']|$)|\[[\s[]*(?:(?:null|true|false|-?\d[\d.eE+-]*)\s*(?:,\s*|$))*(?:[{"']|$))/;
/** Brackets also open objects with unquoted keys, and prose such as `[Note] Done.` */
const BRACKET = /^[\s,;]*[[{]/;
/** JSON that was escaped once more, with or without the quotes around it. */
const ENCODED = /^\s*(?:"(?:\s|\\[nrt])*[[{]|[[{][\s[{]*\\")/;
/** Text that a program printed from an object, such as `AIMessage(content='')`. */
const PRINTED = /^[\s[(]*(?:[A-Za-z_][\w.]*\(\s*)?[A-Za-z_]\w*=\S/;
const PRINTED_RESPONSE = /^[\s[(]*(?:\w+\.)*(?=[A-Z])\w{0,40}(?:Message|Completion|Response|Generation|Block|Choice|Content|Output)\w{0,40}\(\s*\w+=/;
/**
 * Marks of a tool call in text that cannot be parsed: its keys, its types and its classes. Keys can be unquoted. A key
 * that is written out as empty says that there is no call.
 */
const CALL_MARKS = [
  /(?:tool[-_]?(?:calls?|use)|function[-_]?calls?)\\*["']?\s*[:=](?!\s*(?:\\*["']?(?:null|None|undefined|\[\s*\]|\(\s*\))|(\\*["'])\1))/i,
  /\b(?:tool[-_]?(?:call|use)[-_]?id|call_?id|tool[-_]?name)\\*["']?\s*[:=](?!\s*(?:null|None))/i,
  /["'](?:(?:server_|mcp_)?tool[-_](?:calls?|use)|\w+_call)\\*["'](?!\s*:)/i,
  /\btype\\*["']?\s*[:=]\s*\\*["']function\b|\bfunction\\*["']?\s*[:=]\s*(?:\{|\w+\()/i,
  /(?:ToolCall|ToolUse|FunctionCall)\w{0,40}\(/,
];
const NAME_KEY = /\bname\\*["']?\s*[:=]/i, ARGUMENTS_KEY = /\b(?:arguments|args|input|parameters)\\*["']?\s*[:=]/i;
/** A value that was masked or left out without quotes. */
const MASKED_VALUE = /[[{:=,]\s*(?:[*•█]{2,}|\.{3}|…|<[^<>]*>)/;
/** A whole identity that only stands for a hidden one, such as `****` or `<masked>`. */
const MASKED_IDENTITY = /^(?:[^\p{L}\p{N}]+|[^\p{L}\p{N}]+(?:redacted|masked|removed|hidden|filtered)[^\p{L}\p{N}]+)$/iu;
function showsCall(text: string): boolean {
  return CALL_MARKS.some(mark => mark.test(text)) || NAME_KEY.test(text) && ARGUMENTS_KEY.test(text);
}
function mayHoldCall(text: string): boolean {
  return showsCall(text) || MASKED_VALUE.test(text) || UNAVAILABLE_EVIDENCE.test(text);
}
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
/** A redacted or cut identity is unknown. Reading it as a name would make it differ from every recorded run. */
export function identity(...values: unknown[]): string | null {
  const text = firstText(...values);
  return text === null || UNAVAILABLE_EVIDENCE.test(text) || MASKED_IDENTITY.test(text) ? null : text;
}
/** Whether a marker replaced the whole value. */
export function isWithheld(value: unknown): boolean {
  return typeof value === "string" && UNAVAILABLE_EVIDENCE.exec(value)?.[0] === value.trim();
}
function request(value: unknown): ToolRequest {
  const call = object(value), definition = object(call.function ?? call.custom);
  // OpenAI Responses items carry their own id beside the call_id that the tool result refers to.
  return { id: identity(call.call_id, call.tool_call_id, call.toolCallId, call.tool_use_id, call.toolUseId, call.id),
    name: identity(definition.name, call.name, call.toolName, HOSTED_CALL.exec(String(call.type))?.[1]) };
}

/** Whether an entry is a call without a type of its own. Tool definitions and results have similar fields. */
function isBareCall(item: Entry): boolean {
  if (typeof item.type === "string" && RESULT_TYPES.test(item.type) || "output" in item || "result" in item) return false;
  const definition = item.function ?? item.custom, has = (source: Entry, ...keys: string[]) => keys.some(key => key in source);
  const identified = has(item, "id", "call_id", "tool_call_id", "toolCallId");
  if (definition && typeof definition === "object") {
    const call = definition as Entry;
    return has(call, "arguments", "args", "input") || identified && typeof call.name === "string" && !has(call, "parameters", "description");
  }
  if (typeof item.toolName === "string") return identified || has(item, "input", "args", "arguments");
  return typeof item.name === "string" && (has(item, "arguments", "call_id") || identified && has(item, "args"));
}

interface Reading { found: ToolRequest[]; finishes: unknown[]; unreadable: boolean }
/** Read a value that holds nothing but calls. Whatever is left of it that is not a call may hide one. */
function collectCalls(value: unknown, into: Reading): void {
  const calls = decode(value), add = (list: unknown[]) => into.found.push(...list.slice(0, MAX_REQUESTS).map(item => request(decode(item).value)));
  into.unreadable ||= calls.cut || calls.loose;
  if (Array.isArray(calls.value)) add(calls.value.flat());
  else if (calls.value && typeof calls.value === "object") {
    const before = into.found.length;
    if (!firstText(object(calls.value).name)) collect(calls.value, into);
    if (into.found.length === before && Object.keys(calls.value).length) add([calls.value]);
  } else if (typeof calls.value === "string" && !/^\s*(?:none|null|undefined)?\s*$/i.test(calls.value)) into.unreadable = true;
}
function collect(value: unknown, into: Reading, depth = 0): void {
  if (isWithheld(value)) into.unreadable = true;
  if (typeof value === "string" && (BRACKET.test(value) || ENCODED.test(value) || PRINTED.test(value))) {
    const text = decode(value);
    into.unreadable ||= text.cut;
    if (typeof text.value !== "string") collect(text.value, into, depth + 1);
    return;
  }
  if (!value || typeof value !== "object" || into.found.length >= MAX_REQUESTS) return;
  if (depth > MAX_DEPTH) { into.unreadable = true; return; }
  if (Array.isArray(value)) { for (const item of value) collect(item, into, depth + 1); return; }
  const item = value as Entry;
  if (typeof item.type === "string" && (REQUEST_TYPES.test(item.type) || HOSTED_CALL.test(item.type)) || isBareCall(item)) { into.found.push(request(item)); return; }
  if (isWithheld(item.type)) into.unreadable = true;
  // The text of a tool result or of a user is no response.
  const quoted = TEXT_TYPES.test(String(item.type)) || RESULT_TYPES.test(String(item.type)) || /^(?:tool|function|user|human)$/.test(String(item.role));
  for (const [key, child] of Object.entries(item)) {
    if (key === "tool_calls" || key === "toolCalls") collectCalls(child, into);
    else if (CALL_KEYS.has(key)) {
      if (child && typeof child === "object" && !Array.isArray(child)) into.found.push(request(child)); else collectCalls(child, into);
    }
    else if (FINISH_KEY.test(key)) into.finishes.push(child);
    // A redacted sentence hides no request, but a redacted message or content list can.
    else if (typeof child !== "string" || CONTAINERS.has(key) && (!quoted || isWithheld(child) && !TEXT_TYPES.test(String(item.type)))) collect(child, into, depth + 1);
  }
}
/**
 * One response can list a call twice under the same id, for example in its content and in its tool calls. Two different
 * tools under one id are two calls.
 */
function distinct(calls: ToolRequest[]): ToolRequest[] {
  const names = new Map<string, Set<string | null>>();
  for (const { id, name } of calls) if (id !== null) names.set(id, (names.get(id) ?? new Set()).add(name));
  const seen = new Set<string>();
  return calls.filter(({ id, name }) => {
    if (id === null) return true;
    if (name === null && names.get(id)!.size > 1) return false;
    const key = JSON.stringify([id, name]);
    return !seen.has(key) && seen.add(key);
  });
}

/**
 * Read one document at the start of the text. `end` is null if the text stops inside it. JSON that was only cut has no
 * quote in an impossible place. A stray quote, as in `5" wide`, therefore shows a broken document. It ends where its
 * brackets do, if nothing but prose follows.
 */
function scan(text: string): { end: number | null; whole: () => unknown } {
  const open: string[] = [];
  let quoted = false, escaped = false, comma = 0, closers = "", before = "", stray = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') { quoted = true; stray ||= !"[{,:".includes(before); }
    else if (char === "{" || char === "[") { if (open.push(char === "{" ? "}" : "]") > 64) return { end: null, whole: () => null }; }
    else if (char === "}" || char === "]") { open.pop(); if (!open.length) return { end: i + 1, whole: () => parsed(text.slice(0, i + 1)) }; }
    else if (char === ",") { comma = i; closers = [...open].reverse().join(""); }
    if (char.trim()) before = char;
  }
  if (stray) {
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      if ("[{".includes(text[i])) depth++;
      else if ("]}".includes(text[i]) && !--depth) {
        if (!/["[\]{}]/.test(text.slice(i + 1))) return { end: i + 1, whole: () => null };
        break;
      }
    }
  }
  // Close the JSON around the entries that were written in full before the cut.
  return { end: null, whole: () => parsed(text + [...open].reverse().join("")) ?? parsed(text.slice(0, comma) + closers) };
}
function parsed(text: string): unknown {
  // Models often leave a comma before a closing bracket.
  for (const candidate of [text, text.replace(/("[^"\\]*(?:\\.[^"\\]*)*")|,(?=\s*[}\]])/gs, "$1")]) {
    try { return JSON.parse(candidate); } catch { /* try the next reading */ }
  }
  return null;
}
interface Decoded {
  value: unknown;
  /** The text may hide a request. */
  cut: boolean;
  /** The text holds more than the documents in `value`. In a list of calls, that rest may be a call. */
  loose: boolean;
}
/**
 * Exporters cut long attributes, and half a JSON document can hide a request. Prose is a readable reply, also after JSON.
 * The text is therefore cut only if it ends inside a document or carries a marker. A document that closes but cannot be
 * parsed is just an odd reply, unless something in it looks like a tool call or a masked value.
 */
function decode(value: unknown, depth = 0): Decoded {
  if (typeof value !== "string") return { value, cut: false, loose: false };
  if (depth > MAX_DEPTH) return { value: null, cut: true, loose: true };
  try {
    const read: unknown = JSON.parse(value);
    return typeof read === "string" ? decode(read, depth + 1) : { value: read, cut: false, loose: false };
  } catch { /* prose, several documents, or a broken one */ }
  if (isWithheld(value)) return { value: null, cut: true, loose: true };
  if (ENCODED.test(value)) {
    const start = value.trimStart(), bare = !start.startsWith('"');
    // Without its closing quote the string was cut, perhaps in the middle of an escape.
    const inner = bare ? start.replace(/\\(["\\])/g, "$1") : parsed(start.replace(/\\(?:u[\da-f]{0,3})?$/i, "") + '"');
    if (typeof inner === "string" && inner !== value) { const read = decode(inner, depth + 1); return { ...read, cut: read.cut || !bare }; }
    if (/\\"/.test(value)) return { value: null, cut: true, loose: true };
  }
  const documents: unknown[] = [];
  let broken = false;
  let rest = value, cut = /\[TRUNCATED\]\s*$/i.test(value);
  while (DOCUMENT.test(rest)) {
    rest = rest.slice(rest.search(/[[{]/));
    const { end, whole } = scan(rest), read = whole();
    if (read !== null) documents.push(read);
    broken ||= read === null;
    cut ||= end === null;
    rest = end === null ? "" : rest.slice(end);
  }
  cut ||= (broken || PRINTED.test(value)) && mayHoldCall(value) || BRACKET.test(rest) && showsCall(rest) || PRINTED_RESPONSE.test(value) && !/[)\]]\s*$/.test(value);
  return { value: documents.length > 1 ? documents : documents[0] ?? (cut ? null : value), cut, loose: documents.length > 0 && (broken || /[^\s,;]/.test(rest)) };
}
/** Whether a value has the shape of a whole model response. A reply that is itself JSON shows only what the model said. */
function isResponse(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => isResponse(item, depth + 1));
  const { role, type, choices, candidates, generations, ...item } = object(value);
  return [choices, candidates, generations].some(list => Array.isArray(list) && list.length > 0)
    || [role, type].some(kind => typeof kind === "string" && /^(?:assistant|model|ai)$/i.test(kind))
    || typeof type === "string" && [TEXT_TYPES, REQUEST_TYPES, HOSTED_CALL].some(known => known.test(type))
    || ["output", "message", "messages", "content", "parts"].some(key => isResponse(item[key], depth + 1));
}

/**
 * Requests that no recorded entry accounts for. An entry covers one request, and only if their ids and names agree:
 *
 * - Two known ids must be equal. The same name under another id is another call.
 * - Two known names must be equal. If the ids match, one name may also carry the server namespace of the other.
 * - A missing id or name agrees with anything.
 *
 * When entries run out, the requests that say the least are the ones left over, so doubt is never narrower than the
 * evidence. Claiming by id alone would let one tool's run hide another tool that reused the id.
 *
 * With `merge`, the entries are other descriptions of the same calls and learn the id or name that they lack.
 */
export function unmatched(requests: readonly ToolRequest[], recorded: readonly ToolRequest[], merge = false): ToolRequest[] {
  if (!requests.length || !recorded.length) return [...requests];
  const used = new Set<ToolRequest>(), index = new Map<string, ToolRequest[]>();
  const file = (entry: ToolRequest, ...key: (string | null)[]) => append(index, JSON.stringify(key), [entry]);
  // Every follow-up input is matched against all runs of a long trace, so runs with an unrelated id are skipped first.
  const ids = new Set(requests.map(call => call.id));
  for (const entry of recorded) {
    const { id, name } = entry;
    if (id !== null && !ids.has(id) && !ids.has(null)) continue;
    if (id !== null && name !== null) file(entry, "exact", id, name);
    if (id !== null) file(entry, "id", id);
    if (name !== null) file(entry, "name", name);
    if (id === null) { file(entry, "without id"); file(entry, "without id", name); }
    if (name === null) { file(entry, "without name"); file(entry, "without name", id); }
    file(entry, "any");
  }
  const claim = (call: ToolRequest, entry: ToolRequest) => {
    used.add(entry);
    if (merge) {
      if (call.joined || call.id === null && entry.name === null && entry.id !== null && call.name !== null
        || entry.id === null && call.name === null && call.id !== null && entry.name !== null) entry.joined = true;
      entry.id ??= call.id; entry.name ??= call.name;
    }
    return true;
  };
  const take = (call: ToolRequest, ...key: (string | null)[]) => {
    const options = index.get(JSON.stringify(key));
    for (let next = options?.pop(); next; next = options!.pop()) if (!used.has(next)) return claim(call, next);
    return false;
  };
  const alias = (call: ToolRequest) => {
    const entry = index.get(JSON.stringify(["id", call.id]))?.find(({ name }, at, all) => !used.has(all[at]) && name !== null && inNamespace(name, call.name!));
    return !!entry && claim(call, entry);
  };
  const settle = (calls: ToolRequest[], ...steps: ((call: ToolRequest) => boolean)[]) => steps.reduce((left, step) => left.filter(call => !step(call)), calls);
  const byIdAndName = (calls: ToolRequest[]) => settle(calls, call => take(call, "exact", call.id, call.name), alias, call => take(call, "without id", call.name));
  const group = (hasId: boolean, hasName: boolean) => requests.filter(call => !call.joined && (call.id !== null) === hasId && (call.name !== null) === hasName);
  // Named requests claim entries that state their name before any that do not. A request that says less waits longer.
  let both = byIdAndName(group(true, true)), named = settle(group(false, true), call => take(call, "name", call.name));
  both = settle(both, call => take(call, "without name", call.id), call => take(call, "without name", null));
  named = settle(named, call => take(call, "without name"));
  return [...both, ...named, ...byIdAndName(requests.filter(call => call.joined)),
    ...settle(group(true, false), call => take(call, "id", call.id), call => take(call, "without id")),
    ...settle(group(false, false), call => take(call, "any"))];
}

/** Several attributes can describe one response, in full or in part. Together they name each call once. */
function combine(descriptions: Iterable<ToolRequest[]>): ToolRequest[] {
  const all: ToolRequest[] = [];
  for (const calls of descriptions) all.push(...unmatched(calls, all, true));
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
function turnCalls(conversation: unknown, names: ToolNames): ToolRequest[] {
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
      const reading: Reading = { found: [], finishes: [], unreadable: false };
      collect({ ...item, parts: null, content }, reading);
      names.learn(reading.found);
      calls.push(...distinct(reading.found));
    }
  }
  return [...calls, ...unmatched(results, calls, true)];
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

/** Names that ids stand for in this trace. An id shared by different tools names none of them. */
export class ToolNames {
  private readonly byId = new Map<string, string | null>();
  learn(calls: readonly ToolRequest[]): void {
    for (const { id, name } of calls) if (id !== null && name !== null) this.byId.set(id, (this.byId.get(id) ?? name) === name && this.byId.get(id) !== null ? name : null);
  }
  resolve(call: ToolRequest): ToolRequest {
    return call.name === null && call.id !== null ? { ...call, name: this.byId.get(call.id) ?? null } : call;
  }
}

/** Read the evidence one span holds about tool use. `stored` is null when the stored events were withheld. */
export function readToolRequests(attributes: Entry, stored: ModelEvents | null, generation: boolean, names: ToolNames): SpanRequests {
  const indexed = new Map<string, ToolRequest>(), descriptions = new Map<string, ToolRequest[]>();
  const finishes: unknown[] = [], conversations: unknown[] = generation ? indexedMessages(attributes) : [];
  // `described`: the attributes list the calls of the response. `whole`: a single one does, so none can be missing.
  // `replied`: the attributes hold at least some of the response.
  let described = false, whole = false, replied = false, unreadable = false;
  const describe = (key: string, value: unknown, cut: boolean) => {
    const reading: Reading = { found: [], finishes, unreadable: cut };
    if (CALL_LISTS.has(key)) collectCalls(value, reading);
    else collect(value, reading);
    // Each completion choice holds its own part of the response. A call cut before its name says nothing useful.
    const part = key.replace(/\.\d+\./, "."), calls = distinct(reading.found).filter(call => !cut || call.name !== null);
    append(descriptions, part, calls);
    return reading.unreadable;
  };
  const read = (key: string, raw: unknown): "response" | "text" | "cut" | null => {
    if (generation && HISTORIES.test(key)) {
      // The end of a cut history, where this turn is, is missing.
      const history = decode(raw);
      if (!history.cut) conversations.push(history.value);
    } else if (raw !== null && raw !== undefined && (key === "gen_ai.output.messages" || CALL_LISTS.has(key) || generation && RESPONSES.test(key))) {
      const response = decode(raw), unread = describe(key, CALL_LISTS.has(key) ? raw : response.value, response.cut);
      return unread ? "cut" : CALL_LISTS.has(key) || isResponse(response.value) ? "response" : "text";
    }
    return null;
  };
  for (const [key, value] of Object.entries(attributes)) {
    const part = INDEXED_CALL.exec(key);
    if (part) {
      let call = indexed.get(part[1]);
      if (!call) { indexed.set(part[1], call = { id: null, name: null }); append(descriptions, part[2] ?? part[3], [call]); }
      if (part[4] !== "arguments") call[part[4] as "id" | "name"] = identity(value);
      described = replied = true;
    } else if (generation && FINISH_KEY.test(key)) finishes.push(value);
    else {
      const outcome = read(key, value);
      described ||= outcome === "response"; unreadable ||= outcome === "cut"; replied ||= outcome !== null || INDEXED_TEXT.test(key) || REPLY.test(key);
      whole ||= outcome === "response" && !INDEXED_TEXT.test(key);
    }
  }
  // Attributes are dropped one by one, so an indexed response can lose a call and keep its text.
  unreadable ||= generation && !!stored?.lostAttributes && !whole;
  let cutEvent = generation && (stored === null || stored.lostEvents && !replied);
  const messages: unknown[] = [];
  for (const event of stored?.events ?? []) {
    const role = /^gen_ai\.(system|user|assistant|tool)\.message$/.exec(event.name)?.[1];
    if (!role && event.name !== "gen_ai.choice") {
      for (const [key, value] of Object.entries(event.attributes)) cutEvent = read(key, value) === "cut" || cutEvent;
      continue;
    }
    const body: Entry = {};
    let cut = false;
    for (const [key, value] of Object.entries(event.attributes)) {
      if (CALL_KEYS.has(key)) { body[key] = value; continue; }
      const field = decode(value);
      cut ||= field.cut;
      if (key === "gen_ai.event.content" && !Array.isArray(field.value)) Object.assign(body, object(field.value));
      else body[key === "gen_ai.event.content" ? "content" : key] = field.value;
    }
    if (role) messages.push({ ...body, role });
    else cutEvent = describe(event.name, body, cut) || cutEvent;
  }
  if (messages.length) conversations.push(messages);
  let response = combine(descriptions.values());
  // Object generation can use a forced tool internally and still return the object as its reply.
  if (!response.length && !Object.hasOwn(attributes, "ai.response.object") && finishes.some(reason => TOOL_FINISH.test(JSON.stringify(reason) ?? ""))) {
    response = [{ id: null, name: null }];
  }
  names.learn(response);
  // Stored event values are capped far below attributes. A cut event matters unless an attribute lists the whole
  // response. Plain text does not, because it can stand beside tool calls that only the event carries.
  return { response, turns: conversations.map(conversation => turnCalls(conversation, names)).filter(calls => calls.length), unreadable: unreadable || cutEvent && !described };
}

function eventValue(value: unknown): unknown {
  const [kind, inner] = Object.entries(object(value))[0] ?? [];
  if (kind === "arrayValue") {
    const values = (object(inner).values as unknown[]).map(eventValue);
    // A list at the storage limit may have lost its end.
    return values.length < STORED.valueItems ? values : [...values, "[TRUNCATED]"];
  }
  if (kind === "kvlistValue") return eventAttributes(object(inner).values);
  return inner;
}
function eventAttributes(list: unknown): Entry {
  return Object.fromEntries((Array.isArray(list) ? list : []).map(item => [String(object(item).key), eventValue(object(item).value)]));
}
/** Stands for a response event whose content is missing. */
export const CUT_RESPONSE: SpanEvent = { name: "gen_ai.choice", attributes: { message: "[TRUNCATED]" } };
/** Model events and reported losses from stored OTLP evidence. Null means that the evidence cannot be read. */
export function modelEvents(evidence: string | null | undefined): ModelEvents | null {
  if (!evidence || !/"gen_ai\.|"dropped\w+":\s*[1-9]/.test(evidence)) return { events: [], lostAttributes: false, lostEvents: false };
  let stored: Entry;
  try { stored = object(JSON.parse(evidence)); } catch { return null; }
  const capture = object(stored.capture), lost = (count: unknown) => Number(count) > 0;
  const kept = (Array.isArray(stored.events) ? stored.events : []).map(object).filter(event => typeof event.name === "string" && event.name.startsWith("gen_ai."));
  const events = kept.map(event => ({ name: event.name as string, attributes: eventAttributes(event.attributes) }));
  const dropped = lost(stored.droppedEventsCount) || lost(capture.droppedEvents);
  const size = (source: Entry) => Array.isArray(source.attributes) ? source.attributes.length : 0;
  // The receiver counts what it could not store for the span and its events together. A full span list explains the count.
  const unexplained = lost(capture.droppedAttributes) && size(stored) < STORED.attributes;
  const incomplete = kept.some(event => !INPUT_EVENT.test(event.name as string) && (unexplained || lost(event.droppedAttributesCount) || size(event) >= STORED.attributes));
  if (events.length && dropped || incomplete) events.push(CUT_RESPONSE);
  return { events, lostAttributes: lost(stored.droppedAttributesCount), lostEvents: dropped && !events.length };
}
