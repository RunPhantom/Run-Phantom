import type { NormalizedSpan } from "../spans/normalized";
import { normalizeEvaluationInput, UNAVAILABLE_EVIDENCE, type AgentContext, type AgentMessage, type CaseResult, type Snapshot } from "./protocol";

export const MAX_SYSTEM_PROMPT_BYTES = 32 * 1024;
export const MAX_CONVERSATION_BYTES = 24 * 1024;
const MAX_MESSAGES = 80;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).byteLength;

export interface GenerationView { normalized: NormalizedSpan; input: string | null; attributes: Readonly<Record<string, unknown>>; readable: boolean; startedAt: number | null }
type Clean = (text: string) => { redacted: boolean };
type Fields = Record<string, unknown>;
/** `opaque` means that something was said that text cannot show, such as an image. */
interface Transcript { prompts: string[]; messages: AgentMessage[]; opaque: boolean }

const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const TEXT = new Set(["text", "input_text", "output_text", undefined]), THOUGHT = new Set(["reasoning", "thinking", "redacted_thinking", "redacted-reasoning"]);
const CALL = new Set(["tool_use", "tool-call", "tool_call", "function_call", "server_tool_use"]), RESULT = new Set(["tool_result", "tool-result", "tool_call_response", "function_call_output"]);
const CALLS: Omit<AgentMessage, "content"> = { role: "assistant", tool: "call" }, RESULTS: Omit<AgentMessage, "content"> = { role: "tool", tool: "result" };

/** Splits one message into its text, tool calls and tool results, so that each can be sent or left out on its own. */
function readMessage(message: Fields, out: Transcript): void {
  const { role } = message, body = message.content ?? message.parts ?? message.text, parts: unknown[] = Array.isArray(body) ? body : body === null || body === undefined ? [] : [body];
  const speaker = role === "user" || role === "human" ? "user" : role === "assistant" || role === "model" ? "assistant" : role === "tool" || role === "function" ? "tool" : null;
  const isPrompt = role === "system" || role === "developer", texts: string[] = [], tools: AgentMessage[] = [];
  if (!speaker && !isPrompt) { out.opaque = true; return; }
  for (const part of parts) {
    if (typeof part === "string") { texts.push(part); continue; }
    if (!isObject(part)) { out.opaque = true; continue; }
    const type = part.type as string | undefined, text = typeof part.text === "string" ? part.text : part.content;
    if (CALL.has(type!)) tools.push({ ...CALLS, content: JSON.stringify(part) });
    else if (RESULT.has(type!)) tools.push({ ...RESULTS, content: JSON.stringify(part) });
    else if (TEXT.has(type) && typeof text === "string") texts.push(text);
    else if (!THOUGHT.has(type!)) out.opaque = true;
  }
  const text = texts.join("");
  if (isPrompt) { if (text.trim()) out.prompts.push(text); return; }
  if (speaker === "tool") out.messages.push(...(text || !tools.length ? [{ ...RESULTS, content: text }] : []), ...tools);
  else { if (text) out.messages.push({ role: speaker!, content: text }); out.messages.push(...tools); }
  for (const call of [...Array.isArray(message.tool_calls) ? message.tool_calls as unknown[] : [], ...message.function_call ? [message.function_call] : []]) out.messages.push({ ...CALLS, content: JSON.stringify(call) });
}

/** The captured list itself where it can be read. The normalized one leaves out an assistant message that only calls tools. */
function capturedList(input: string | null): Fields[] | null {
  let value: unknown;
  try { value = input === null ? null : JSON.parse(input); } catch { return null; }
  const list = Array.isArray(value) ? value : isObject(value) ? value.messages : null;
  return Array.isArray(list) && list.length && list.every(item => isObject(item) && typeof item.role === "string") ? list as Fields[] : null;
}
function transcript({ normalized, input }: GenerationView): Transcript {
  const out: Transcript = { prompts: [], messages: [], opaque: false }, list = capturedList(input), llm = normalized.kind === "llm" ? normalized : null;
  if (list) for (const message of list) readMessage(message, out);
  else for (const { role, content, raw } of llm?.messages ?? []) {
    if (isObject(raw) && typeof raw.role === "string") readMessage(raw, out);
    else if (isObject(raw) && typeof raw.type === "string" || Array.isArray(raw)) readMessage({ role, content: Array.isArray(raw) ? raw : [raw] }, out);
    else if (!content && role !== "tool") out.opaque = true;
    else readMessage({ role, content }, out);
  }
  // Some conventions keep the system prompt beside the messages.
  const known = out.prompts.join("\n\n"), separate = llm?.systemPrompt ?? "";
  if (separate.trim() && !known.includes(separate)) out.prompts = [separate, ...out.prompts.filter(prompt => !separate.includes(prompt))];
  return out;
}

