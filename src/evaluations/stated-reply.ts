import { isEmptyReply } from "./empty-reply";

const MAX_STATED = 256 * 1024, MAX_DEPTH = 12;
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const filled = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 : isFields(value) && Object.keys(value).length > 0;

interface Message { byAgent: boolean; byUser: boolean; text: string; asks: boolean }
/** A message in the form of a provider, or in one of the three forms that LangChain writes. */
function messageOf(value: unknown): Message | null {
  if (!isFields(value)) return null;
  const item: Fields = isFields(value.kwargs) && Array.isArray(value.id) ? { type: value.id.at(-1), ...value.kwargs }
    : isFields(value.data) && typeof value.type === "string" && Object.keys(value).length === 2 ? { ...value.data, type: value.type } : value, content = item.content ?? item.parts;
  if (content === undefined || typeof item.role !== "string" && !/^(?:ai|human|system|tool|function|developer|chat)$|Message(?:Chunk)?$/i.test(String(item.type))) return null;
  const parts = Array.isArray(content) ? content : [content], text = parts.map((part) => typeof part === "string" ? part : isFields(part) ? part.text ?? (part.type === "text" ? part.content : "") : "").filter((part) => typeof part === "string").join("");
  return { byAgent: /^(?:ai|assistant|model|AIMessage(?:Chunk)?)$/i.test(String(item.role ?? item.type)), text: text.trim(), byUser: /^(?:human|user|HumanMessage(?:Chunk)?)$/i.test(String(item.role ?? item.type)),
    asks: [item.tool_calls, item.toolCalls, item.function_call, isFields(item.additional_kwargs) ? item.additional_kwargs.tool_calls : undefined].some(filled) || parts.some((part) => isFields(part) && (/^(?:tool_use|tool_call|tool-call|function_call)$/.test(String(part.type)) || !!part.functionCall || !!part.function_call)) };
}
interface Stated { last: Message[]; texts: string[]; keys: string[][]; said?: string[] }
/** The last message of each conversation, and what stands outside of them. */
function read(value: unknown, found: Stated, depth = 0): Stated {
  if (depth > MAX_DEPTH) return found;
  if (["string", "number"].includes(typeof value)) { if (String(value).trim()) found.texts.push(String(value).trim()); return found; }
  if (Array.isArray(value) && value.length) {
    const messages = value.map(messageOf);
    if (messages.every((message) => message !== null)) { found.last.push(messages.at(-1)!); found.said?.push(...messages.slice(messages.map((message) => message!.byUser).lastIndexOf(true) + 1).flatMap((message) => message!.byAgent && message!.text ? [message!.text] : [])); return found; }
  }
  if (isFields(value)) found.keys.push(Object.keys(value));
  if (value && typeof value === "object") for (const inner of Object.values(value)) read(inner, found, depth + 1);
  return found;
}
const parsed = (text: string): unknown => { if (/^[[{"]/.test(text)) try { return JSON.parse(text); } catch { /* It is the text itself. */ } return text; };
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const RUN_OF_WORDS = 4;
const runsOf = (text: string): string[] => { const words = wordsOf(text); return words.slice(RUN_OF_WORDS - 1).map((_, at) => words.slice(at, at + RUN_OF_WORDS).join(" ")); };
/** Whether the state holds something of this text, such as its fields, a part of it or the text with sources added. */
function leavesTrace(own: string, { texts, keys }: Stated): boolean {
  if (texts.some((text) => text.includes(own))) return true;
  const held = new Set(texts.flatMap(runsOf)), value = parsed(own);
  if (runsOf(own).some((run) => held.has(run))) return true;
  if (!value || typeof value !== "object") return false;
  const parts = read(value, { last: [], texts: [], keys: [] });
  return parts.texts.some((text) => texts.includes(text)) || parts.keys.some((names) => names.length > 0 && keys.some((held) => names.every((name) => held.includes(name))));
}

/** The one field in which a workflow returns its answer. Any other name, such as a category, says nothing about the reply. */
const RESULT_FIELD = /^(?:answer|final_?answer|output|outputs|reply|response|result)$/i;
function resultOf(value: unknown, depth = 0): string | null {
  if (typeof value === "string") return value.trim();
  const fields = isFields(value) && depth <= 2 ? Object.entries(value) : [];
  return fields.length === 1 && RESULT_FIELD.test(fields[0][0]) ? resultOf(fields[0][1], depth + 1) : null;
}
/**
 * Which model call wrote the reply that a graph or a workflow states as its result. Its last call can have made a title or
 * checked the answer. `last` is kept unless the result is what another call wrote and holds nothing of the last one. Null
 * when the last text stands word for word beside that reply: it can be a title as well as the answer to a draft.
 */
export function authorOf<T>(stated: string | null, last: T, calls: readonly T[], textOf: (call: T) => string | null): T | null {
  const whole = stated?.trim() ?? "", own = textOf(last)?.trim() ?? "";
  if (!own || isEmptyReply(whole) || whole.length > MAX_STATED) return last;
  const value = parsed(whole), state = read(value, { last: [], texts: [], keys: [] }), [end] = state.last;
  const said = state.last.length === 1 && end.byAgent && !end.asks ? end.text : state.last.length ? null : resultOf(value);
  const author = said && said !== own ? calls.filter((call) => call !== last && textOf(call)?.trim() === said).at(-1) : undefined;
  if (!author) return last;
  if (state.last.length && state.texts.includes(own)) return null;
  return state.last.length && leavesTrace(own, state) ? last : author;
}

/** The usual names of the state field that holds the answer, for example of a graph that looks something up first. */
const ANSWER_FIELD = /^(?:answer|final_?(?:answer|output|response)|generation|output|reply|response|result)$/i;
const unspaced = (text: string) => text.replace(/\s+/g, "");
/**
 * The same for the state of a LangGraph graph, which shows what the user got. Any node can shorten, extend or replace what a model
 * wrote, and any later call can make a title or a verdict of it. So a call counts only if the state holds exactly its text: as the
 * last message, or in the one field that is named as the answer if the conversation ends with the user. Null in every other case.
 */
export function authorInGraph<T>(stated: string | null, last: T, calls: readonly T[], textOf: (call: T) => string | null): T | null {
  const whole = stated?.trim() ?? "", own = textOf(last)?.trim() ?? "";
  if (!whole || whole.length > MAX_STATED) return null;
  const writtenAs = (text: string) => calls.filter((call) => { const own = textOf(call); return !!own?.trim() && unspaced(own) === unspaced(text); });
  // A step around the graph can state the reply itself.
  const plain = writtenAs(whole).at(-1);
  if (plain) return plain;
  const state = read(parsed(whole), { last: [], texts: [], keys: [] }), [end] = state.last;
  if (state.last.length > 1 || end?.byAgent && (end.asks || !end.text)) return null;
  if (end?.byAgent) {
    const author = writtenAs(end.text).at(-1);
    // Another text of the last call beside the messages, such as a structured answer, can be the reply as well.
    return !author || unspaced(own) !== unspaced(end.text) && (state.texts.includes(own) || leavesTrace(own, state)) ? null : author;
  }
  // Another field can hold a title, a route or a draft, also when it is the only one that no node has changed since.
  const value = parsed(whole), answers = isFields(value) ? Object.entries(value).filter(([name]) => ANSWER_FIELD.test(name)) : [];
  return answers.length === 1 && typeof answers[0][1] === "string" ? writtenAs(answers[0][1]).at(-1) ?? null : null;
}
/** Everything that the state of a graph says the agent wrote since the last question. An app can show all of it, and not only the last message. */
export function saidInGraph(stated: string | null): string[] {
  const said: string[] = [];
  if (stated && stated.length <= MAX_STATED) read(parsed(stated.trim()), { last: [], texts: [], keys: [], said });
  return said;
}
