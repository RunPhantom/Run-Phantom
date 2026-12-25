import { firstText } from "./tool-response";
import { afterOthers, isCutStructure, isEmptyReply, isOtherSpeaker, isWordless } from "./empty-reply";
import { modelCallsOf, type ToolEvidenceSpan } from "./requested-tools";
import { finishReasons, expandIndexed } from "./run-review/conversation";
import { HIDDEN, isReplyText, isResponseKey } from "./tool-requests";
import { EVALUATION_LIMITS as L, type Snapshot } from "./protocol";
import { bytes } from "./snapshot-text";
import { isToolName } from "./validation-primitives";

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return text; } };
const MAX_DEPTH = 16, TEXT_KEY = /^(?:text|content|refusal|output_text|combined_chunk_content)$/, ASIDE = /tool|function|\barg|input|prompt|request|usage|metadata|finish|reason/i;
const BLOCK = /^(?:text|output_text|input_text|refusal|image\w*|document|file)$/;
/** Whether JSON inside a text is the form in which a library writes a message. Any other JSON is what the model wrote. */
const isStructure = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 && value.every(item => isStructure(item))
  : isFields(value) && (typeof value.role === "string" && ["content", "parts", "tool_calls"].some(key => Object.hasOwn(value, key)) || typeof value.type === "string" && (BLOCK.test(value.type) || isWordless(value)) || isFields(value.functionCall) || isFields(value.function_call));

/** Traceloop writes what the model thought as a message with a role of its own. */
const isThought = (item: Fields): boolean => item.thought === true || typeof item.role === "string" && /^(?:thinking|reasoning)$/i.test(item.role);
/** Collects what the model said in a response. What it only thought, what a tool received or returned and what others said is left out. */
function collect(value: unknown, inText: boolean, found: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH || value === null) return;
  if (typeof value === "string") {
    if (isEmptyReply(value) || value === HIDDEN) return;
    const read = /^\s*[[{"]/.test(value) ? parsed(value) : value;
    if (typeof read === "string" || !read || inText && !isStructure(read)) { if (inText || typeof read === "string") found.add(typeof read === "string" && !inText ? read : value); return; }
    collect(read, false, found, depth + 1);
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
function wordsOf({ attributes, events, output }: ToolEvidenceSpan, asks: boolean, named: boolean): { words: string[]; lost: boolean } {
  const found = new Set<string>(), sources = [Object.entries(attributes ?? {}), ...(events?.events ?? []).flatMap(event => OTHERS_EVENT.test(event.name) ? [] : [Object.entries(event.attributes)])];
  let stated = false;
  for (const [key, value] of sources.flat()) if (isResponseKey(key) && !INDEXED.test(key)) { stated = true; collect(value, isReplyText(key), found); }
  const indexed = expandIndexed(attributes ?? {});
  for (const list of [indexed.get("llm.output_messages"), indexed.get("gen_ai.completion")]) if (list?.length) { stated = true; collect(list, false, found); }
  if (!stated && output) collect(output, !asks, found);
  const words = longest(found), hidden = Object.entries(attributes ?? {}).some(([key, value]) => value === HIDDEN && isResponseKey(key));
  return { words, lost: !words.length && (hidden || !!events?.lostAttributes || !stated && !named) };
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
interface Reply { value: string | null; spanId: string | null; agents: readonly string[] }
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
    const turn = messages.slice(messages.map(message => speaks(message, /^(?:user|human)$/i)).lastIndexOf(true) + 1);
    // One message can hold the words of several model calls, with the results between them.
    const parts = turn.flatMap(message => speaks(message, /^(?:system|developer)$/i) ? [] : [message.parts ?? message.content ?? []].flat().map(part => ({ part: part as unknown, tool: speaks(message, /^(?:tool|function)$/i) || isFields(part) && /tool|function/i.test(String(part.type)) || isFields(part) && (!!part.functionCall || !!part.function_call) }))
      .concat([message.tool_calls].flat().filter(isFields).map(part => ({ part, tool: true }))));
    const last = parts.map(({ tool }) => tool).lastIndexOf(true);
    return parts.flatMap(({ part, tool }, index) => { if (tool) return []; const found = new Set<string>(); collect([part], true, found); return [...found].map(text => ({ text, early: index < last })); });
  });
}

/**
 * What the agent wrote to its user before its reply. A model call that asks for a tool belongs to the conversation, so its
 * words were for the user. Any other call than the one that replied can have made a title or a draft. Its words count only
 * when a later call was told that the agent had said them, and even then they can be a draft, as they can when another
 * agent wrote them. Such a text is `unsure`.
 */
export function earlierText(requests: readonly ToolEvidenceSpan[], spans: ReadonlyMap<string, WordSpan>, reply: Reply, tools: ReadonlyArray<{ startedAt: number | null }>, clean: (text: string) => string | null, noModel: boolean): EarlierText {
  const calls = modelCallsOf(requests).flatMap(call => { const at = spans.get(call.span.id); return at ? [{ ...call, at }] : []; });
  const items: Item[] = [], whole = reply.value?.trim() ?? "", texts = new Map<string, number>(), certain = new Set<string>(), open = new Set<string>();
  // Without any model call, nothing shows what the agent wrote around its tools.
  let complete = !(noModel && tools.length > 0), room = L.MAX_EARLIER_TEXT_BYTES;
  const add = (text: string, item: Omit<Item, "text">) => {
    const own = text.trim();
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
  const inputs = calls.some(call => !asksFor(call)) ? calls : [];
  for (const { at } of inputs) { const began = at.started ?? 0, told = at.told(); if (told === null) blindAt = Math.max(blindAt, began); else for (const text of told) toldAt.set(text.trim(), Math.max(toldAt.get(text.trim()) ?? -Infinity, began)); }
  const newest = Math.max(-Infinity, ...calls.map(({ at }) => at.started ?? Infinity)), newestTool = tools.reduce((last, { startedAt }) => Math.max(last, startedAt ?? Infinity), -Infinity);
  for (const { span, at, asked, silent, unreadable } of [...calls].sort((a, b) => (a.at.started ?? 0) - (b.at.started ?? 0))) {
    const asks = asksFor({ span, asked }), ended = at.ended ?? -Infinity, follows = newest >= ended && newest > (at.started ?? 0) || newestTool >= ended;
    const { words, lost } = wordsOf(span, asks, asked.some(call => call.name !== null));
    const cut = silent || lost || unreadable || at.cut() || Object.entries(span.attributes ?? {}).some(([key, value]) => isResponseKey(key) && isCutStructure(value, key));
    // The words of the last call are the reply, whatever it recorded.
    if (cut && (asks || follows && (silent || lost || unreadable))) complete = false;
    if (span.id === reply.spanId) continue;
    const other = !own.has(at.agent), name = firstText(...asked.map(call => call.name)), place = { spanId: span.id, at: at.started ?? 0, ...(name && isToolName(name) && clean(name) === name ? { before: name } : {}) };
    if (asks) for (const text of words) add(text, { ...place, ...(other || WRITTEN_REQUEST.test(text) ? { unsure: true as const } : {}) });
    else if (follows) {
      const told = [words.join("\n"), words.join("")].some(text => (toldAt.get(text.trim()) ?? -Infinity) >= ended);
      for (const text of words) if (told || blindAt >= ended && blindAt > (at.started ?? 0) || (toldAt.get(text.trim()) ?? -Infinity) >= ended) add(text, { ...place, unsure: true });
    }
  }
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
