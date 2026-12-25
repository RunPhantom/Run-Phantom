import { hasDuplicateJsonKeys } from "../json-keys";
import { UNAVAILABLE_EVIDENCE } from "./protocol";

/**
 * Reads one model response. A response proves that no tool was requested only if all of it was understood, so the
 * reader looks for reasons to accept data, never for a list of dangerous formats:
 *
 * - Data that opens as a message, a part or a provider reply must follow that grammar to the end. Whatever does not
 *   fit makes the response unreadable.
 * - Any other JSON is the model's own answer. It is readable unless one of its keys or types speaks of tool use and no
 *   request can be read there.
 * - Text is readable unless it stops inside a document or shows a call.
 *
 * Every identifier that was seen but not read as a request is kept in `mentions`, whatever its field is called. A tool
 * with that name stays in doubt. This does not depend on any format.
 *
 * The text is whatever a model wrote and is read on the thread that serves every request. Each pattern that meets it
 * must take linear time: two neighbouring parts of a pattern may never match the same characters without a bound.
 */

/** Null fields are unknown: usage-only telemetry can show that a tool was requested without naming it. */
export interface ToolRequest {
  id: string | null;
  name: string | null;
  /** The id and the name come from separate descriptions that share neither, so they may belong to two calls. */
  joined?: true;
}
export type Entry = Record<string, unknown>;

// Snapshots list at most 200 tools, so a longer response can never be matched in full.
export const MAX_REQUESTS = 201;
const MAX_DEPTH = 24;
export const MAX_KEY = 256;

