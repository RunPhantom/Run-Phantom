import { couldMean } from "./tool-matching";
import { firstText } from "./tool-response";
import { afterOthers, isCutStructure, isEmptyReply, isOtherSpeaker } from "./empty-reply";
import { modelCallsOf, type ToolEvidenceSpan } from "./requested-tools";
import { finishReasons, expandIndexed } from "./run-review/conversation";
import { HIDDEN, isReplyText, isResponseKey } from "./tool-requests";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type Snapshot } from "./protocol";
import { bytes } from "./snapshot-text";
import { isToolName } from "./validation-primitives";

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return text; } };
const MAX_DEPTH = 16, TEXT_KEY = /^(?:text|content|refusal|output_text|combined_chunk_content)$/, ASIDE = /tool|function|\barg|input|prompt|request|usage|metadata|finish|reason/i;
/** Providers name what their own tools and servers did in many ways: `mcp_tool_result`, `web_search_call`, `shell_call_output`. */
const NO_WORDS = /tool|function|mcp|think|reasoning|thought|_call(?:_|$)|(?<!^model)_(?:result|output|response)$/i;
const isWordless = (item: Fields): boolean => ["type", "kind", "part_kind"].some(key => typeof item[key] === "string" && NO_WORDS.test(item[key]));
/** The text without white space, because two attributes can join or trim the parts of one message in another way. */
const squash = (text: string): string => text.replace(/\s+/g, "");
const isTextBlock = (item: Fields): boolean => /^(?:text|output_text|input_text|refusal)$/.test(String(item.type)) && ["text", "content", "refusal"].some(key => typeof item[key] === "string");
const LIBRARY_BLOCK = /tool[-_](?:use|call|result|response)|^function_(?:call|response)|^(?:redacted_)?thinking$|^reasoning(?:_content)?$|^mcp_|_call_output$|^executable_code$|^code_execution_result$/;
/** Bedrock and Gemini name the kind of a part by its only field. */
const PART_FIELDS = ["reasoningContent", "toolUse", "toolResult", "functionCall", "function_call", "functionResponse", "function_response", "executableCode", "codeExecutionResult"];
const isLibraryBlock = (item: Fields): boolean => typeof item.type === "string" ? LIBRARY_BLOCK.test(item.type) || /_call$/.test(item.type) && typeof item.id === "string"
  : PART_FIELDS.some(key => isFields(item[key])) || typeof item.text === "string" && Object.keys(item).every(key => ["text", "thought", "thoughtSignature", "thought_signature"].includes(key));
/** Whether JSON inside a text is the form in which a library writes a message. Any other JSON is what the model wrote. */
const isMessage = (value: unknown): boolean => isFields(value) && (typeof value.role === "string" && ["content", "parts", "tool_calls"].some(key => Object.hasOwn(value, key)) || isTextBlock(value) || isFields(value.functionCall) || isFields(value.function_call));
const isStructure = (value: unknown): boolean => Array.isArray(value) ? value.some(item => isMessage(item) || isFields(item) && isLibraryBlock(item)) && value.every(item => typeof item === "string" || isMessage(item) || isFields(item) && (typeof item.type === "string" || isLibraryBlock(item))) : isMessage(value);

