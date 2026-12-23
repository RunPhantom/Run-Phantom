import { MAX_KEY, CALLISH_KEY, callId, firstText, identity, isItemId, isRequest, object, parseWhole, readWrapper, ResponseReader, type Entry, type ToolRequest } from "./tool-response";
import { inNamespace } from "./tool-matching";
import { OTLP_EVIDENCE_LIMITS as STORED } from "../spans/otlp-evidence";

export interface SpanEvent { name: string; attributes: Record<string, unknown> }
export interface ModelEvents {
  events: SpanEvent[];
  /** The exporter reports that it left attributes out of the span. */
  lostAttributes: boolean;
  /** Events were left out and no model event is left, so nothing shows whether one held the response. */
  lostEvents: boolean;
  /** The exporter left out events of the span, or attributes of a response event, so a reply read from events may lack a part. */
  replyLost?: boolean;
  /** The span recorded that chunks of a response arrived. */
  streamed?: boolean;
}
export interface SpanRequests {
  /** Calls the model asked for in this span's response. */
  response: ToolRequest[];
  /** Calls after the last user message in this span's input. Each list describes the same turn, so they are never added up. */
  turns: ToolRequest[][];
  /** Names in the response that were not read as a request. */
  mentions: Set<string>;
  /** Names in data of an unknown shape that pairs them with arguments. */
  possible: Set<string>;
  /** Tool names in the unreadable output of a span around the model. That output repeats calls, so a recorded run explains them. */
  repeated: Set<string>;
  /** The same names, but the output says that they were called. */
  called: Set<string>;
  /** Part of the response is missing or was not understood, so it may hide any request. */
  unreadable: boolean;
  /** The span is a model call without a reply or a call of a tool. It may have asked for any tool. */
  silent: boolean;
  /** One attribute holds the whole response of one model call. */
  full: boolean;
  /** The span only prepares a request, so it is not a model call of its own. */
  prepares: boolean;
}

/** OpenInference writes this in place of content that it was told not to record. */
export const HIDDEN = "__REDACTED__";
const CALL_LISTS = new Set(["ai.response.toolCalls", "lk.response.function_calls"]);
/** Attributes that hold the model's words, or its whole response. Unknown exporters are recognized by the last word of the key. */
const REPLIES = /^(?:runphantom\.output|gen_ai\.completion\.\d+\.content|llm\.output_messages\.\d+\.(?:message\.)?content)$/;
const RESPONSES = /^(?:output\.value|gen_ai\.completion)$|(?:^|[._])(?:outputs?|completions?|response|response_data|output_messages|spanOutputs)$/;
const WRAPPED = /^(?:output\.value|traceloop\.entity\.output|runphantom\.output|(?:pydantic_ai\.)?all_messages(?:_events)?)$/;
/** The output of a span whose role is not known, and the name of the tool that it ran. */
const OUTPUTS = /(?:^|[._])outputs?(?:_data)?$|spanOutputs$/, TOOL_NAME = /(?:^|[._])tool[._]?name$/i;
const WORDS = /^(?:ai\.response\.(?:text|object)|lk\.response\.text)$|\.message_content\.text$/;
const NOT_RESPONSE = /input|prompt|request|definition|usage|token|parameter|schema|metadata|choice\b/i;
const HISTORIES = /^(?:gen_ai\.(?:input\.messages|prompt)|ai\.prompt(?:\.messages)?|input\.value|traceloop\.entity\.input|lk\.chat_ctx|runphantom\.input|request_data)$/;
const INDEXED_CALL = /^((llm\.output_messages)\.\d+\.(?:message\.)?(?:tool_calls\.\d+|function_call(?=_))|(gen_ai\.completion)\.\d+\.(?:tool_calls\.\d+|function_call))(?:\.(?:.+\.)?|_)(id|name|arguments|type)$/;
/** The same in the attributes of an exporter that is not known. */
const LISTED_CALL = /^(.*(?:tool|function)_?calls?(?:\.\d+)?)\.(?:.+\.)?(id|name)$/i;
const INPUT_EVENT = /^gen_ai\.(?:system|user|assistant|tool)\.message$/;
const INDEXED_TEXT = /^(?:llm\.output_messages|gen_ai\.completion)\.\d+\..*content/;
const INDEXED_MESSAGE = /^(gen_ai\.prompt|llm\.input_messages)\.(\d+)\.(?:message\.)?(?:(role|content|tool_call_id|name)|tool_calls\.(\d+)\.(?:.+\.)?(id|name))$/;
const FINISH_KEY = /(?:^|[._])(?:finish_?reasons?|stop_?reason)$/i;
const TOOL_FINISH = /\b(?:tool[-_]?(?:calls?|use)|function[-_]?call)\b/i;

