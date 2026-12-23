import type { NormalizedSpan } from "../spans/normalized";
import type { AgentMessage } from "./protocol";

export interface GenerationView { normalized: NormalizedSpan; input: string | null; attributes: Readonly<Record<string, unknown>>; readable: boolean; startedAt: number | null }
/** `key` says whether two messages are the same one. A tool part keeps its identity when only its metadata or its shortened result differs. */
export interface TranscriptMessage extends AgentMessage { key: string }
/** What one model call received. The two flags mean that a part of it was recorded and cannot be shown in full. */
export interface Transcript { prompts: string[]; messages: TranscriptMessage[]; promptLost: boolean; messagesLost: boolean }

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const TEXT = new Set<unknown>(["text", "input_text", "output_text", undefined]), THOUGHT = new Set<unknown>(["reasoning", "thinking", "redacted_thinking", "redacted-reasoning"]);
const CALL = new Set<unknown>(["tool_use", "tool-call", "tool_call", "function_call", "server_tool_use"]), RESULT = new Set<unknown>(["tool_result", "tool-result", "tool_call_response", "function_call_output"]);
const MEDIA = /^(?:image|audio|video|file|document|input_image|input_audio|input_file)/;
/** Providers move these from call to call, for example to mark what is cached. They say nothing about what happened. */
const METADATA = new Set(["cache_control", "cacheControl", "providerOptions", "providerMetadata"]);

function toolMessage(tool: "call" | "result", part: unknown, id?: unknown): TranscriptMessage {
  const content = typeof part === "string" ? part : JSON.stringify(part, (key, value: unknown) => METADATA.has(key) ? undefined : value) ?? "";
  const own = isObject(part) ? part.tool_use_id ?? part.toolCallId ?? part.call_id ?? part.tool_call_id ?? part.id : undefined, known = string(id) ?? string(own);
  return { role: tool === "call" ? "assistant" : "tool", tool, content, key: `${tool}:${known ? `id:${known}` : content}` };
}

/** Splits one item into its text, tool calls and tool results, so that each can be sent or left out on its own. Nothing disappears silently. */
function readItem(item: Fields, out: Transcript): void {
  const { role, type } = item;
  if (role === undefined && CALL.has(type)) { out.messages.push(toolMessage("call", item)); return; }
  if (role === undefined && RESULT.has(type)) { out.messages.push(toolMessage("result", item)); return; }
  if (role === undefined && THOUGHT.has(type)) return;
  const speaker = role === "user" || role === "human" ? "user" : role === "assistant" || role === "model" || role === "ai" ? "assistant" : role === "tool" || role === "function" ? "tool" : null;
  const isPrompt = role === "system" || role === "developer", body = item.content ?? item.parts ?? item.text, parts: unknown[] = Array.isArray(body) ? body : body === null || body === undefined ? [] : [body];
  const texts: string[] = [], tools: TranscriptMessage[] = [];
  let understood = Array.isArray(body) && !body.length, lost = !speaker && !isPrompt;
  for (const part of parts) {
    if (typeof part === "string") { texts.push(part); continue; }
    if (!isObject(part)) { lost = true; continue; }
    const text = string(part.text) ?? string(part.content);
    if (CALL.has(part.type)) tools.push(toolMessage("call", part));
    else if (RESULT.has(part.type)) tools.push(toolMessage("result", part));
    else if (TEXT.has(part.type) && text !== undefined) texts.push(text);
    else if (part.type === "refusal" && typeof part.refusal === "string") texts.push(part.refusal);
    else if (THOUGHT.has(part.type)) understood = true;
    else lost = true;
  }
  if (typeof item.refusal === "string" && item.refusal) texts.push(item.refusal);
  const text = texts.join("");
  if (isPrompt) { if (text.trim()) out.prompts.push(text); if (lost || tools.length || !texts.length && !understood) out.promptLost = true; return; }
  if (speaker === "tool") {
    if (texts.length || !tools.length) tools.unshift(toolMessage("result", text, item.tool_call_id));
    if (!texts.length && tools.length === 1 && !tools[0].content) lost = true;
  } else if (text && speaker) out.messages.push({ role: speaker, content: text, key: `text:${text}` });
  for (const call of [...Array.isArray(item.tool_calls) ? item.tool_calls as unknown[] : [], ...item.function_call ? [item.function_call] : []]) tools.push(toolMessage("call", call));
  out.messages.push(...tools);
  if (lost || !texts.length && !tools.length && !understood) out.messagesLost = true;
}