/** Traceloop writes what the model thought as a message with a role of its own. */
const isThought = (item: Fields): boolean => item.thought === true || typeof item.role === "string" && /^(?:thinking|reasoning)$/i.test(item.role);
/** Stands for words that may be nested deeper than anybody follows. */
const TOO_DEEP = "\0too deep";
/** Collects what the model said in a response. What it only thought, what a tool received or returned and what others said is left out. */
function collect(value: unknown, inText: boolean, found: Set<string>, depth = 0): void {
  if (value === null) return;
  if (depth > MAX_DEPTH) { if (typeof value === "object" || inText && String(value).trim()) found.add(TOO_DEEP); return; }
  if (typeof value === "string") {
    if (isEmptyReply(value) || value === HIDDEN || /^"?<not serializable>"?$/.test(value.trim())) return;
    const read = /^\s*[[{"]/.test(value) ? parsed(value) : value;
    if (typeof read === "string" || !read || inText && !isStructure(read)) { if (inText || typeof read === "string") found.add(typeof read === "string" && !inText ? read : value); return; }
    // LangChain puts plain texts between the blocks.
    collect(read, inText && Array.isArray(read), found, depth + 1);
  } else if (Array.isArray(value)) for (const item of afterOthers(value)) { if (typeof item === "object" || inText) collect(item, inText, found, depth + 1); }
  else if (isFields(value) && !isThought(value) && !isWordless(value) && !isOtherSpeaker(value)) {
    for (const [key, inner] of Object.entries(value)) if (TEXT_KEY.test(key)) collect(inner, true, found, depth + 1); else if (typeof inner === "object" && (key === "kwargs" || !ASIDE.test(key))) collect(inner, false, found, depth + 1);
  }
}
const INDEXED = /^(?:llm\.output_messages|gen_ai\.completion)\.\d+\./, OTHERS_EVENT = /^gen_ai\.(?:user|system|assistant|tool)\.message$/;
/**
 * The longest forms of what one model call wrote. Several attributes can hold the same text. `lost`: the call wrote or can have
 * written words that are not here, because the exporter hid or dropped them, or stated only that the call ended with a request.
 */
function wordsOf({ attributes, events, output, failed }: ToolEvidenceSpan, asks: boolean, named: boolean): { words: string[]; parts: string[]; lost: boolean } {
  const found = new Set<string>(), sources = [Object.entries(attributes ?? {}), ...(events?.events ?? []).flatMap(event => OTHERS_EVENT.test(event.name) ? [] : [Object.entries(event.attributes)])];
  let stated = false;
  for (const [key, value] of sources.flat()) if (isResponseKey(key) && !INDEXED.test(key)) { stated = true; collect(value, isReplyText(key), found); }
  const indexed = expandIndexed(attributes ?? {});
  for (const list of [indexed.get("llm.output_messages"), indexed.get("gen_ai.completion")]) if (list?.length) { stated = true; collect(list, false, found); }
  if (!stated && output) collect(output, !asks, found);
  const deep = found.delete(TOO_DEEP), words = longest(found), hidden = Object.entries(attributes ?? {}).some(([key, value]) => value === HIDDEN && isResponseKey(key)) || output === HIDDEN;
  // A call that failed before anything arrived wrote nothing.
  return { words, parts: [...found], lost: deep || !words.length && (hidden || !!events?.lostAttributes || !stated && !named && !failed) };
}
/** How Google ADK writes a response that it could not record, or a piece of one that was still arriving. */
const UNFINISHED = /^"?<not serializable>"?$|"partial"\s*:\s*true/;
/** Whether a response cannot be read. An item of a type that nobody knows can hide a request for a tool, but it hides no words. */
function isGarbled({ attributes, events }: ToolEvidenceSpan): boolean {
  if (!attributes || !events || events.lostAttributes || events.lostEvents) return true;
  return [...Object.entries(attributes), ...events.events.flatMap(event => OTHERS_EVENT.test(event.name) ? [] : Object.entries(event.attributes))].some(([key, value]) => typeof value === "string" && isResponseKey(key)
    && (UNFINISHED.test(value) && /llm_response$/.test(key) || UNAVAILABLE_EVIDENCE.test(value) || isCutStructure(value, key) || /^\s*[[{]/.test(value) && !isReplyText(key) && typeof parsed(value) === "string"));
}
/** Whether the request stands in fields of its own, and not in the text. */
const REQUEST_KEY = /tool_?calls?|function_?call|gen_ai\.tool\.name/i, REQUEST_BODY = /"(?:tool_calls|toolCalls)"\s*:\s*\[\s*\{|"(?:functionCall|function_call|toolUse)"\s*:\s*\{|"type"\s*:\s*"(?:tool[-_](?:use|call)|function_call|mcp_tool_use|server_tool_use)"/;
const asksInFields = ({ attributes, events }: ToolEvidenceSpan): boolean => [...Object.entries(attributes ?? {}), ...(events?.events ?? []).flatMap(event => Object.entries(event.attributes))].some(([key, value]) => REQUEST_KEY.test(key) && !/reason/i.test(key) && !["", "null", "[]", "{}"].includes(String(value).trim()) || typeof value === "string" && isResponseKey(key) && REQUEST_BODY.test(value));
/** With several answers to one question, the user got one of them, and the others stand beside it. */
function hasChoices(attributes: Fields | null): boolean {
  if (["gen_ai.request.choice.count", "gen_ai.request.n"].some(key => Number(attributes?.[key]) > 1)) return true;
  if (Object.keys(attributes ?? {}).filter(key => /^gen_ai\.completion\.\d+\.finish_reason$/.test(key)).length > 1) return true;
  const read = (key: string): unknown => { const value = attributes?.[key]; return typeof value === "string" ? parsed(value) : value; }, body = read("output.value"), said = read("gen_ai.output.messages");
  const several = (list: unknown) => Array.isArray(list) && list.length > 1;
  return isFields(body) && (several(body.choices) || several(body.candidates) || Array.isArray(body.generations) && body.generations.some(several))
    || Array.isArray(said) && said.filter(item => isFields(item) && typeof item.finish_reason === "string" && item.finish_reason !== "").length > 1;
}
const longest = (texts: Iterable<string>): string[] => { const all = [...new Set([...texts].filter(text => text.trim()))]; return all.filter(text => !all.some(other => other !== text && other.includes(text.trim()))); };

export interface WordSpan {
  id: string; started: number | null; ended: number | null;
  /** The nearest agent around it, or itself when it is one. */
  agent: string | null;
  /** What the agent told this model call that it had said before, or null when the input was not recorded. */
  told: () => string[] | null;
  /** An exporter dropped events that held a part of the text. */
  cut: () => boolean;
}
const asksFor = ({ span, asked }: { span: ToolEvidenceSpan; asked: readonly unknown[] }): boolean => asked.length > 0 || /^(?:tool|function)/i.test(finishReasons(span.attributes ?? {}).at(-1) ?? "");
interface Reply { value: string | null; spanId: string | null; agents: readonly string[]; /** What the state of a graph says the agent wrote. */ said?: readonly string[] }
type EarlierText = NonNullable<Snapshot["earlierText"]>;
type Item = EarlierText["items"][number];

/** A model that was taught to ask for tools in its text writes the request there, and no user reads that. */
const WRITTEN_REQUEST = /(?:^|\n)\s*Action\s*:|<(?:tool_call|function_call|invoke|use_mcp_tool)\b/;
/** The messages of a turn as the agent itself lists them. Only a message before a later request or result is no reply. */
const LISTS = ["gen_ai.output.messages", "pydantic_ai.all_messages", "all_messages"];
function listed(attributes: Fields | null): Array<{ text: string; early: boolean }> {
  return LISTS.flatMap(key => {
    const value = attributes?.[key], list = typeof value === "string" ? parsed(value) : value;
    if (!Array.isArray(list)) return [];
    const messages = list.filter(isFields), speaks = (message: Fields, role: RegExp) => typeof message.role === "string" && role.test(message.role);
    // Some libraries send the result of a tool as a message of the user.
    const isResult = (message: Fields) => { const inside = message.parts ?? message.content; return Array.isArray(inside) && inside.length > 0 && inside.every(part => isFields(part) && isWordless(part)); };
    const turn = messages.slice(messages.map(message => speaks(message, /^(?:user|human)$/i) && !isResult(message)).lastIndexOf(true) + 1);
    // One message can hold the words of several model calls, with the results between them.
    const parts = turn.flatMap(message => speaks(message, /^(?:system|developer)$/i) ? [] : [message.parts ?? message.content ?? []].flat().map(part => ({ part: part as unknown, tool: speaks(message, /^(?:tool|function)$/i) || isFields(part) && /tool|function|mcp|_call/i.test(String(part.type)) || isFields(part) && (!!part.functionCall || !!part.function_call) }))
      .concat([message.tool_calls].flat().filter(isFields).map(part => ({ part, tool: true }))));
    const last = parts.map(({ tool }) => tool).lastIndexOf(true);
    return parts.flatMap(({ part, tool }, index) => { if (tool) return []; const found = new Set<string>(); collect([part], true, found); found.delete(TOO_DEEP); return [...found].map(text => ({ text, early: index < last })); });
  });
}

/**
 * What the agent wrote to its user before its reply. A model call that asks for a tool belongs to the conversation, so its
 * words were for the user. Any other call than the one that replied can have made a title or a draft. Its words count only
 * when a later call was told that the agent had said them, or the state of a graph holds them as its message, and even then they can be a draft, as they can when another
 * agent wrote them. Such a text is `unsure`.
 */
export function earlierText(requests: readonly ToolEvidenceSpan[], spans: ReadonlyMap<string, WordSpan>, reply: Reply, tools: ReadonlyArray<{ name: string; startedAt: number | null }>, clean: (text: string) => string | null, noModel: boolean): EarlierText {
  const calls = modelCallsOf(requests).flatMap(call => { const at = spans.get(call.span.id); return at ? [{ ...call, at }] : []; });
  const items: Item[] = [], whole = squash(reply.value ?? ""), said = new Set(reply.said?.map(squash)), texts = new Map<string, number>(), certain = new Set<string>(), open = new Set<string>();
  // Without any model call, nothing shows what the agent wrote around its tools.
  let complete = !(noModel && tools.length > 0), room = L.MAX_EARLIER_TEXT_BYTES;
  const add = (text: string, item: Omit<Item, "text">) => {
    const own = squash(text);
    if (own === whole || certain.has(own) || item.unsure && open.has(own)) return;
    const safe = clean(text), kept: Item | null = safe === null ? null : { ...item, text: safe };
    room -= kept ? bytes(JSON.stringify(kept)) + 1 : 0;
    if (!kept || room < 0) { complete = false; return; }
    (item.unsure ? open : certain).add(own); texts.set(kept.text, [...kept.text].length); items.push(kept);
  };
  const lastAgent = calls.reduce<WordSpan | undefined>((last, { at }) => !last || (at.ended ?? Infinity) >= (last.ended ?? Infinity) ? at : last, undefined)?.agent;
  const own = new Set([...reply.agents, lastAgent].filter(agent => agent !== undefined));
  // When the newest call began that was told of a text, and the newest one whose input nobody recorded.
  const toldAt = new Map<string, number>();
  let blindAt = -Infinity;
  const ran = new Set(tools.map(tool => tool.name));
  for (const { at } of calls) { const began = at.started ?? 0, told = at.told(); if (told === null) blindAt = Math.max(blindAt, began); else for (const text of told) toldAt.set(squash(text), Math.max(toldAt.get(squash(text)) ?? -Infinity, began)); }
  // A long run can hold thousands of side calls. Past this number a text counts as told, which leaves the check open.
  let comparisons = 100_000;
  const toldAfter = (text: string, ended: number): boolean => {
    const own = squash(text), exact = toldAt.get(own);
    if (!own) return false;
    if (exact !== undefined && exact >= ended) return true;
    for (const [message, began] of toldAt) if (began >= ended && message.length > own.length && (--comparisons < 0 || message.includes(own))) return true;
    return false;
  };
  const newest = Math.max(-Infinity, ...calls.map(({ at }) => at.started ?? Infinity)), newestTool = tools.reduce((last, { startedAt }) => Math.max(last, startedAt ?? Infinity), -Infinity);
  for (const { span, at, asked, silent, unreadable } of [...calls].sort((a, b) => (a.at.started ?? 0) - (b.at.started ?? 0))) {
    const asks = asksFor({ span, asked }), ended = at.ended ?? -Infinity, follows = newest >= ended && newest > (at.started ?? 0) || newestTool >= ended;
    const { words, parts, lost } = wordsOf(span, asks, asked.some(call => call.name !== null));
    const garbled = unreadable && isGarbled(span), cut = silent || lost || garbled || at.cut() || Object.entries(span.attributes ?? {}).some(([key, value]) => isResponseKey(key) && isCutStructure(value, key));
    // The words of the last call are the reply, whatever it recorded.
    if (cut && (asks || follows && (silent || lost || garbled))) complete = false;
    const other = !own.has(at.agent), name = firstText(...asked.map(call => call.name)), place = { spanId: span.id, at: at.started ?? 0, ...(name && isToolName(name) && clean(name) === name ? { before: name } : {}) };
    const isTold = (text: string) => toldAfter(text, ended), told = isTold(words.join("")), blind = blindAt >= ended && blindAt > (at.started ?? 0);
    if (asks) {
      // A side call can return a title through a tool that never runs. Nothing after it knows its words.
      const aside = follows && asked.length > 0 && asked.every(({ name }) => name !== null && !ran.has(name) && ![...ran].some(other => couldMean(name, other))) && !told && !blind;
      for (const text of words) add(text, { ...place, ...(other || aside && !isTold(text) || WRITTEN_REQUEST.test(text) && !asksInFields(span) ? { unsure: true as const } : {}) });
    } else if (parts.some(part => squash(part) === whole)) {
      // The agent returned one of several texts of this response as its reply.
      for (const part of parts) if (!squash(part).includes(whole)) add(part, { ...place, ...(hasChoices(span.attributes) ? { unsure: true as const } : {}) });
    } else if (follows && span.id !== reply.spanId) {
      for (const text of words) if (told || blind || isTold(text) || said.has(squash(text))) add(text, { ...place, unsure: true });
    }
  }
  // A node can write a message without a model. It stands in the conversation like any other.
  if (reply.spanId) for (const text of reply.said ?? []) add(text, { spanId: reply.spanId, at: 0, unsure: true });
  for (const id of reply.agents) {
    const span = requests.find(request => request.id === id), at = spans.get(id);
    for (const { text, early } of span && at ? listed(span.attributes) : []) add(text, { spanId: id, at: at!.started ?? 0, ...(early ? {} : { unsure: true as const }) });
  }
  if (complete && isAtLimit(requests, texts)) complete = false;
  return { complete, items: items.sort((a, b) => a.at - b.at) };
}

/** A text this short can have the length of another one by chance, and nobody sets such a limit. */
const MIN_LIMIT = 100;
/** One limit cuts every attribute to the same length. A text shows no sign of it, but a message of that length stops inside its JSON. */
function isAtLimit(requests: readonly ToolEvidenceSpan[], texts: ReadonlyMap<string, number>): boolean {
  const lengths = new Set([...texts.values()].filter(length => length >= MIN_LIMIT));
  if (!lengths.size) return false;
  const least = Math.min(...lengths), most = Math.max(...lengths) * 2;
  return requests.some(({ attributes }) => Object.entries(attributes ?? {}).some(([key, value]) => typeof value === "string" && value.length >= least && value.length <= most && !texts.has(value) && lengths.has([...value].length) && isCutStructure(value, key)));
}
