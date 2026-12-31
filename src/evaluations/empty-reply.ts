import type { Snapshot } from "./protocol";

/** Half a JSON document is not the text a tool returned. A log line that starts with a bracket is, because it closes it. */
export function isCutJson(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  let depth = 0, quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) { if (character === "\\") index++; else if (character === '"') quoted = false; }
    else if (character === '"') quoted = depth > 0;
    else if (character === "[" || character === "{") depth++;
    else if ((character === "]" || character === "}") && depth) depth--;
  }
  return depth > 0;
}

/** Also how exporters write a reply that they never received. */
export const isEmptyReply = (value: string | null): boolean => value !== null && ["", '""', "null"].includes(value.trim());
const MAX_WRAPPER = 64 * 1024, WRAPPERS = ["output", "outputs", "messages", "parts", "content", "text", "response"], ABOUT = /^(?:role|type|id|name|author|invocation_?id|timestamp|created_?at|finish_?reason)$/i;
/** Whether an agent step holds only the message or the state that a framework puts around a reply, with nothing in it. Any other value is an answer. */
export function isEmptyWrapper(value: string): boolean {
  if (value.length > MAX_WRAPPER || !/^\s*[[{]/.test(value)) return false;
  const read = parsed(value), record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item);
  const isMessage = (item: unknown) => record(item) && (typeof item.role === "string" || /^(?:ai|assistant|human)$/.test(String(item.type))) && ["content", "parts"].some(key => Object.hasOwn(item, key));
  const isEmpty = (item: unknown, depth = 0): boolean => item === null || item === undefined || typeof item === "string" && !item.trim()
    || depth < MAX_DEPTH && (Array.isArray(item) ? afterOthers(item).every(inner => isEmpty(inner, depth + 1)) : record(item) && Object.entries(item).every(([key, inner]) => ABOUT.test(key) || isEmpty(inner, depth + 1)));
  const wraps = Array.isArray(read) ? read.length > 0 && read.every(isMessage) : record(read) && WRAPPERS.some(key => Object.hasOwn(read, key));
  return wraps && isEmpty(read);
}

export const EMPTY_REPLY_UNPROVEN = "The captured reply is empty, and the capture does not show whether the agent really wrote nothing. Turn on content capture in the exporter and capture the run again.";
export const EMPTY_REPLY_CONTRADICTED = "The reply was captured as empty, although a model call wrote an answer. Record the final reply on the span of the agent, or choose the step that holds it.";
const DOUBTS: Readonly<Record<NonNullable<Snapshot["output"]["doubt"]>, string>> = {
  cut: "The captured reply was cut, so the rest of it is not known. Raise the length limit for attributes in the exporter or the collector and capture the run again.",
  empty: "The step of the agent holds only an empty wrapper and no reply. Record the final reply on the span of the agent and capture the run again.",
  hashed: "A hash stands in place of the reply, so nobody can read what the agent wrote.",
  long: "The response is longer than 16 KB, which is the most that Run Phantom keeps of it, so it cannot be checked.",
  outer: "A step around the model calls is longer than 64 KB, so it is not certain what the response is. Record the reply on one step around your agent.",
  redacted: "A part of the response is hidden as [REDACTED], so it cannot be checked.",
};
const STRUCTURE = /^\s*(?:(?:\[\s*\{|\{\s*")[^]*"(?:role|parts|content|choices|messages?|candidates|generations)"|\{\s*"(?:choices|candidates|generations)")\s*:/;
/** Attributes whose whole value a library writes as JSON. A model can write JSON of its own, and then a missing bracket is its mistake, unless the text is a message. */
const WRITTEN_BY_LIBRARY = /^gen_ai\.output\.messages$|^events$|(?:^|[._])(?:llm_response|response_data)$/;
/** Whether a message or a provider reply stops before its JSON is closed. */
export const isCutStructure = (value: unknown, key = ""): boolean => typeof value === "string" && (WRITTEN_BY_LIBRARY.test(key) || STRUCTURE.test(value)) && isCutJson(value) || key === "traceloop.entity.output" && typeof value === "string" && /^"(?:[^"\\]|\\[^])*\\?$/.test(value);
const MIN_CUT = 20, MAX_SUFFIX = 20;
/** Without a pattern, because one that looks for white space before the end needs too long on a long run of it. */
export function withoutEllipsis(text: string): string {
  const end = text.trimEnd();
  return end.endsWith("…") ? end.slice(0, -1).trimEnd() : end.endsWith("...") ? end.slice(0, -3).trimEnd() : end;
}
/**
 * Whether a reply is the start of what the model wrote and stops inside a sentence. An agent may return only the first
 * part on purpose, but then it ends where a sentence does, or leaves out a short mark such as a source or a stop word.
 */
export function isStartOf(reply: string, written: string): boolean {
  const own = reply.trim(), whole = written.trim(), start = whole.startsWith(own) ? own : withoutEllipsis(own);
  if (start.length < MIN_CUT || whole.length <= start.length || !whole.startsWith(start)) return false;
  const rest = whole.slice(start.length);
  if (start !== own) return true;
  return /[\p{L}\p{N}]$/u.test(start) && /^[\p{L}\p{N}]/u.test(rest) || rest.trim().length > MAX_SUFFIX && /[\p{L}\p{N},;(-]$/u.test(start) && !/^\s*\n/.test(rest);
}
const HASH = /^(?:(?:md5|sha\d{1,3})[:=-])?[0-9a-f]{32,128}$/i;
export const isHash = (value: string | null): boolean => value !== null && HASH.test(value.trim());
/** Why the reply cannot be judged although it was read in full, or null. */
export const emptyReplyGap = ({ value, empty, doubt }: Snapshot["output"]): string | null => doubt ? DOUBTS[doubt] : !isEmptyReply(value) || empty === true ? null : empty === false ? EMPTY_REPLY_CONTRADICTED : EMPTY_REPLY_UNPROVEN;
/** A whole provider response that says "nothing", which an exporter without content capture would have hidden or left out. */
export function statesEmptyReply(response: unknown): boolean {
  if (typeof response !== "string" || response.length > 64 * 1024) return false;
  try {
    const { choices } = JSON.parse(response) as { choices?: unknown };
    return Array.isArray(choices) && choices.length === 1 && choices[0]?.finish_reason === "stop" && choices[0].message?.role === "assistant" && choices[0].message.content === "" && !choices[0].message.refusal;
  } catch { return false; }
}

const NO_WORDS = /^(?:tool|function|thinking|reasoning|thought|redacted_thinking)|_call$/i, OTHER_SPEAKERS = /^(?:user|system|developer|tool|function)$/i;
const ASIDE = /tool|function|arg|input|prompt|request|usage|metadata|finish|reason/i, MAX_DEPTH = 12;
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return text; } };
/** Whether a response holds words of the model, also beside a request for a tool. What a tool receives and what the model only thought are none. */
export function holdsWords(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || value === null) return false;
  if (typeof value === "string") {
    if (isEmptyReply(value)) return false;
    const read = /^\s*[[{]/.test(value) ? parsed(value) : value;
    if (!read || typeof read !== "object") return true;
    // A list of parts or a message has to be read. Any other JSON inside a message is an answer in itself.
    return holdsWords(read, depth + 1) || depth > 0 && !isMessage(read);
  }
  if (Array.isArray(value)) return afterOthers(value).some(item => typeof item === "object" && holdsWords(item, depth + 1));
  if (typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (item.thought === true) return false;
  if (isWordless(item) || isOtherSpeaker(item)) return false;
  return Object.entries(item).some(([key, inner]) => /^(?:text|content|refusal|output_text|combined_chunk_content)$/.test(key) ? holdsWords(inner, depth + 1) : !ASIDE.test(key) && !!inner && typeof inner === "object" && holdsWords(inner, depth + 1));
}
const MESSAGE_KEYS = ["type", "kind", "part_kind", "role", "content", "parts", "text", "message", "messages", "choices", "candidates", "output", "outputs", "generations", "response", "delta", "tool_calls", "toolCalls", "function_call", "functionCall"];
const isMessage = (value: unknown, inList = false): boolean => Array.isArray(value) ? !inList && value.some(item => isMessage(item, true)) : !!value && typeof value === "object" && MESSAGE_KEYS.some(key => Object.hasOwn(value, key));
/** What a tool received or returned and what the model only thought are no words. */
export const isWordless = (item: Record<string, unknown>): boolean => ["type", "kind", "part_kind"].some(key => typeof item[key] === "string" && NO_WORDS.test(item[key]));
export const isOtherSpeaker = (item: Record<string, unknown>): boolean => typeof item.role === "string" && OTHER_SPEAKERS.test(item.role);
/** A list can start with the conversation so far. Only what follows the last words of somebody else is the response. */
export function afterOthers(items: readonly unknown[]): readonly unknown[] {
  const isOther = (item: unknown) => { const entry = item && typeof item === "object" ? item as Record<string, unknown> : {}; return typeof entry.role === "string" && OTHER_SPEAKERS.test(entry.role) || entry.type === "human" || /^gen_ai\.(?:user|system|tool)\.message$/.test(String(entry["event.name"])); };
  return items.slice(items.map(isOther).lastIndexOf(true) + 1);
}