type Parsed = { state: "json"; value: unknown } | { state: "plain" | "broken" };
/** Text that starts as JSON and does not parse was cut off or damaged. */
function parse(text: string): Parsed {
  try { return { state: "json", value: JSON.parse(text) as unknown }; } catch { return { state: /^\s*[[{]/.test(text) ? "broken" : "plain" }; }
}
/** Some conventions write typed blocks into one string. Without this, a tool result would read as something the user said. */
function typedContent(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const parsed = parse(value), blocks = parsed.state === "json" ? Array.isArray(parsed.value) ? parsed.value as unknown[] : [parsed.value] : [];
  const typed = (block: unknown) => isObject(block) && typeof block.type === "string" && (TEXT.has(block.type) || CALL.has(block.type) || RESULT.has(block.type) || THOUGHT.has(block.type) || MEDIA.test(block.type));
  return blocks.length && blocks.every(typed) ? blocks : value;
}
/** Collects `prefix.3.name` attributes by index. A missing index means that attributes were dropped. */
function indexed(attributes: Readonly<Fields>, prefix: string): { items: Fields[]; complete: boolean } {
  const found = new Map<number, Fields>();
  for (const [key, value] of Object.entries(attributes)) {
    const match = key.startsWith(prefix) ? /^(\d{1,5})\.(.+)$/.exec(key.slice(prefix.length)) : null;
    if (!match) continue;
    const index = Number(match[1]), item = found.get(index) ?? Object.create(null) as Fields;
    item[match[2]] = value; found.set(index, item);
  }
  const order = [...found.keys()].sort((a, b) => a - b);
  return { items: order.map(index => found.get(index)!), complete: order.every((value, index) => value === index) };
}
function indexedMessages(attributes: Readonly<Fields>): { items: Fields[]; complete: boolean } | null {
  const plain = indexed(attributes, "gen_ai.prompt.");
  if (plain.items.length) return { complete: plain.complete, items: plain.items.map(item => ({ role: item.role, content: typedContent(item.content), tool_call_id: item.tool_call_id,
    tool_calls: indexed(item, "tool_calls.").items.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })) })) };
  const open = indexed(attributes, "llm.input_messages.");
  if (!open.items.length) return null;
  return { complete: open.complete, items: open.items.map(item => {
    const parts = indexed(item, "message.contents.").items.map(part => ({ type: part["message_content.type"] ?? "unknown", text: part["message_content.text"] })), text = typedContent(item["message.content"]);
    return { role: item["message.role"], tool_call_id: item["message.tool_call_id"], content: parts.length ? [...text === undefined ? [] : Array.isArray(text) ? text as unknown[] : [text], ...parts] : text,
      tool_calls: indexed(item, "message.tool_calls.").items.map(call => ({ id: call["tool_call.id"], name: call["tool_call.function.name"], arguments: call["tool_call.function.arguments"] })) };
  }) };
}
/** The list of messages in a request body, under the names that providers and SDKs use. */
function listIn(value: unknown): Fields[] | null {
  const list = Array.isArray(value) ? value : isObject(value) ? [value.messages, value.items, value.input, value.prompt].find(item => Array.isArray(item) || typeof item === "string" && item) : undefined;
  if (typeof list === "string") return [{ role: "user", content: list }];
  return Array.isArray(list) && list.length && list.every(item => isObject(item) && (typeof item.role === "string" || typeof item.type === "string")) ? list as Fields[] : null;
}
/** A system prompt that stands beside the messages: a text, a block or a list of blocks. */
function readPrompt(value: unknown, out: Transcript): void {
  if (value === undefined || value === null || value === "") return;
  const before = out.prompts.length;
  readItem({ role: "system", content: isObject(value) ? [value] : value }, out);
  if (out.prompts.length === before) out.promptLost = true;
}

const MESSAGE_KEYS = ["ai.prompt.messages", "ai.prompt", "gen_ai.input.messages", "gen_ai.prompt", "lk.chat_ctx"], BODY_KEYS = ["input.value", "traceloop.entity.input"];

export function readTranscript({ normalized, input, attributes, readable }: GenerationView): Transcript {
  const out: Transcript = { prompts: [], messages: [], promptLost: !readable, messagesLost: !readable };
  if (!readable) return out;
  const llm = normalized.kind === "llm" ? normalized : null, numbered = indexedMessages(attributes);
  const named = MESSAGE_KEYS.flatMap(key => string(attributes[key])?.trim() ? [parse(string(attributes[key])!)] : []), bodies = [...input?.trim() ? [parse(input)] : [], ...BODY_KEYS.flatMap(key => string(attributes[key])?.trim() ? [parse(string(attributes[key])!)] : [])];
  const sources = [...named, ...bodies], values = sources.flatMap(source => source.state === "json" ? [source.value] : []);
  const plainText = [...MESSAGE_KEYS.map(key => attributes[key]), input, ...BODY_KEYS.map(key => attributes[key])].find(value => typeof value === "string" && value.trim() && parse(value).state === "plain");
  const list = numbered?.items ?? values.map(listIn).find(item => item !== null) ?? null;
  if (numbered && !numbered.complete) out.messagesLost = true;
  if (list) for (const item of list) readItem(item, out);
  else if (llm?.messages.length) for (const { role, content } of llm.messages) readItem({ role, content }, out);
  // A plain text is all that the model received.
  else if (sources.some(source => source.state === "plain")) readItem({ role: "user", content: plainText }, out);
  // A list that is broken, or that has a form nobody knows here, was recorded and is not simply absent.
  else if (sources.some(source => source.state === "broken") || named.some(source => source.state === "json")) out.messagesLost = true;

  const separate = string(attributes["gen_ai.system_instructions"]);
  if (separate?.trim()) {
    const parsed = parse(separate);
    if (parsed.state === "broken") out.promptLost = true; else readPrompt(parsed.state === "json" && typeof parsed.value === "object" ? parsed.value : separate, out);
  }
  for (const value of values) if (isObject(value)) { readPrompt(value.system, out); readPrompt(value.instructions, out); }
  readPrompt(string(attributes["ai.prompt.system"]), out);
  if (llm?.systemPrompt.trim() && !out.promptLost && !out.prompts.length) out.prompts.push(llm.systemPrompt);
  out.prompts = [...new Set(out.prompts)].filter((prompt, index, all) => !all.some((other, at) => at !== index && other.length > prompt.length && other.includes(prompt)));
  // The missing messages may have held the prompt.
  if (out.messagesLost && !out.prompts.length) out.promptLost = true;
  return out;
}