const PROMPT_KEYS = ["ai.prompt.messages", "ai.prompt", "gen_ai.input.messages", "gen_ai.system_instructions", "gen_ai.prompt", "lk.chat_ctx", "traceloop.entity.input"];
/** A prompt was recorded and could not be understood, for example because it was cut off. That is not the same as none. */
function unparsed({ input, attributes }: GenerationView, { prompts, messages }: Transcript): boolean {
  if (prompts.length || messages.length) return false;
  if (PROMPT_KEYS.some(key => typeof attributes[key] === "string" && (attributes[key] as string).trim())) return true;
  if (Object.keys(attributes).some(key => /^(?:gen_ai\.prompt|llm\.input_messages)\.\d/.test(key))) return true;
  if (input === null || !/^\s*[[{]/.test(input)) return false;
  try { JSON.parse(input); return false; } catch { return true; }
}

const same = (left: AgentMessage, right: AgentMessage) => left.role === right.role && left.tool === right.tool && left.content === right.content;
/** How many messages of `next` repeat the end of `before`, or null when the two lists do not line up. */
function overlap(before: readonly AgentMessage[], next: readonly AgentMessage[]): number | null {
  for (let start = 0; start < before.length; start++) {
    const length = Math.min(before.length - start, next.length);
    // A later call can also repeat only the first part of an earlier one, which adds nothing.
    if ((start === 0 || length === before.length - start) && length && next.slice(0, length).every((message, index) => same(message, before[start + index]))) return length;
  }
  return before.length ? null : 0;
}

/**
 * The agent's own instructions and the messages around the graded input, from the calls of the main agent. Anything that
 * cannot be carried in full marks its part as unreadable, because a judge must never take a gap for the whole story.
 * Returns undefined when nothing was captured, so that a snapshot without them stays as it was before they were recorded.
 */
export function agentContext(generations: readonly GenerationView[], input: string | null, clean: Clean): AgentContext | undefined {
  const ordered = [...generations].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
  // Each text on its own: joined texts are no longer JSON, and a credential inside one would then be missed.
  const usable = (texts: readonly string[], limit: number) => size(texts.join("\n\n")) <= limit && texts.every(text => !UNAVAILABLE_EVIDENCE.test(text) && !clean(text).redacted);
  const prompts: string[] = [], earlier: AgentMessage[] = [], later: Array<AgentMessage & { at: number }> = [];
  let promptsReadable = true, messagesReadable = true, before: { messages: AgentMessage[]; startedAt: number | null } | null = null;
  const during = (at: number | null, message: AgentMessage) => { if (at === null) messagesReadable = false; else later.push({ at, ...message }); };
  for (const view of ordered) {
    const { startedAt } = view, read = view.readable ? transcript(view) : null;
    if (!read || unparsed(view, read)) { promptsReadable = false; messagesReadable = false; continue; }
    if (read.opaque) messagesReadable = false;
    const prompt = read.prompts.join("\n\n"), { messages } = read;
    if (prompt && !prompts.includes(prompt)) prompts.push(prompt);
    if (!messages.length) continue;
    if (!before) {
      const asked = messages.map(message => message.role === "user").lastIndexOf(true);
      earlier.push(...messages.slice(0, Math.max(asked, 0)));
      // The model can receive more than the input that was recorded for the run, such as retrieved text around it.
      if (asked >= 0 && (input === null || normalizeEvaluationInput(messages[asked].content) !== normalizeEvaluationInput(input))) during(startedAt, messages[asked]);
      for (const message of messages.slice(asked + 1)) during(startedAt, message);
    } else {
      const repeated = overlap(before.messages, messages), known = before.messages;
      if (repeated === null && messages.some(message => message.role === "user" && known.some(item => same(item, message)))) messagesReadable = false;
      for (const message of messages.slice(repeated ?? 0)) {
        // Tool calls and results of this run are steps of their own. The agent wrote its text before those steps.
        if (!message.tool) during(message.role === "assistant" ? before.startedAt : startedAt, message);
      }
    }
    before = { messages, startedAt };
  }
  if (!usable(prompts, MAX_SYSTEM_PROMPT_BYTES)) promptsReadable = false;
  const conversation = [...earlier, ...later];
  if (conversation.length > MAX_MESSAGES || !usable(conversation.map(message => message.content), MAX_CONVERSATION_BYTES)) messagesReadable = false;
  if (promptsReadable && messagesReadable && !prompts.length && !conversation.length) return undefined;
  return {
    systemPrompt: !promptsReadable ? { status: "unreadable", values: [] } : prompts.length ? { status: "available", values: prompts } : { status: "missing", values: [] },
    messages: messagesReadable ? { status: "available", earlier, later } : { status: "unreadable", earlier: [], later: [] },
  };
}

const DROPPED: AgentContext = { systemPrompt: { status: "shed", values: [] }, messages: { status: "shed", earlier: [], later: [] } };
/** Room for the mark that context was dropped, and the comma and name around it. */
export const CONTEXT_MARK_BYTES = size(JSON.stringify({ context: DROPPED }));
/** Existing evidence comes first. Context that does not fit is marked as dropped, because its absence would read as "never captured". */
export function addAgentContext(snapshot: Snapshot, context: AgentContext | undefined, limit: number): void {
  if (!context) return;
  snapshot.context = context;
  if (size(JSON.stringify(snapshot)) > limit) snapshot.context = DROPPED;
}
/** At the experiment limit, only a judge check that reads the context may keep it. */
export function shedUnreadContext(results: readonly CaseResult[], reads: (result: CaseResult) => boolean): void {
  for (const result of results) if (result.snapshot.context && !reads(result)) result.snapshot = { ...result.snapshot, context: DROPPED };
}
