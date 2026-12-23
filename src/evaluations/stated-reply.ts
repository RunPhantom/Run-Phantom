import { isEmptyReply } from "./empty-reply";

const MAX_STATED = 256 * 1024, MAX_DEPTH = 12;
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const filled = (value: unknown): boolean => Array.isArray(value) ? value.length > 0 : isFields(value) && Object.keys(value).length > 0;

interface Message { byAgent: boolean; text: string; asks: boolean }
/** A message in the form of a provider, or in one of the two forms that LangChain writes. */
function messageOf(value: unknown): Message | null {
  if (!isFields(value)) return null;
  const item: Fields = isFields(value.kwargs) && Array.isArray(value.id) ? { type: value.id.at(-1), ...value.kwargs } : value, content = item.content ?? item.parts;
  if (content === undefined || typeof item.role !== "string" && !/^(?:ai|human|system|tool|function|developer|chat)$|Message(?:Chunk)?$/i.test(String(item.type))) return null;
  const parts = Array.isArray(content) ? content : [content], text = parts.map((part) => typeof part === "string" ? part : isFields(part) ? part.text ?? (part.type === "text" ? part.content : "") : "").filter((part) => typeof part === "string").join("");
  return { byAgent: /^(?:ai|assistant|model|AIMessage(?:Chunk)?)$/i.test(String(item.role ?? item.type)), text: text.trim(),
    asks: [item.tool_calls, item.toolCalls, item.function_call, isFields(item.additional_kwargs) ? item.additional_kwargs.tool_calls : undefined].some(filled) || parts.some((part) => isFields(part) && (/^(?:tool_use|tool_call|tool-call|function_call)$/.test(String(part.type)) || !!part.functionCall || !!part.function_call)) };
}
/** The last message of each conversation, and every separate text outside of them. */
function read(value: unknown, found: { last: Message[]; texts: string[] }, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (typeof value === "string") { if (value.trim()) found.texts.push(value.trim()); return; }
  if (Array.isArray(value) && value.length) {
    const messages = value.map(messageOf);
    if (messages.every((message) => message !== null)) { found.last.push(messages.at(-1)!); return; }
  }
  if (value && typeof value === "object") for (const inner of Object.values(value)) read(inner, found, depth + 1);
}

const isPart = (whole: string, part: string) => part.length * 2 >= whole.length && whole.includes(part);
/**
 * Which model call wrote the reply that a graph or a workflow states as its result. Its last call can have made a title or
 * checked the answer. `last` is kept unless the result shows that the reply is another text. Null when it is another one
 * that no call wrote, or when the result holds both.
 */
export function authorOf<T>(stated: string | null, last: T, calls: readonly T[], textOf: (call: T) => string | null): T | null {
  const whole = stated?.trim() ?? "", own = textOf(last)?.trim() ?? "";
  if (!own || isEmptyReply(whole) || whole.length > MAX_STATED) return last;
  const others = calls.filter((call) => call !== last && !!textOf(call)?.trim()), wrote = (text: string) => others.filter((call) => textOf(call)!.trim() === text).at(-1);
  let value: unknown = whole;
  if (/^[[{"]/.test(whole)) try { value = JSON.parse(whole); } catch {
    if (!/^[[{]/.test(whole)) return last;
    const holds = (text: string) => whole.includes(JSON.stringify(text).slice(1, -1));
    return holds(own) || !others.some((call) => holds(textOf(call)!.trim())) ? last : null;
  }
  const { last: ends, texts } = ((found) => { read(value, found); return found; })({ last: [] as Message[], texts: [] as string[] });
  if (ends.length === 1 && ends[0].byAgent && ends[0].text && !ends[0].asks) {
    const said = ends[0].text;
    if (said === own) return last;
    const author = wrote(said);
    if (author) return texts.includes(own) ? null : author;
    return isPart(said, own) || isPart(own, said) || texts.includes(own) ? last : null;
  }
  if (texts.some((text) => isPart(text, own) || isPart(own, text))) return last;
  const authors = texts.flatMap((text) => wrote(text) ?? []);
  return !authors.length ? last : texts.length === 1 && !ends.length ? authors[0] : null;
}