export function object(value: unknown): Entry { return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {}; }
export function firstText(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string" && value.length > 0) ?? null;
}
/** Only mask characters, however many: some masks keep the length of what they replaced. */
const MASK_RUN = /^(?:[*#•●█■\s]{3,}|[xX\s]{4,})$/;
const HIDDEN = "(?:redacted|masked|filtered|removed|hidden|omitted|elided|scrubbed|withheld|sensitive)(?![a-z])";
// At most one word stands before the marker word, and no list or field follows it. Anything else in brackets is data or code.
const LABEL = `(?:[a-z]{1,20}[ _-])?${HIDDEN}(?:[ _-][^\\[\\]<>(){},:=]{0,80})?`;
const MARKERS = new RegExp([`\\[{1,3}${LABEL}\\]{1,3}`, `<{1,3}${LABEL}>{1,3}`, `\\{{1,3}${LABEL}\\}{1,3}`,
  // Without square brackets a sentence can hold these words, so the marker has to stand alone.
  "\\((?:redacted|masked)\\)", "redacted", "__\\w{0,20}(?:redacted|masked)\\w{0,20}__", "\\[object Object\\]", "(?:(?:md5|sha\\d{1,3})[:=-])?(?=\\d{0,127}[a-f])[0-9a-f]{32,128}(?![0-9a-f])"].join("|"), "iy");
const BETWEEN_MARKERS = /[*#\s,;.]*/y;
/**
 * Whether the text is a list of markers. They are read one by one, because one pattern for the whole list can take exponential
 * time. No marker starts with a character that can stand between two, so the first text that is neither settles it.
 */
function isReplaced(text: string): boolean {
  for (let at = 0, markers = 0; ; markers++) {
    BETWEEN_MARKERS.lastIndex = at;
    at += BETWEEN_MARKERS.exec(text)![0].length;
    if (at === text.length) return markers > 0;
    MARKERS.lastIndex = at;
    const marker = MARKERS.exec(text);
    if (!marker) return false;
    at += marker[0].length;
  }
}
/** Whether markers, a mask or a hash replaced the whole value. */
export function isWithheld(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return UNAVAILABLE_EVIDENCE.exec(value)?.[0] === text || text.length >= 3 && MASK_RUN.test(text) || text.length <= 16_384 && isReplaced(text);
}
/** A mask hides at least part of a name, so the text does not say which tool it was. */
export function isMasked(name: string): boolean {
  return UNAVAILABLE_EVIDENCE.test(name) || !/[\p{L}\p{N}]/u.test(name) || /[*•…%=<>[\]{}\p{So}]|([^\p{L}\p{N}\s])\1\1|\.\.|##|\?\?|X{3,}/u.test(name)
    || /(?:^|[^\p{L}\p{N}])(?:redacted|masked)(?:$|[^\p{L}\p{N}])|^(?:removed|hidden|filtered|omitted|elided|scrubbed|withheld)$/iu.test(name);
}
/** A masked or cut identity is unknown. Reading it as a name would make it differ from every recorded run. */
export function identity(...values: unknown[]): string | null {
  const text = firstText(...values);
  return text === null || isMasked(text) || /^x{3,}$/.test(text) ? null : text;
}

/** The Responses API gives a call an id of its own and another one, `fc_...`, for its place in the output. No run has that one. */
export function callId(...values: unknown[]): string | null {
  const id = identity(...values);
  return id !== null && isItemId(id) ? null : id;
}
export const isItemId = (id: string) => /^fc_\w{6,}$/.test(id);

/** One spelling for `toolName`, `tool_name` and `tool-name`. */
const plain = (whole: string) => {
  // No name of a field or a type is longer, and some patterns take quadratic time.
  const key = whole.length > MAX_KEY ? whole.slice(0, MAX_KEY) : whole;
  const known = spelled.get(key);
  if (known !== undefined) return known;
  const name = key.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  if (spelled.size > 4096) spelled.clear();
  if (key.length <= 64) spelled.set(key, name);
  return name;
};
// Every message of a long trace repeats the same few keys.
const spelled = new Map<string, string>();
const words = (list: string) => new Set(list.split(" "));
/** A key or a type that speaks of tool use. */
const TOOLISH = /tool(?!s?(?:box|bar|tip|kit|ing))|^functions?$|function(?:call|name|response|result|args|arguments)|callid/;
/** Words that name a call or its result, and not only a tool. Values and program text are held to this one. */
const CALLISH = /tool\w*(?:call|use|name|args|arguments|input|result|response|output|request|invocation)|functions?(?:call|response|result|name)|callid/;
/** An attribute whose name says that it lists calls, whoever exports it. */
export const CALLISH_KEY = /(?:tool|function)[-_.]?(?:calls?|uses?)\b(?!.*\.(?:id|name|arguments|result)$)/i;
const RESULT = /result|response|output|return/;
const FINISH = /(?:finish|stop|done)reasons?$/;
const ID_KEYS = ["callid", "toolcallid", "tooluseid", "id"];
const NAME_KEYS = ["toolname", "functionname", "recipientname", "name", "tool", "function"];
const ARGUMENT_KEYS = ["arguments", "args", "input", "toolinput", "toolargs", "toolarguments", "toolkwargs", "kwargs", "rawinput"];
const KIND_KEYS = ["type", "partkind", "blocktype", "contenttype", "itemtype", "kind"];
/**
 * Every Responses API reply counts the use of these hosted tools, also when none ran. Only that exact form is known to mean nothing.
 * A count above zero, another name or another field stays a call that is not listed.
 */
const COUNTED_TOOLS = ["image_gen", "web_search"], COUNTER = /^(?:num_requests|(?:[a-z]+_)*tokens(?:_details)?)$/;
const isZeroCount = (value: unknown): boolean => {
  const counts = Object.entries(object(value));
  return counts.some(([, count]) => count === 0) && counts.every(([key, count]) => COUNTER.test(key) && (count === 0 || count === null || key.endsWith("_details") && isZeroCount(count)));
};
const countsNothing = (value: unknown): boolean => {
  const tools = Object.entries(object(value));
  return tools.length > 0 && tools.every(([name, counts]) => COUNTED_TOOLS.includes(name) && isZeroCount(counts));
};
/** Settings and plans that a reply repeats. They name tools without calling one. */
const SETTINGS = words("toolchoice toolconfig toolplan paralleltoolcalls maxtoolcalls disableparalleltooluse");
/** Where a reply lists the tools that the model could have called. */
const OFFERED = /^(?:available|mcp|bound)?(?:tools|functions|tool(?:definitions?|defs|specs|schemas?|list))$/;
/** Where a reply names its sources. An earlier tool result can be one of them, which is no new call. */
const CITED = /citation|annotation|^sources?$/;
/** Objects that describe a reply or a type. They are no arguments. */
const DESCRIBES = /usage|token|metric|metadata|header|timing|schema|filterresult/;
/** Fields whose value labels the reply, such as a provider in program style. */
const CATEGORY = /provider|tier|category|reason|format|mime|language|severity/;
/** Fields of a reply that hold more of the reply. */
const CONTENT = words("content contents parts blocks message messages choices candidates generations output outputs delta kwargs reply replies raw response summary reasoning reasoningcontent items steps data citationscontent refusal");
/** Fields of a known reply whose objects belong to it, even if they do not look like it. */
const SLOTS = words("choices candidates message delta content");
/** What a message without any content still states. */
const SHELL = words("role type kind id index name model status finishreason stopreason stopsequence logprobs message audio");
const SPEAKERS = /^(?:assistant|model|ai|aimessage|aimessagechunk|bot|chatbot)$/, OTHERS = /^(?:user|human|system|developer)$/, RUNNERS = /^(?:tool|function|toolmessage|ipython)$/;
const PART_KINDS = words("text outputtext inputtext summarytext reasoning reasoningtext thinking redactedthinking refusal image imageurl outputimage file audio outputaudio video document media source sourceurl"
  + " sourcedocument stepstart stepfinish compaction citation json object constructor chatgeneration chatgenerationchunk generation response chatcompletion mcplisttools");
/** Reasoning can stand before a call that the exporter left out, so alone it is no reply. */
const THOUGHT = /reasoning|thinking|summary/;
const MEDIA = /image|audio|video|file|document|media|refusal/;
const WORDS = /^(?:text|outputtext|inputtext|summarytext|reasoning|reasoningtext|thinking|refusal)$/;
/** Tools that a provider runs itself and lists without a name. */
const HOSTED = /^(web_search|file_search|computer|code_interpreter|image_generation|local_shell|shell|apply_patch|tool_search)_call$/;
const HOSTED_TOOLS = /^(?:websearch|filesearch|computer|codeinterpreter|codeexecution|mcp|imagegeneration|localshell|shell|applypatch|toolsearch|bash|texteditor|googlesearch)\w*$/;
/** A provider that withholds a reply says so. */
const BLOCKED = /refus|safety|filter|block|prohibit|recitation|spii/i;
/** Values that differ in every response and never name a tool. */
const LABELS = /(?:^|request|response|message|item|run|trace|span|generation)ids?$|model|fingerprint|timestamp|created|signature|encrypted|version|^object$|^role$|^status$/;
/** Labels that are different in every response, so keeping them would only crowd out names. */
const OPAQUE = /ids?$|fingerprint|timestamp|created|signature|encrypted/;
const NAME = /^[\p{L}_$][\p{L}\p{N}_$.:/-]*$/u;
/** A name in program style, such as `issue_refund` or `issueRefund`, and not an address or a file. */
const PROGRAM_STYLE = /^(?!.*(?::\/\/|\.(?:[cm]?[jt]sx?|json|md|html?|css|py|txt|pdf|png)$))\p{L}+(?:(?:[_.:/-]+\p{L}+)+|\p{Ll}\p{Lu}\p{L}*)$/u;

const isCodeName = (text: string) => text.length <= 128 && PROGRAM_STYLE.test(text);

type Fields = Map<string, unknown>;
const readFields = new WeakMap<Entry, Fields>();
/** The fields of an object under one spelling. A field that is null says nothing. */
function fieldsOf(item: Entry): Fields {
  const known = readFields.get(item);
  if (known) return known;
  const fields: Fields = new Map();
  readFields.set(item, fields);
  for (const [key, value] of Object.entries(item)) if (value !== null && !fields.has(plain(key))) fields.set(plain(key), value);
  return fields;
}
/** The first of these fields that holds text. */
function textIn(fields: Fields, keys: readonly string[]): string | null {
  for (const key of keys) { const value = fields.get(key); if (typeof value === "string" && value) return value; }
  return null;
}
const kindOf = (fields: Fields) => textIn(fields, KIND_KEYS) ?? "";
/** Nothing that could name a call: no value, or only counters. */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || typeof value !== "object") return typeof value !== "string" || /^(?:none|null|undefined|false)?$/i.test(value.trim());
  return Array.isArray(value) ? value.every(item => typeof item !== "object" && isEmpty(item)) : Object.values(value).every(item => typeof item !== "object" && typeof item !== "string" || item === null);
}
function isDefinition(value: unknown): boolean {
  const fields = fieldsOf(object(value)), inner = fields.get("function"), own = typeof inner === "object" ? fieldsOf(object(inner)) : fields, has = (...keys: string[]) => keys.some(key => own.has(key));
  if (has("args", "arguments", "input", "callid", "toolcallid")) return false;
  if (!has("name")) return has("functiondeclarations") || HOSTED_TOOLS.test(plain(kindOf(fields)));
  return isSchema(own.get("parameters")) && has("parameters", "description", "inputschema", "jsonschema");
}
function isSchema(value: unknown): boolean {
  return value === undefined || ["type", "properties", "$ref"].some(key => key in object(value)) || isEmpty(value);
}

/** The AI SDK keeps the event that opens a stream of Anthropic as a part. The event comes before all content, so it holds none. */
const isStreamMark = (item: Entry) => item.type === "custom" && item.kind === "anthropic.message_start" && Object.keys(item).length === 2;

/** Read a call from fields that only a call has. In a list of calls, `expected` accepts any object. */
function readCall(item: Entry, expected = false): { request: ToolRequest; result: boolean } | null {
  const fields = fieldsOf(item), kind = kindOf(fields), type = plain(kind);
  const inner = [fields.get("function"), fields.get("custom")].find(value => value && typeof value === "object"), definition = fieldsOf(object(inner));
  const has = (keys: readonly string[]) => keys.some(key => fields.has(key));
  // AI SDK messages carry the name in the type: `tool-issue_refund`.
  const typed = fields.has("toolcallid") && !CALLISH.test(type) ? /^tool-(.+)$/.exec(kind)?.[1] : undefined;
  const named = firstText(definition.get("name"), typed, textIn(fields, NAME_KEYS)), hosted = HOSTED.exec(kind)?.[1];
  const request = { id: identity(textIn(fields, ID_KEYS)), name: identity(named ?? hosted) };
  const result = RESULT.test(type) && TOOLISH.test(type) || /call_output$/.test(kind) || ["output", "result", "response"].some(key => fields.has(key));
  const isCall = expected || typed !== undefined || hosted !== undefined || (CALLISH.test(type) || type === "mcpcall" || type === "customtoolcall") && !/^mcplist/.test(type)
    || inner !== undefined && !isDefinition(item) && (definition.has("name") && (has(ID_KEYS) || ARGUMENT_KEYS.some(key => definition.has(key))))
    || typeof (fields.get("toolname") ?? fields.get("functionname") ?? fields.get("tool")) === "string" && (has(ID_KEYS) || has(ARGUMENT_KEYS))
    || typeof fields.get("name") === "string" && (has(["arguments", "callid", "toolcallid"]) || has(["args"]) && (fields.has("id") || typeof fields.get("args") === "object") || !isSchema(fields.get("parameters")) || Object.keys(object(fields.get("parameters"))).length > 0 && !["type", "properties", "$ref"].some(key => key in object(fields.get("parameters"))));
  // What the JSON agents of LangChain ask for.
  const action = fields.get("action");
  if (!isCall && typeof action === "string" && fields.has("actioninput") && !NO_ACTION.test(action)) return { request: { id: null, name: identity(action) }, result: false };
  return isCall ? { request, result } : null;
}

/** Whose data is read. `raw`: a dump of the whole response. `answer`: the model's own words. `detail`: metadata. */
type Origin = "raw" | "answer" | "detail";
export class ResponseReader {
  readonly found: ToolRequest[] = [];
  readonly results: ToolRequest[] = [];
  readonly finishes: unknown[] = [];
  readonly mentions = new Set<string>();
  /** Names that sit beside an object in data of an unknown shape, as a call and its arguments would. */
  readonly possible = new Set<string>();
  /** Part of the response is missing or was not understood, so it may hide any request. */
  unreadable = false;
  /** Something speaks of a tool call that could not be read. */
  marked = false;
  /** The response states a reply or a call, so it is not just an empty shell. */
  said = false;
  /** A name stands beside its arguments, whatever the two fields are called. */
  private paired = false;
  /** The data is a message, a list of parts or a provider reply, and not a JSON answer. */
  recognized = false;

  /** `wary`: the data is a field that the grammar of a known reply does not have. */
  constructor(private readonly wary = false) {}

  /** Read the value of an attribute or a body that can hold a response. */
  response(value: unknown, origin: Origin): this {
    const read = typeof value === "string" ? parseWhole(value) : value;
    this.recognized = (Array.isArray(read) ? read : [read]).some(item => isGrammar(typeof item === "string" ? parseWhole(item) : item));
    this.value(value, origin, 0);
    return this;
  }
  /** Read a value that holds nothing but calls. Whatever is left of it that is not a call may hide one. */
  calls(value: unknown, result = false, depth = 0): this {
    if (depth > MAX_DEPTH) { this.mark(); return this; }
    if (typeof value === "string") {
      const read = parseWhole(value);
      if (typeof read === "string" || hasRepeatedKeys(value)) {
        if (/^(?:none|null|undefined)?$/i.test(value.trim())) { this.said ||= value.trim() !== ""; return this; }
        this.mark();
        this.text(value, "raw", depth + 1);
      } else this.calls(read, result, depth + 1);
    } else if (Array.isArray(value)) {
      this.said ||= !value.length;
      for (const item of value) { if (this.found.length >= MAX_REQUESTS) break; if (item !== null) this.calls(item, result, depth + 1); }
    } else if (value && typeof value === "object") {
      if (!Object.keys(value).length && depth === 0) return this;
      const { request, result: ran } = readCall(value as Entry, true)!;
      const before = this.found.length + this.results.length, listed = this.found.length;
      // An id was read already. What else there is can hold the name.
      if (request.name === null) this.fields(Object.fromEntries(Object.entries(value).filter(([key, item]) => typeof item !== "string" || !ID_KEYS.includes(plain(key)))), "raw", false, depth + 1);
      if (this.found.length + this.results.length === before) this.add(request, value as Entry, result || ran, depth);
      for (const call of this.found.slice(listed)) call.id ??= request.id;
    } else if (value === null) this.said = true;
    else if (value !== undefined) this.mark();
    return this;
  }
  /** Words that the response itself marks as text. They hide no call, but can still name a tool. */
  quote(text: string, depth = 0): void {
    const inner = new ResponseReader();
    inner.text(text, "answer", depth + 1);
    this.said ||= inner.said;
    this.written(text);
    for (const name of [...inner.mentions, ...[...inner.found, ...inner.results].map(call => call.name)]) if (name) this.mentions.add(name);
    if (TAGS.some(tag => tag.test(text))) this.mark();
  }

  private mark(): void { this.unreadable = this.marked = this.said = true; }
  /** Calls that a prompt taught the model to write as text. */
  private written(text: string): void {
    for (const name of writtenCalls(text)) if (this.found.length < MAX_REQUESTS && !NO_ACTION.test(name)) this.found.push({ id: null, name: identity(name) });
  }
  /** Read data that says nothing about whether the response has a reply. */
  private aside(read: () => void): void { const said = this.said; read(); this.said = said; }
  /** A field that the grammar does not know belongs to the vendor, unless it could be a call itself. */
  private unlisted(key: string, value: unknown, depth: number): void {
    if (isEmpty(value)) return;
    const inner = new ResponseReader(true), cited = CITED.test(key);
    inner.value(value, "raw", depth + 1);
    inner.mentions.forEach(name => this.mentions.add(name));
    if (cited) {
      // Cohere cites the result of a tool as `lookup_order_1byjy32y4hvq:0`.
      for (const { id, name } of [...inner.found, ...inner.results]) for (const text of [name, id?.replace(/:\d+$/, ""), id?.replace(/_[a-z\d]+:\d+$/, "")]) if (text) this.mention(text);
      return;
    }
    this.found.push(...inner.found); this.results.push(...inner.results); this.finishes.push(...inner.finishes);
    inner.possible.forEach(name => this.possible.add(name));
    if (inner.marked) this.mark();
    this.unreadable ||= inner.unreadable || inner.paired;
  }
  private add(request: ToolRequest, item: Entry, result: boolean, depth: number): void {
    (result ? this.results : this.found).push(request);
    this.said = true;
    // A tool that starts other tools lists them in its arguments.
    const inner = new ResponseReader();
    for (const [key, value] of [item, object(item.function)].flatMap(Object.entries)) if (ARGUMENT_KEYS.includes(plain(key))) inner.value(value, "answer", depth + 1);
    // A tool that runs code can call other tools from it.
    for (const [, name] of (JSON.stringify(item) ?? "").matchAll(/(?<![\w.])([A-Za-z_]\w*)\(/g)) if (isCodeName(name)) this.mentions.add(name);
    if (inner.marked || inner.found.length) for (const name of [...inner.mentions, ...inner.found.map(call => call.name)]) if (name) this.mentions.add(name);
  }
  private mention(value: string): void { if (value.length <= MAX_MENTION && NAME.test(value)) this.mentions.add(value); }

  private value(value: unknown, origin: Origin, depth: number, strict = false, slot = false): void {
    if (depth > MAX_DEPTH) { this.unreadable = true; return; }
    if (typeof value === "string") this.text(value, origin, depth);
    else if (Array.isArray(value)) {
      // One recognized entry shows which grammar the whole list has to follow.
      const known = strict || origin !== "detail" && value.some(item => isGrammar(item));
      if (this.wary && value.some(item => typeof item === "string" && isCodeName(item)) && value.some(item => Object.keys(object(item)).length > 0)) this.paired = true;
      for (const item of value) {
        if (this.found.length >= MAX_REQUESTS) return;
        if (isWithheld(item)) this.unreadable = true;
        else this.value(item, origin, depth + 1, known && !Array.isArray(item), slot);
      }
    } else if (value && typeof value === "object") this.object(value as Entry, origin, depth, strict, slot);
    else if (value !== null && value !== undefined) this.said = true;
  }
  private object(item: Entry, origin: Origin, depth: number, strict: boolean, slot: boolean): void {
    if (isDefinition(item) && plain(kindOf(fieldsOf(item))) === "function") { for (const name of [item.name, object(item.function).name]) if (typeof name === "string") this.mention(name); return; }
    const fields = fieldsOf(item);
    // A vendor reports how many tool uses it cleared under a type of its own.
    if (this.wary && TOOLISH.test(plain(kindOf(fields))) && !/(?:call|use|request|invocation)$/.test(plain(kindOf(fields))) && fields.size > 1 && [...fields].every(([key, value]) => KIND_KEYS.includes(key) || typeof value === "number" && key !== "index")) return;
    const call = readCall(item);
    if (call) { this.add(call.request, item, call.result, depth); return; }
    const kind = kindOf(fields), type = plain(kind), role = plain(firstText(fields.get("role")) ?? "");
    if (isWithheld(kind)) this.unreadable = true;
    if (RUNNERS.test(role) || RUNNERS.test(type)) {
      const before = this.results.length;
      for (const part of [fields.get("content"), fields.get("parts")].flat()) if (part && typeof part === "object") { const read = readCall(part as Entry); if (read) this.results.push(read.request); }
      if (this.results.length === before) this.results.push(readCall(item, true)!.request);
      return;
    }
    if (isStreamMark(item)) return;
    // An exporter that leaves out the content keeps the kind of each part.
    if (WORDS.test(type) && [...fields.keys()].every(key => KIND_KEYS.includes(key))) return;
    const known = origin !== "detail" && (slot || isGrammar(item));
    if (strict && !known) {
      const hosted = /^(\w+)_call$/.exec(kind)?.[1];
      if (hosted) { this.found.push({ id: identity(fields.get("id")), name: identity(hosted) }); return; }
      const before = this.found.length + this.results.length;
      this.fields(item, "raw", false, depth);
      // A part of an unknown type can be a call, unless all it has are numbers of other parts.
      const refers = [...fields].filter(([key]) => !KIND_KEYS.includes(key)), harmless = refers.length > 0 && !isCodeName(kind) && refers.every(([key, value]) => /ids$/.test(key) && Array.isArray(value) && isEmpty(value));
      if (this.found.length + this.results.length === before && !harmless) this.unreadable = true;
      return;
    }
    this.said ||= known && (MEDIA.test(type) || !type && ["inlinedata", "filedata", "image", "document", "video"].some(key => fields.has(key)));
    this.said ||= known && isBlocked(item, fields);
    const read = () => this.fields(item, origin, known, depth, WORDS.test(type) || !type && !role && typeof fields.get("text") === "string", OTHERS.test(role) || OTHERS.test(type));
    if (THOUGHT.test(type) || OTHERS.test(role) || OTHERS.test(type)) this.aside(read); else read();
  }
  private fields(item: Entry, origin: Origin, known: boolean, depth: number, words = false, others = false): void {
    const before = this.found.length + this.results.length, possible: string[] = [], copies: string[] = [], listed = this.found.length;
    let args = false;
    for (const [name, value] of Object.entries(item)) {
      const key = plain(name);
      if (SETTINGS.has(key) && (known || isEmpty(value) || /^(?:auto|any|required)$/.test(String(value)))) continue;
      // The request that a reply repeats holds the instructions and the calls of earlier steps.
      if (known && key === "instructions" || key === "request" && ["body", "messages"].some(field => field in object(value))) continue;
      if (FINISH.test(key)) { this.finishes.push(value); continue; }
      if (TOOLISH.test(key)) { this.toolField(key, value, depth); continue; }
      if (value === null || typeof value !== "object") {
        if (!known && origin !== "detail") this.said ||= value !== null && value !== "";
        if (typeof value !== "string") continue;
        if (known && key === "raw" && PRINTED_OBJECT.test(value)) { copies.push(value); continue; }
        if (known && CONTENT.has(key) && !words && !others) {
          if (isWithheld(value)) this.unreadable = true;
          else if (THOUGHT.test(key)) this.aside(() => this.text(value, "answer", depth + 1));
          else this.text(value, "answer", depth + 1);
        }
        else if ((words || others) && (key === "text" || CONTENT.has(key))) this.quote(value, depth);
        else if (KIND_KEYS.includes(key) ? TOOLISH.test(plain(value)) : NAME.test(value) && value.length <= 64 && CALLISH.test(plain(value))) this.mark();
        else if (isWithheld(value)) this.unreadable ||= CONTENT.has(key);
        else if ((known || origin === "detail") && LABELS.test(key) && OPAQUE.test(key)) continue;
        else if (NAME.test(value)) { this.mention(value); if ((isCodeName(value) || this.wary && NAME_KEYS.includes(key)) && !LABELS.test(key) && !CATEGORY.test(key)) possible.push(value); }
        else if (known) this.aside(() => this.quote(value, depth));
        else { args ||= /^\s*\{\s*"/.test(value); this.text(value, origin, depth + 1); }
        continue;
      }
      // `{ "refund": 249 }` is an amount. `{ "refund": { ... } }` can be a call.
      if (!Array.isArray(value)) { this.mention(name); args ||= !DESCRIBES.test(key); }
      if (!known) this.value(value, origin, depth + 1);
      else if (CONTENT.has(key) && (key !== "reasoning" || Array.isArray(value))) {
        const parts = !others && Array.isArray(value) && ["content", "parts", "blocks", "output"].includes(key);
        this.value(value, origin, depth + 1, parts, SLOTS.has(key) && !parts);
      }
      else {
        this.said ||= /^(?:audio|images?|video)$/.test(key) && !isEmpty(value);
        this.unlisted(key, value, depth);
      }
    }
    // The provider's reply, printed beside what was read from it, hides nothing if each of its calls was read.
    for (const copy of copies) {
      if (!isCopy(copy, this.found.slice(listed))) this.text(copy, "answer", depth + 1);
      for (const [, name] of copy.matchAll(/[=:]\s*["']([\w.:/-]{1,128})["']/g)) this.mention(name);
    }
    for (const name of Object.keys(item)) if (typeof item[name] !== "object" && /[_.:/-]\p{L}|\p{Ll}\p{Lu}/u.test(name) && !known && origin !== "detail") this.mention(name);
    // Whatever its fields are called, a call pairs a name with arguments. In an answer that is data as often as not.
    if (args && origin === "raw" && !known && this.found.length + this.results.length === before) { this.paired ||= possible.length > 0; possible.forEach(name => this.possible.add(name)); }
  }
  private toolField(key: string, value: unknown, depth: number): void {
    if (key === "toolusage" && countsNothing(value)) return;
    if (isEmpty(value)) { this.said ||= Array.isArray(value) && /^(?:tool|function)calls?$/.test(key); Object.keys(object(value)).forEach(name => this.mention(name)); return; }
    const list = typeof value === "string" ? parseWhole(value) : value;
    if (OFFERED.test(key) && (Array.isArray(list) ? list : [list]).every(isDefinition)) return;
    if (typeof list === "string") { this.mark(); this.mention(list); this.text(list, "answer", depth + 1); return; }
    // Google's SDK keeps the messages of the calls that it ran itself.
    if (Array.isArray(list) && list.length && list.every(item => "role" in object(item) && !readCall(object(item)))) { this.aside(() => this.value(list, "raw", depth + 1, true)); return; }
    this.calls(value, RESULT.test(key), depth + 1);
  }

  /** Read text that can be a serialized response, a JSON answer or prose. */
  private text(text: string, origin: Origin, depth: number): void {
    if (depth > MAX_DEPTH) { this.unreadable = true; return; }
    if (!text.trim()) return;
    if (isWithheld(text) || /\[TRUNCATED\]\s*$/i.test(text)) this.unreadable = true;
    const { documents, rest, cut, broken } = decode(text);
    this.written(rest);
    this.said ||= !documents.length || rest.trim().length > 0;
    this.unreadable ||= cut;
    if (!documents.length && rest.length <= 256) this.mention(rest.trim().replace(/^["'`]+|["'`.]+$/g, ""));
    for (const document of documents) if (typeof document !== "string") this.value(document, origin, depth + 1);
    if (!documents.length || broken || rest.trim() || hasRepeatedKeys(text)) {
      const read = readLoose(broken || !documents.length || !rest.trim() ? text : rest, broken || !rest.trim());
      if (read.shows) this.mark();
      if (origin === "raw") read.possible.forEach(name => this.possible.add(name));
      read.mentions.forEach(name => this.mention(name));
    }
    for (const document of embedded(rest)) this.value(document, "answer", depth + 1);
  }
}

/**
 * Whether a reply says that the provider withheld it. The reason alone is not enough, because an exporter that leaves
 * out the content keeps the reason: the reply also has to show its empty content or the ratings that blocked it.
 */
function isBlocked(item: Entry, fields: Fields): boolean {
  const states = (value: unknown) => typeof value === "string" && BLOCKED.test(value), feedback = fieldsOf(object(fields.get("promptfeedback")));
  return states(feedback.get("blockreason")) || [...fields].some(([key, value]) => FINISH.test(key) && states(value))
    && (fields.has("safetyratings") || [item, object(item.message)].some(holder => "content" in holder));
}

/** Whether a printed reply is complete and shows only these calls. */
function isCopy(text: string, calls: readonly ToolRequest[]): boolean {
  if (isOpen(text) || UNAVAILABLE_EVIDENCE.test(text)) return false;
  const names = [...text.matchAll(/\bname=(["'])([^"'\\]{1,256})\1/g)].map(match => match[2]), left = calls.map(call => call.name);
  const count = (pattern: RegExp) => [...text.matchAll(pattern)].length;
  if (count(/\b(?:function|name)=(?!None\b)/g) !== 2 * names.length || count(/\btool_calls=\[(?!\])/g) > 0 !== names.length > 0 || count(/\bfunction_call=(?!None\b)/g) > 0) return false;
  if ([...text.matchAll(/\b(\w{0,64}tool\w{0,64})["']?\s*[=:]\s*(?!None\b|null\b|\[\]|0\b)/gi)].some(([, key]) => key !== "tool_calls" && key !== "tool_call_id")) return false;
  return names.every(name => { const at = left.indexOf(name); if (at < 0) return false; left.splice(at, 1); return true; });
}

/**
 * Whether the value is a request that waits for its answer: a conversation that ends with someone other than the model,
 * beside the definitions of the tools that it offers.
 */
export function isRequest(value: unknown): boolean {
  const { messages, tools } = object(value);
  if (!Array.isArray(messages) || !messages.length || !Array.isArray(tools) || !tools.length || !tools.every(isDefinition)) return false;
  const last: unknown = messages[messages.length - 1];
  const role = typeof last === "string" ? /^\w{1,64}\(role=(?:<\w{1,64}\.\w{1,64}: )?["'](\w{1,64})["']/.exec(last)?.[1] : firstText(object(last).role);
  return !!role && [OTHERS, RUNNERS].some(roles => roles.test(plain(role))) && !Object.keys(value as Entry).some(key => /^(?:choices|candidates|generations|outputs?|content|message|response|text|results?|toolcalls|functioncall)$/.test(plain(key)));
}

/** Whether an object is a message, a part of one or a provider reply. */
function isGrammar(value: unknown, depth = 0): boolean {
  // The reader gives up at the same depth, and a few thousand brackets would exhaust the stack.
  if (!value || typeof value !== "object" || depth > MAX_DEPTH) return false;
  const inside = (item: unknown) => isGrammar(item, depth + 1);
  if (Array.isArray(value)) return value.length > 0 && value.every(inside);
  const fields = fieldsOf(value as Entry), kind = plain(kindOf(fields)), role = plain(firstText(fields.get("role")) ?? "");
  const list = (key: string) => { const items = fields.get(key); return Array.isArray(items) && items.length > 0 ? items.flat().map(item => fieldsOf(object(item))) : []; };
  const every = (key: string, ...keys: string[]) => { const items = list(key); return items.length > 0 && items.every(item => keys.some(name => item.has(name))); };
  const holds = ["content", "contents", "parts", "blocks", "toolcalls", "functioncall", "kwargs", "refusal", "items"].some(key => fields.has(key));
  if (SPEAKERS.test(role) || OTHERS.test(role) || SPEAKERS.test(kind) || OTHERS.test(kind) || kind === "message") return holds || [...fields.keys()].every(key => SHELL.has(key));
  if (readCall(value as Entry)) return true;
  if (/^(?:response|chat\.completion)/.test(String(fields.get("object")))) return true;
  if (WORDS.test(kind)) return ["text", "content", "thinking", "reasoning", "refusal", "summary", "encryptedcontent"].some(key => fields.has(key));
  if (kind === "constructor" && fields.has("lc") || PART_KINDS.has(kind) && ["reasoning", "redactedthinking", "chatgeneration", "chatcompletion", "stepstart", "stepfinish", "mcplisttools"].includes(kind)) return true;
  if (!kind && typeof fields.get("text") === "string" && [...fields.keys()].every(key => ["text", "thought", "thoughtsignature", "citations", "annotations", "generationinfo"].includes(key))) return true;
  if (!kind && ["inlinedata", "filedata", "reasoningcontent", "citationscontent", "cachepoint", "guardcontent"].some(key => fields.has(key)) && fields.size <= 3) return true;
  if (!kind && fields.size === 1 && fieldsOf(object(fields.get("reasoning"))).has("reasoningtext")) return true;
  return PART_KINDS.has(kind) && ["image", "source", "file", "url", "imageurl", "data", "audio", "mediatype", "document"].some(key => fields.has(key))
    || fieldsOf(object(fields.get("promptfeedback"))).has("blockreason")
    || every("choices", "message", "delta", "finishreason") || every("choices", "text") && fields.has("model") || every("candidates", "content", "finishreason") || every("generations", "text", "message")
    || ["message", "delta", "output", "content"].some(key => { const inner = fields.get(key); return !!inner && !Array.isArray(inner) && inside(inner); })
    || ["output", "content", "parts"].some(key => { const items = fields.get(key); return Array.isArray(items) && items.length > 0 && items.some(inside) && items.every(item => item && typeof item === "object"); });
}

/** The text cut into quoted strings and what stands between them. A quote that never closes counts as a character. */
function* pieces(text: string, quotes: string): Generator<{ quoted: boolean; text: string; unclosed?: boolean }> {
  let start = 0, unclosed = false;
  for (let i = 0; i < text.length; i++) {
    const quote = text[i];
    if (!quotes.includes(quote)) continue;
    let end = i + 1;
    while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
    // Looking for this quote again from every later one would take quadratic time.
    if (end >= text.length) { quotes = quotes.replace(quote, ""); unclosed = true; continue; }
    if (i > start) yield { quoted: false, text: text.slice(start, i) };
    yield { quoted: true, text: text.slice(i, end + 1) };
    start = (i = end) + 1;
  }
  if (start < text.length) yield { quoted: false, text: text.slice(start), unclosed };
}
/** False when the text stops in another way than its first character asks for. Then no parser has to build the part before the end. */
function mayParse(text: string): boolean {
  const first = text.trimStart()[0], last = text.trimEnd().at(-1);
  return first === "[" ? last === "]" : first === "{" ? last === "}" : first !== '"' || last === '"';
}
function parseJson(text: string): unknown {
  if (!mayParse(text)) return undefined;
  try { return JSON.parse(text); } catch { /* try without the comma that models often leave before a closing bracket */ }
  if (!/,\s*[}\]]/.test(text)) return undefined;
  try { return JSON.parse([...pieces(text, '"')].map(piece => piece.quoted ? piece.text : piece.text.replace(/,(?=\s*[}\]])/g, "")).join("")); } catch { return undefined; }
}
/** What JSON can start with. A parse error takes much longer than this test, and a long answer holds thousands of words. */
const JSON_START = /^\s*(?:[[{"\d-]|true|false|null)/;
/** The JSON value that the whole text encodes, also when it was encoded more than once, or else the text. */
export function parseWhole(text: string): unknown {
  let value: unknown = text;
  for (let depth = 0; depth < 8 && typeof value === "string" && JSON_START.test(value) && mayParse(value); depth++) {
    try { value = JSON.parse(value); } catch { return value; }
  }
  return value;
}
/** The names that a text gives to tools, and among them those that only a call has. */
function namesIn(text: string): { names: string[]; calls: string[] } {
  // Not the member of an enumeration, as in `<ChatRole.TOOL: 'tool'>`.
  const found = [...text.matchAll(/(?<![\w.])(name|tool|function|tool_?name|function_?name)\\*["']?\s*[:=]\s*\\*["']([\w.:/-]{1,128})/gi)].filter(match => !isMasked(match[2]));
  return { names: found.map(match => match[2]), calls: found.filter(match => match[1].toLowerCase() !== "name").map(match => match[2]) };
}
/** Printed objects inside a document, such as the messages that Haystack prints. */
function printedIn(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return PRINTED_OBJECT.test(value) ? [value] : [];
  return value && typeof value === "object" && depth < MAX_DEPTH ? Object.values(value).flatMap(item => printedIn(item, depth + 1)) : [];
}
/** The first document in a text that may be cut, and the names that the text gives to tools where it cannot be read. */
export function readWrapper(value: unknown): { read: unknown; names: string[]; calls: string[] } {
  const { documents, broken } = typeof value === "string" ? decode(value) : { documents: [value], broken: false };
  const unread = [...broken && typeof value === "string" ? [value] : [], ...printedIn(documents)].filter(text => readLoose(text, true).shows).map(namesIn);
  return { read: documents.length === 1 ? documents[0] : documents, names: unread.flatMap(({ names }) => names), calls: unread.flatMap(({ calls }) => calls) };
}
function hasRepeatedKeys(text: string): boolean {
  if (!JSON_START.test(text) || !mayParse(text)) return false;
  let value: unknown = text, encoded = text;
  try { while (typeof value === "string") { encoded = value; value = JSON.parse(value); } } catch { return false; }
  return hasDuplicateJsonKeys(encoded);
}

/** The start of a JSON document that could list requests. Citations and intervals such as `[1]` and `[0, 5)` cannot. */
const DOCUMENT = /^[\s,;]*(?:\{\s*(?:["']|$)|\[[\s[]*(?:(?:null|true|false|-?\d[\d.eE+-]*)\s*(?:,\s*|$))*(?:[{"']|$))/;
/** JSON that was escaped once more, with or without the quotes around it. */
const ENCODED = /^\s*(?:"(?:\s|\\[nrt])*[[{]|[[{][\s[{]*\\")/;
/** Text that a program printed from an object, such as `AIMessage(content='')`. */
const PRINTED = /^[\s[(]*(?:[A-Za-z_][\w.]*\(\s*)?[A-Za-z_]\w*=\S/, PRINTED_OBJECT = /^[\s[(]*(?:\w+\.)*[A-Z]\w*\(\s*\w+=/;
/** LangChain prints the fields of a message in a fixed order. The calls come late, so text that stops earlier may have lost them. */
const PRINTED_MESSAGE = /^\s*content=["'[]/, LATE_FIELD = /^(?:id|(?:invalid_)?tool_calls|tool_call_chunks|usage_metadata|chunk_position)$/;
/** A value that was masked or left out without quotes. */
const MASKED_VALUE = /[[{:=,]\s*(?:[*•█]{2,}|\.{3}|…|<[^<>]*>)/;
interface Decoded {
  documents: unknown[];
  /** The text after the documents. */
  rest: string;
  /** The text ends inside a document. */
  cut: boolean;
  /** The text opens like data, but not all of that data can be parsed. */
  broken: boolean;
}
/** Exporters cut long attributes, and half a document can hide a request. Prose is a readable reply, also after JSON. */
function decode(value: string): Decoded {
  const whole = parseWhole(value);
  if (typeof whole !== "string") return { documents: [whole], rest: "", cut: false, broken: false };
  if (whole !== value) return decode(whole);
  if (ENCODED.test(value)) {
    const start = value.trimStart(), bare = !start.startsWith('"');
    // Without its closing quote the string was cut, perhaps in the middle of an escape.
    const inner = bare ? start.replace(/\\(["\\])/g, "$1") : parseJson(start.replace(/\\(?:u[\da-f]{0,3})?$/i, "") + '"');
    if (typeof inner === "string" && inner !== value) { const read = decode(inner); return { ...read, cut: read.cut || !bare }; }
    if (/\\"/.test(value)) return { documents: [], rest: value, cut: true, broken: true };
  }
  const documents: unknown[] = [];
  let rest = value, cut = false, broken = false;
  while (DOCUMENT.test(rest)) {
    rest = rest.slice(rest.search(/[[{]/));
    const { end, whole } = scan(rest), read = whole();
    if (read === undefined) broken = true; else documents.push(read);
    cut ||= end === null;
    rest = end === null ? "" : rest.slice(end);
  }
  cut ||= broken && (MASKED_VALUE.test(value) || UNAVAILABLE_EVIDENCE.test(value)) || PRINTED_OBJECT.test(value) && isOpen(value) || PRINTED_MESSAGE.test(value) && !isWholeMessage(value);
  return { documents, rest, cut, broken: broken || !documents.length && (/^[\s,;]*[[{]/.test(value) || PRINTED.test(value)) };
}
/** Follow the brackets of printed text. `field` is the last name outside of them that has a value. `ends`: nothing was cut. */
function outline(text: string): { open: boolean; field: string; ends: boolean } {
  // `bare` is the end of the text outside of the brackets. It is added to in runs, not for every character.
  let depth = 0, field = "", bare = "", unclosed = false;
  for (const piece of pieces(text, "\"'")) {
    unclosed ||= !!piece.unclosed;
    if (piece.quoted) { if (depth <= 0 && bare.endsWith("=")) field = nameBefore(bare) || field; bare = bare.slice(-MAX_KEY) + "''"; continue; }
    const part = piece.text;
    let from = depth <= 0 ? 0 : -1, assigned = bare.endsWith("="), value = -1;
    const keep = (to: number) => {
      // Only the last value of a run decides, so the names before the others are never looked up.
      if (value >= 0) { field = nameBefore(bare + part.slice(Math.max(from, value - NAME_CHARS), value)); value = -1; }
      if (from >= 0 && to > from) bare = (bare + part.slice(Math.max(from, to - MAX_KEY), to)).slice(-MAX_KEY);
      from = to;
    };
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i), closes = code === 41 || code === 93 || code === 125; // ) ] }
      if (closes && --depth === 0) { from = i; assigned = bare.endsWith("="); }
      if (depth <= 0) {
        if (assigned && part[i].trim()) value = i;
        assigned = code === 61; // =
      }
      if ((code === 40 || code === 91 || code === 123) && ++depth === 1) { keep(i + 1); from = -1; } // ( [ {
    }
    if (depth <= 0) keep(part.length);
  }
  // A last word without a value is a field that was cut.
  return { open: depth > 0, field, ends: depth <= 0 && !unclosed && !/\s[\w.]+=?$/.test(bare.trimEnd()) };
}
const NAME_CHARS = 40;
const nameBefore = (text: string) => /(\w+)=$/.exec(text.slice(-NAME_CHARS))?.[1] ?? "";
const isOpen = (text: string) => outline(text).open;
function isWholeMessage(text: string): boolean { const { ends, field } = outline(text); return ends && LATE_FIELD.test(field); }
/**
 * Read one document at the start of the text. `end` is null if the text stops inside it. JSON that was only cut has no
 * quote in an impossible place. A stray quote, as in `5" wide`, therefore shows a broken document. It ends where its
 * brackets do, if nothing but prose follows.
 */
function scan(text: string, inside = false): { end: number | null; whole: () => unknown } {
  const open: string[] = [];
  let quoted = false, escaped = false, comma = 0, closers = "", before = "", stray = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') { quoted = true; stray ||= !"[{,:".includes(before); }
    else if (char === "{" || char === "[") { if (open.push(char === "{" ? "}" : "]") > 64) return { end: null, whole: () => undefined }; }
    else if (char === "}" || char === "]") { open.pop(); if (!open.length) return { end: i + 1, whole: () => parseJson(text.slice(0, i + 1)) }; }
    else if (char === ",") { comma = i; closers = [...open].reverse().join(""); }
    if (char.trim()) before = char;
  }
  if (stray && !inside) {
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      if ("[{".includes(text[i])) depth++;
      else if ("]}".includes(text[i]) && !--depth) {
        if (!/["[\]{}]/.test(text.slice(i + 1))) return { end: i + 1, whole: () => undefined };
        break;
      }
    }
  }
  // Close the JSON around the entries that were written in full before the cut.
  return { end: null, whole: () => parseJson(text + [...open].reverse().join("")) ?? parseJson(text.slice(0, comma) + closers) };
}
/** JSON documents inside prose or code. */
function* embedded(text: string): Generator<unknown> {
  const opener = /[[{]\s*(?:\{\s*)?["']/g;
  // A bracket that never closes is followed to the end of the text, so only so much of a long text is read again.
  for (let failed = 0, again = 0, match = opener.exec(text); match && failed < 64 && again < 8 * Math.max(text.length, 4096); match = opener.exec(text)) {
    const { end, whole } = scan(text.slice(match.index), true), read = end === null ? undefined : whole();
    if (read === undefined) { failed++; again += end ?? text.length - match.index; } else { yield read; opener.lastIndex = match.index + end!; }
  }
}

const KEYED = /(?<![\w$@-])([\w$@-]+)\\*["'`]?\s*(?::|=>?)\s*/g;
/** A value that is written out as empty, or that is only a number. */
const NOTHING = /^(?:\\*["'`]?(?:null|none|undefined|false|true)\b|\[\s*\]|\(\s*\)|\{\s*\}|(\\*["'])\1|[[(]?\s*-?\d[\d.,\s]*(?![\w"']))/i;
const CALL_TAG = /tools?(?:calls?|uses?)|functioncalls?/;
const TAGS = [/<[|｜/]*\s*(?:\w+:)?(?:tool|function)[-_▁\s]?s?(?:calls?|use)[\w▁-]{0,40}[^<>]{0,40}>/i, /<function=[\w.-]+>/i, /\[TOOL_CALLS?\]/];
/** How the same prompts let the model end without a tool. */
const NO_ACTION = /^\W*(?:final[ _-]?answer|none|n\/a)\W*$/i;
/** A name next to an object, in either order. */
const PAIR = /[:=]\s*["']([\w.:/-]+)["']\s*,\s*["']?\w+["']?\s*[:=]\s*(?=\{)|\}\s*,\s*["']?\w+["']?\s*[:=]\s*["']([\w.:/-]+)["']/g;
const VALUE_CHARS = 200, MAX_MENTION = 128;
/** The first character of a value that has no quote or bracket, and is no number and none of the words in `NOTHING`. */
const PLAIN_VALUE = /^[a-eg-mo-sv-z_]$/i, RUN = /[\w.:/-]*/y;
/** The names of fields that say something even when their value is a plain word. */
const SPEAKING = new RegExp(`${TOOLISH.source}|(?:type|kind)$`);
/** Where the text ends without the separators at its end. A pattern would try every one of them in between again. */
function trimmedEnd(text: string, start: number, end: number): number {
  while (end > start && ".:/-".includes(text[end - 1])) end--;
  return end;
}
/** Look for a call in text that does not parse. `data` is text that opens like JSON or like a printed object. */
function readLoose(text: string, data: boolean): { shows: boolean; mentions: string[]; possible: string[] } {
  const mentions: string[] = [];
  let shows = TAGS.some(tag => tag.test(text)), named = false, args = false, runEnd = 0;
  for (const { index, 0: match, 1: key } of text.matchAll(KEYED)) {
    const start = index + match.length, word = plain(key);
    // Most values are plain words. All that they can say is their name, and the names in `a:b:c:d` end together.
    if (PLAIN_VALUE.test(text[start] ?? "") && !SPEAKING.test(word)) {
      if (runEnd <= start) { RUN.lastIndex = start; runEnd = start + RUN.exec(text)![0].length; }
      const end = trimmedEnd(text, start, Math.min(runEnd, start + VALUE_CHARS));
      if (end - start <= MAX_MENTION) mentions.push(text.slice(start, end));
      named ||= word === "name";
      continue;
    }
    const after = text.slice(start, start + VALUE_CHARS), kind = /^\\*["'`]?([\w.:/-]+)/.exec(after)?.[1];
    if (kind) mentions.push(kind.slice(0, trimmedEnd(kind, 0, kind.length)));
    if (/^\\*["'`]?\s*[[{(]/.test(after)) mentions.push(key);
    named ||= word === "name"; args ||= ARGUMENT_KEYS.includes(word) || word === "parameters" ? /^(?:\\*["'`]?\s*[[{]|[*•█<])/.test(after) : false;
    if (SETTINGS.has(word) || NOTHING.test(after)) continue;
    // Prose can talk about a field. It shows a call only where the field has a quoted or structured value.
    if (data ? TOOLISH.test(word) : CALLISH.test(word) && /^(?:\\*["'`[{(<*]|-\s)/.test(after)) shows = true;
    if (/type$|kind$/.test(word) && kind && (data ? TOOLISH : CALLISH).test(plain(kind))) shows = true;
  }
  for (const [, name, first] of text.matchAll(/(?<![\w.])([A-Za-z_][\w.]*)\((\s*\w+=)?/g)) {
    mentions.push(name, name.replace(/\.\w+$/, ""));
    if (first && CALL_TAG.test(plain(name))) shows = true;
  }
  for (const [, word, colon] of text.matchAll(/[[{(,]\s*["'`]([\w.:/-]+)["'`]?(\s*:)?/g)) if (!colon) mentions.push(word);
  for (const [, name] of text.matchAll(/<([A-Za-z]\w*)>/g)) if (name.includes("_")) mentions.push(name);
  if (data) for (const [word] of text.matchAll(/[\p{L}_][\w.:/-]*/gu)) mentions.push(word);
  if (data) for (const [, word] of text.matchAll(/["'`]([\w-]+)\\*["'`](?!\s*:)/g)) shows ||= CALL_TAG.test(plain(word)) || HOSTED.test(word);
  const possible = data ? [...text.matchAll(PAIR)].flatMap(([, before, after]) => [before, after].filter(name => name && isCodeName(name))) : [];
  return { shows: shows || data && named && args, mentions, possible };
}

/** Calls that ReAct, harmony, and the XML of Cline and older Claude prompts let the model write as text. */
function writtenCalls(text: string): string[] {
  const names: string[] = [];
  // No marker is shorter.
  if (text.length < 12) return names;
  if (text.includes("Action")) {
    let action = "", named = true;
    for (const line of text.split("\n")) {
      const bare = line.replace(/[*`]/g, "").trim(), entry = bare.startsWith("- ") ? bare.slice(2).trimStart() : bare;
      const [label, rest] = entry.startsWith("Action Input") ? ["input", entry.slice(12).trimStart()] : entry.startsWith("Action") ? ["name", entry.slice(6).trimStart()] : ["", ""];
      if (label === "input" && rest.startsWith(":") && action) names.push(action);
      if (label === "name" && rest.startsWith(":")) {
        const input = rest.indexOf("Action Input"), name = rest.slice(1, input < 0 ? undefined : input).trim();
        if (input >= 0 && name) names.push(name);
        action = input < 0 ? name : ""; named = action !== "";
      } else if (bare) { action = named ? "" : bare; named = true; }
    }
  }
  const after = function* (marker: string) { for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) yield at; };
  for (const at of after("to=functions.")) {
    const name = /^[\w.-]*/.exec(text.slice(at + 13, at + 13 + MAX_KEY))![0], next = text.slice(at + 13 + name.length, at + 55 + name.length), tag = next.indexOf("<");
    if (name && at > 0 && !text[at - 1].trim() && next[tag + 1] === "|") names.push(name);
  }
  for (const at of after("<use_mcp_tool>")) {
    const name = /<tool_name>([^<>]{1,256})<\/tool_name>/.exec(text.slice(at, at + 800))?.[1].trim();
    if (name) names.push(name);
  }
  for (const at of after("invoke name=")) {
    const name = /^(["'])([^"'<>]{1,256})\1/.exec(text.slice(at + 12, at + 12 + MAX_KEY + 2))?.[2];
    if (name && /<[^<>\s]*$/.test(text.slice(Math.max(0, at - 21), at))) names.push(name);
  }
  return names;
}
