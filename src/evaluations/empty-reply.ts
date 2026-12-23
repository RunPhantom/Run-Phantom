import type { Snapshot } from "./protocol";

/** Also how exporters write a reply that they never received. */
export const isEmptyReply = (value: string | null): boolean => value !== null && ["", '""', "null"].includes(value.trim());

export const EMPTY_REPLY_UNPROVEN = "The captured reply is empty, and the capture does not show whether the agent really wrote nothing. Turn on content capture in the exporter and capture the run again.";
export const EMPTY_REPLY_CONTRADICTED = "The reply was captured as empty, although a model call wrote an answer. Record the final reply on the span of the agent, or choose the step that holds it.";
/** Why the reply cannot be judged although it was read in full, or null. */
export const emptyReplyGap = ({ value, empty }: Snapshot["output"]): string | null => !isEmptyReply(value) || empty === true ? null : empty === false ? EMPTY_REPLY_CONTRADICTED : EMPTY_REPLY_UNPROVEN;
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
  if (["type", "kind", "part_kind"].some(key => typeof item[key] === "string" && NO_WORDS.test(item[key])) || typeof item.role === "string" && OTHER_SPEAKERS.test(item.role)) return false;
  return Object.entries(item).some(([key, inner]) => /^(?:text|content|refusal|output_text|combined_chunk_content)$/.test(key) ? holdsWords(inner, depth + 1) : !ASIDE.test(key) && !!inner && typeof inner === "object" && holdsWords(inner, depth + 1));
}
const MESSAGE_KEYS = ["type", "kind", "part_kind", "role", "content", "parts", "text", "message", "messages", "choices", "candidates", "output", "outputs", "generations", "response", "delta", "tool_calls", "toolCalls", "function_call", "functionCall"];
const isMessage = (value: unknown, inList = false): boolean => Array.isArray(value) ? !inList && value.some(item => isMessage(item, true)) : !!value && typeof value === "object" && MESSAGE_KEYS.some(key => Object.hasOwn(value, key));
/** A list can start with the conversation so far. Only what follows the last words of somebody else is the response. */
function afterOthers(items: readonly unknown[]): readonly unknown[] {
  const isOther = (item: unknown) => { const entry = item && typeof item === "object" ? item as Record<string, unknown> : {}; return typeof entry.role === "string" && OTHER_SPEAKERS.test(entry.role) || /^gen_ai\.(?:user|system|tool)\.message$/.test(String(entry["event.name"])); };
  return items.slice(items.map(isOther).lastIndexOf(true) + 1);
}