/** Append in place: a long trace repeats the same keys thousands of times. */
export function append<K, V>(map: Map<K, V[]>, key: K, items: readonly V[]): void {
  const list = map.get(key);
  if (list) list.push(...items); else map.set(key, [...items]);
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

/** The calls of one reading. A result that belongs to one of them is not another call. */
function requestsIn(reader: ResponseReader): ToolRequest[] {
  const [found, results] = [reader.found, reader.results].map(calls => distinct(calls).map(call => call.id !== null && isItemId(call.id) ? { ...call, id: null } : call));
  return [...found, ...unmatched(results, found, true)];
}

/** Every follow-up input is matched against all runs of a trace, so those are filed only once. */
const indexes = new WeakMap<readonly ToolRequest[], Map<string, ToolRequest[]>>();
function indexed(recorded: readonly ToolRequest[]): Map<string, ToolRequest[]> {
  const index = new Map<string, ToolRequest[]>();
  const file = (entry: ToolRequest, ...key: (string | null)[]) => append(index, JSON.stringify(key), [entry]);
  for (const entry of recorded) {
    const { id, name } = entry;
    if (id !== null && name !== null) file(entry, "exact", id, name);
    if (id !== null) file(entry, "id", id);
    if (name !== null) file(entry, "name", name);
    if (id === null) { file(entry, "without id"); file(entry, "without id", name); }
    if (name === null) { file(entry, "without name"); file(entry, "without name", id); }
    file(entry, "any");
  }
  return index;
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
  const used = new Set<ToolRequest>(), next = new Map<string, number>();
  let index = merge ? undefined : indexes.get(recorded);
  if (!index) index = indexed(recorded);
  if (!merge) indexes.set(recorded, index);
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
    const from = JSON.stringify(key), options = index.get(from) ?? [];
    for (let at = (next.get(from) ?? options.length) - 1; at >= 0; at--) {
      next.set(from, at);
      if (!used.has(options[at])) return claim(call, options[at]);
    }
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

/** A serialized LangChain message keeps its fields one level deeper. */
function message(raw: unknown): { item: Entry; role: string | null } {
  const outer = object(raw), item = firstText(outer.role) ? outer : object(outer.kwargs ?? outer.data ?? outer);
  return { item, role: firstText(item.role, item.type) };
}
/** Whether a message starts a turn. Providers also send tool results in the user role. */
function startsTurn(raw: unknown): boolean {
  const { item, role } = message(raw);
  if (role !== "user" && role !== "human" || firstText(item.tool_call_id)) return false;
  const content = typeof item.content === "string" && item.content.startsWith("[") ? parseWhole(item.content) : item.parts ?? item.content, parts = Array.isArray(content) ? content : [];
  return !parts.length || parts.some(part => !requestsIn(new ResponseReader().response([part], "detail")).length);
}
/** Calls and results after the last user message ran in this turn, and earlier ones belong to earlier turns. Returns nothing if a message has no known role. */
function turnCalls(conversation: unknown, names: ToolNames): ToolRequest[] {
  const source = object(conversation);
  const list = [conversation, source.messages, source.items, source.input, source.contents].find(Array.isArray)?.flat() ?? [];
  if (!list.every(raw => message(raw).role)) return [];
  const reader = new ResponseReader();
  for (const raw of list.slice(list.map(startsTurn).lastIndexOf(true) + 1)) reader.response([message(raw).item], "answer");
  const calls = requestsIn(reader);
  names.learn(calls);
  return calls;
}

function indexedMessages(attributes: Entry): unknown[][] {
  const conversations = new Map<string, Map<number, Entry & { tool_calls: Entry[] }>>();
  for (const [key, value] of Object.entries(attributes)) {
    const part = key.length > MAX_KEY ? null : INDEXED_MESSAGE.exec(key);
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

/** Several calls share one attribute, with a comma between them. */
export function namedTools(attributes: Entry): ToolRequest[] {
  const [names, ids] = ["gen_ai.tool.name", "gen_ai.tool.call.id"].map(key => [typeof attributes[key] === "string" && attributes[key].trim().startsWith("[") ? parseWhole(attributes[key]) : attributes[key]].flat().flatMap(value => typeof value === "string" ? value.split(",") : []).map(item => item.trim()).filter(Boolean));
  if (names.length && ids.length && names.length !== ids.length) return names.map(name => ({ id: null, name: identity(name) }));
  return Array.from({ length: Math.max(names.length, ids.length) }, (_, index) => ({ id: callId(ids[index]), name: identity(names[index]) }));
}

/** Calls that a span around the model lists, such as a chain with its messages or its steps. */
function wrappedCalls(read: unknown, names: ToolNames): ToolRequest[] {
  if (!read || typeof read !== "object") return [];
  const source = object(read), list = [read, source.messages].find(Array.isArray)?.flat();
  if (list?.some(startsTurn)) return turnCalls(list, names);
  return requestsIn(new ResponseReader().response(read, "detail"));
}

/**
 * Pydantic AI and Logfire write the messages of a call and its reply to one attribute, in the form of span events. The
 * reply is a `gen_ai.choice`, or what the assistant says after the last input.
 */
function exchange(value: unknown): { messages: Entry[]; reply: Entry[] } | null {
  const list = typeof value === "string" ? parseWhole(value) : value;
  if (!Array.isArray(list) || !list.every(item => typeof object(item)["event.name"] === "string")) return null;
  const messages = list.map((item: Entry) => {
    const { "event.name": name, message, ...fields } = item;
    return { name, body: { role: "assistant", ...fields, ...(message === undefined ? {} : message && typeof message === "object" ? message : { content: message }) } as Entry };
  });
  const start = messages.map(({ name, body }) => name !== "gen_ai.choice" && ["user", "system", "developer", "tool"].includes(String(body.role))).lastIndexOf(true) + 1;
  return { messages: messages.map(({ body }) => body), reply: messages.slice(start).map(({ body }) => body) };
}

/** What an exporter with attributes of its own calls the span, such as `mlflow.spanType` or `langfuse.observation.type`. */
export function statedRole(attributes: Entry): "model" | "tool" | null {
  const kinds = Object.entries(attributes).flatMap(([key, value]) => typeof value === "string" && /(?:span[._]?type|observation\.type)$/i.test(key) ? [value.replace(/"/g, "").toLowerCase()] : []);
  return kinds.includes("tool") ? "tool" : kinds.some(kind => /^(?:llm|chat_model|generation)$/.test(kind)) ? "model" : null;
}
/** Semantic Kernel names its model calls `chat.completions`. */
export const isModelOperation = (attributes: Entry) => /^(?:chat|text)[._](?:streaming_)?completions?$/.test(String(attributes["gen_ai.operation.name"]));

/** Whether a span without a stated role still holds a model response, as those of Google ADK and older Logfire versions do. */
export function holdsResponse(attributes: Entry): boolean {
  const keys = Object.keys(attributes);
  if (keys.some(key => /(?:^|[._])llm_response$/.test(key))) return true;
  const request = typeof attributes.request_data === "string" ? object(parseWhole(attributes.request_data)) : {};
  const model = firstText(attributes["gen_ai.request.model"], request.model);
  return model !== null && !/embed/i.test(model) && (keys.includes("events") || keys.includes("response_data") || Array.isArray(request.messages));
}
/** The attribute holds the words of the model, so JSON in it is an answer unless it is a list of parts. */
export const isReplyText = (key: string): boolean => WORDS.test(key) || INDEXED_TEXT.test(key) || REPLIES.test(key) && key !== "runphantom.output";
/** Whether an attribute of a model call or of its events holds the response or a part of it. */
export const isResponseKey = (key: string): boolean => key === "events" || key === "message" || key === "content" || key === "gen_ai.event.content" || !NOT_RESPONSE.test(key) && !CALL_LISTS.has(key) && (key === "gen_ai.output.messages" || RESPONSES.test(key) || REPLIES.test(key) || WORDS.test(key) || INDEXED_TEXT.test(key) && !/\.type$/.test(key));
/** Whether the attributes of a failed call show that some of a response had arrived. Logfire copies the requested model to the response model. */
function answered(attributes: Entry, stored: ModelEvents | null): boolean {
  return !!stored?.streamed || !!stored?.events.some(event => !INPUT_EVENT.test(event.name))
    || Object.entries(attributes).some(([key, value]) => /^(?:gen_ai|ai|llm)\.response\.(?!model$)|first_?(?:chunk|token)/i.test(key) || FINISH_KEY.test(key) || /(?:output|completion)_?tokens$|token_count\.(?:output|completion)$/i.test(key) && Number(value) > 0);
}

/**
 * Read the evidence one span holds about tool use. `stored` is null when the stored events were withheld. The `payload`
 * column is read only if no attribute holds any of the response, because it usually repeats one.
 */
export function readToolRequests(attributes: Entry, stored: ModelEvents | null, generation: boolean, names: ToolNames, payload: string | null = null, failed = false, roleless = false): SpanRequests {
  const indexed = new Map<string, ToolRequest>(), descriptions = new Map<string, ToolRequest[]>(), mentions = new Set<string>(), repeated = new Set<string>(), called = new Set<string>(), possible = new Set<string>();
  const finishes: unknown[] = [], conversations: unknown[] = generation ? indexedMessages(attributes) : [], wrapped: ToolRequest[][] = [];
  // `described`: the attributes list the calls of the response. `whole`: a single one does, so none can be missing.
  // `replied`: the attributes hold at least some of the response.
  let described = false, whole = false, replied = false, unreadable = false, said = false, asks = false;
  const replies = new Set(Object.entries(attributes).flatMap(([key, value]) => typeof value === "string" && (REPLIES.test(key) || WORDS.test(key)) ? [value.trim()] : []));
  const describe = (key: string, value: unknown): ResponseReader => {
    const reader = new ResponseReader(), reply = REPLIES.test(key) || typeof value === "string" && replies.has(value.trim());
    if (CALL_LISTS.has(key) || CALLISH_KEY.test(key)) { reader.calls(value); reader.recognized = true; } else reader.response(value, reply || key === "gen_ai.choice" ? "answer" : "raw");
    said ||= reader.said;
    finishes.push(...reader.finishes);
    reader.mentions.forEach(name => mentions.add(name));
    reader.possible.forEach(name => possible.add(name));
    // Each completion choice holds its own part of the response. A call cut before its name says nothing useful.
    append(descriptions, key.replace(/\.\d+\./, "."), requestsIn(reader).filter(call => !reader.unreadable || call.name !== null));
    return reader;
  };
  // An event of a step around the model holds messages under the same keys as a model call.
  const read = (key: string, raw: unknown, inEvent = false): "response" | "text" | "cut" | null => {
    if (raw === null || raw === undefined || generation && raw === HIDDEN && !CALL_LISTS.has(key) && !CALLISH_KEY.test(key)) return null;
    // LlamaIndex marks the step that prepares a request as a model call, with the request as its output.
    if (generation && key === "output.value" && typeof raw === "string" && raw.startsWith("{") && raw.includes('"messages"') && isRequest(parseWhole(raw))) { asks = true; return null; }
    const messages = generation || inEvent && key.startsWith("gen_ai.");
    if (messages && HISTORIES.test(key)) conversations.push(typeof raw === "string" ? parseWhole(raw) : raw);
    else if (generation && key === "events") {
      const read = exchange(raw);
      if (!read) return "cut";
      conversations.push(read.messages);
      return describe(key, read.reply).unreadable ? "cut" : "response";
    } else if (key === "gen_ai.output.messages" || CALL_LISTS.has(key) || messages && !NOT_RESPONSE.test(key) && (RESPONSES.test(key) || REPLIES.test(key) || CALLISH_KEY.test(key) && typeof raw !== "number")) {
      const reader = describe(key, raw);
      // Older Logfire versions join the text of a stream and drop its tool calls. The old completions API has none.
      if (key === "response_data" && attributes["gen_ai.operation.name"] !== "text_completion" && typeof raw === "string" && "combined_chunk_content" in object(parseWhole(raw))) return "cut";
      // ADK writes a note in place of a response that it could not serialize.
      if (/llm_response$/.test(key) && typeof raw === "string") {
        const response = parseWhole(raw);
        if (typeof response === "string" || object(response).partial === true) return "cut";
      }
      return reader.unreadable ? "cut" : reader.recognized ? "response" : "text";
    } else if (generation && WORDS.test(key) && typeof raw === "string") {
      const reader = new ResponseReader();
      reader.quote(raw);
      said ||= reader.said;
      if (reader.found.length) append(descriptions, key, reader.found);
      reader.mentions.forEach(name => mentions.add(name));
      return reader.unreadable ? "cut" : "text";
    } else if (!generation && (WRAPPED.test(key) || roleless && OUTPUTS.test(key))) {
      const wrapper = readWrapper(raw);
      wrapped.push(wrappedCalls(wrapper.read, names));
      wrapper.names.forEach(name => repeated.add(name));
      wrapper.calls.forEach(name => called.add(name));
    } else if (roleless && !generation && TOOL_NAME.test(key) && typeof raw === "string" && identity(raw) && !/^(?:none|null)$/i.test(raw)) {
      called.add(raw);
    }
    return null;
  };
  for (const [key, value] of Object.entries(attributes)) {
    // Such a key can still end in the name of a call, but reading it could take too long.
    if (key.length > MAX_KEY) { unreadable ||= generation; continue; }
    const part = INDEXED_CALL.exec(key) ?? (generation && !NOT_RESPONSE.test(key) ? LISTED_CALL.exec(key) : null);
    if (part) {
      const field = part[part.length - 1];
      let call = indexed.get(part[1]);
      if (!call) { indexed.set(part[1], call = { id: null, name: null }); append(descriptions, part.length > 3 ? part[2] ?? part[3] : "listed calls", [call]); }
      if (field === "id") call.id = callId(value); else if (field === "name") call.name = identity(value);
      described = replied = said = true;
    } else if (generation && FINISH_KEY.test(key)) finishes.push(value);
    else {
      const outcome = read(key, value);
      described ||= outcome === "response"; unreadable ||= outcome === "cut"; replied ||= outcome !== null || INDEXED_TEXT.test(key);
      said ||= INDEXED_TEXT.test(key) && !REPLIES.test(key) && !WORDS.test(key) && !/\.type$/.test(key) && value !== HIDDEN;
      whole ||= outcome === "response" && !INDEXED_TEXT.test(key);
    }
  }
  // OpenLIT names the calls of a response in the attributes that otherwise describe a tool run.
  if (generation) append(descriptions, "named tools", namedTools(attributes));
  if (generation && !said && !asks && payload !== null) {
    const outcome = read("runphantom.output", payload);
    described ||= outcome === "response"; unreadable ||= outcome === "cut"; replied = true;
  }
  // Attributes are dropped one by one, so an indexed response can lose a call and keep its text.
  unreadable ||= generation && !!stored?.lostAttributes && !whole;
  let cutEvent = generation && (stored === null || stored.lostEvents && !replied);
  const messages: unknown[] = [];
  for (const event of stored?.events ?? []) {
    const role = /^gen_ai\.(system|user|assistant|tool)\.message$/.exec(event.name)?.[1];
    if (!role && event.name !== "gen_ai.choice") {
      for (const [key, value] of Object.entries(event.attributes)) cutEvent = read(key, value, true) === "cut" || cutEvent;
      append(descriptions, event.name, namedTools(event.attributes));
      continue;
    }
    const { "gen_ai.event.content": content, ...rest } = event.attributes;
    const fields = role ? rest : Object.fromEntries(Object.entries(rest).filter(([key]) => !key.startsWith("gen_ai.")));
    const inner = typeof content === "string" ? parseWhole(content) : content;
    const body = inner && typeof inner === "object" && !Array.isArray(inner) ? { ...fields, ...inner } : content === undefined ? fields : { ...fields, content };
    if (role) messages.push({ ...body, role });
    else cutEvent = describe(event.name, { ...body, role: "assistant" }).unreadable || cutEvent;
  }
  if (messages.length) conversations.push(messages);
  let response = combine(descriptions.values());
  // Object generation can use a forced tool internally and still return the object as its reply.
  if (!response.length && !Object.hasOwn(attributes, "ai.response.object") && finishes.some(reason => TOOL_FINISH.test(JSON.stringify(reason) ?? ""))) {
    response = [{ id: null, name: null }];
  }
  names.learn(response);
  // A model always answers something, so a span without a reply or a call left it out. A failed call may have had none.
  const silent = generation && !said && !response.length && !((failed || asks) && !answered(attributes, stored));
  // Stored event values are capped far below attributes. A cut event matters unless an attribute lists the whole
  // response. Plain text does not, because it can stand beside tool calls that only the event carries.
  return { response, turns: [...conversations.map(conversation => turnCalls(conversation, names)), ...wrapped].filter(calls => calls.length), mentions, possible, repeated, called, unreadable: unreadable || cutEvent && !described,
    silent, full: generation && whole && said && !unreadable && !cutEvent && !failed, prepares: asks && !said && !response.length && !answered(attributes, stored) };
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
  const streamed = /"name":\s?"[^"]{0,80}(?:chunk|first[ _]?token)/i.test(evidence ?? "");
  if (!evidence || !/"gen_ai\.|"dropped\w+":\s*[1-9]/.test(evidence)) return { events: [], lostAttributes: false, lostEvents: false, streamed };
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
  return { events, lostAttributes: lost(stored.droppedAttributesCount), lostEvents: dropped && !events.length, streamed,
    replyLost: lost(stored.droppedEventsCount) || kept.some(event => !INPUT_EVENT.test(event.name as string) && lost(event.droppedAttributesCount)) };
}
