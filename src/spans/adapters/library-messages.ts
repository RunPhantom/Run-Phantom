import { parseJsonOrRaw } from "./helpers";

/**
 * Libraries that follow the GenAI conventions for model and usage but record the conversation somewhere else: in span
 * events, or in attributes of their own. Everything is rewritten to the GenAI message shape and stored as the input,
 * so that a stored span, whose events are kept apart and shortened, reads the same as it did on arrival.
 */

export type Row = Record<string, unknown>;
export interface SpanEventInput { name: string; attributes: Record<string, unknown> }
export interface Conversation { input: Row[]; output: Row[] }

export const row = (value: unknown): Row | null => value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
const decode = (value: unknown): unknown => typeof value === "string" ? parseJsonOrRaw(value) : value;
export const present = (value: unknown) => value !== undefined && value !== null && value !== "";

const ROLES: Record<string, string> = { model: "assistant", human: "user", ai: "assistant", developer: "system", function: "tool" };

const TEXT_BLOCK = new Set(["text", "input_text", "output_text"]);
/** What a block of each type has to hold. A reply in JSON can have a `type` with the same name. */
const BLOCK_FIELDS: [types: string[], fields: string[]][] = [
  [[...TEXT_BLOCK], ["text", "content"]],
  [["tool_call", "tool_use", "function_call", "server_tool_call", "server_tool_use"], ["name"]],
  [["tool_call_response", "tool_result", "function_call_output"], ["id", "tool_use_id", "call_id", "response", "result", "content", "output"]],
  [["reasoning", "thinking", "redacted_thinking"], ["content", "text", "thinking", "data", "summary", "signature"]],
  [["image", "image_url", "input_image", "audio", "input_audio", "file", "input_file", "document", "video", "uri", "blob"], ["source", "image", "image_url", "input_audio", "file", "file_id", "file_data", "uri", "url", "data", "blob", "mime_type", "modality"]],
];
const FIELDS_OF = new Map(BLOCK_FIELDS.flatMap(([types, fields]) => types.map(type => [type, fields] as const)));
const CARRIERS = ["functionCall", "function_call", "functionResponse", "function_response", "toolUse", "toolResult"];

/** Whether an object is one block of a message, as Gemini, Bedrock, Anthropic, OpenAI or the GenAI conventions write it. */
function isBlock(value: unknown): value is Row {
  const item = row(value);
  if (!item) return false;
  if (typeof item.type === "string") return FIELDS_OF.get(item.type)?.some(field => item[field] !== undefined) ?? false;
  if (CARRIERS.some(key => row(item[key]))) return true;
  return typeof item.text === "string" && Object.keys(item).every(key => ["text", "thought", "thoughtSignature", "thought_signature"].includes(key));
}

function block(item: Row): Row {
  const call = row(item.functionCall ?? item.function_call), result = row(item.functionResponse ?? item.function_response);
  if (call) return { type: "tool_call", id: call.id, name: call.name, arguments: call.args };
  if (result) return { type: "tool_call_response", id: result.id, response: result.response };
  const use = row(item.toolUse), used = row(item.toolResult);
  if (use) return { type: "tool_call", id: use.toolUseId, name: use.name, arguments: use.input };
  if (used) return { type: "tool_call_response", id: used.toolUseId, response: textOf(used.content) };
  if (typeof item.type === "string" && TEXT_BLOCK.has(item.type)) return text(item.content ?? item.text);
  if (item.type === "tool_use" || item.type === "function_call") return { type: "tool_call", id: item.call_id ?? item.id, name: item.name, arguments: item.input ?? decode(item.arguments) };
  if (item.type === undefined) return { type: item.thought === true ? "reasoning" : "text", content: item.text };
  return item;
}

const text = (value: unknown): Row => ({ type: "text", content: typeof value === "string" ? value : JSON.stringify(value) ?? "" });

/** Bedrock wraps the result of a tool in a list of blocks. A list of texts is their text, anything else stays as it is. */
function textOf(blocks: unknown): unknown {
  const texts = Array.isArray(blocks) ? blocks.map(item => row(item)?.text) : [];
  return texts.length && texts.every(item => typeof item === "string") ? texts.join("\n") : blocks;
}

/** A whole message that cannot be read as JSON, because it was cut. Its raw text is not what was said. */
const CUT_MESSAGE = /^\s*(?:\[\s*)?\{\s*"role"\s*:\s*"(?:system|developer|user|assistant|model|tool)"/;
/**
 * The blocks of a message. Any other JSON, such as a reply in JSON, is what was said and stays word for word. A block of
 * a kind that is not known is kept, but its data is not text that anyone said.
 */
function parts(content: unknown): Row[] {
  if (!present(content)) return [];
  const value = decode(content);
  if (value === null) return [];
  if (typeof value === "string" && CUT_MESSAGE.test(value)) return [{ type: "other", value }];
  if (Array.isArray(value) && (typeof content !== "string" || value.some(isBlock))) {
    return value.filter(present).map(item => isBlock(item) ? block(item) : typeof item === "object" ? { type: "other", value: item } : text(item));
  }
  return [isBlock(value) ? block(value) : text(content)];
}

function toolCalls(value: unknown): Row[] {
  const calls = decode(value);
  return Array.isArray(calls) ? calls.flatMap((call): Row[] => {
    const item = row(call), target = row(item?.function) ?? item;
    // A request without a name is still a request, so it is kept as something that is no text.
    return item && target && typeof target.name === "string" ? [{ type: "tool_call", id: item.id, name: target.name, arguments: decode(target.arguments) }] : item ? [{ type: "other", value: { type: "tool_call" } }] : [];
  }) : [];
}

const SPEAKERS = new Set(["system", "developer", "user", "assistant", "model", "tool", "human", "ai", "function"]);

/** A whole message inside an event. As text, it has to name a speaker or a tool, because a reply can be JSON too. */
function wrappedMessage(value: unknown): Row | null {
  const body = row(decode(value));
  if (!body) return null;
  const holds = body.content !== undefined || body.parts !== undefined, speaker = typeof body.role === "string" && SPEAKERS.has(body.role);
  if (toolCalls(body.tool_calls).length) return body;
  return typeof value === "string" ? speaker && holds ? body : null : holds || speaker ? body : null;
}

function message(role: string, source: Row): Row | null {
  const wrapped = wrappedMessage(source.message), from = wrapped ?? source;
  const content = wrapped ? from.parts ?? from.content : source.parts ?? source.content ?? source.message;
  const older = from.function_call ?? source.function_call;
  const all = [...parts(content), ...toolCalls(from.tool_calls ?? source.tool_calls), ...(older ? toolCalls([{ function: older }]) : [])];
  if (!all.length) return null;
  const id = source.id ?? from.tool_call_id;
  if (role === "tool" && all.every(item => item.type === "text")) {
    return { role, parts: [{ type: "tool_call_response", id, response: all.map(item => item.content).join("\n") }] };
  }
  return { role, parts: all };
}

const MESSAGE_EVENT = /^gen_ai\.(system|user|assistant|tool)\.message$/;

/** The GenAI events of every version so far. Later versions put whole message lists into one event. */
export function eventConversation(events: readonly SpanEventInput[]): Conversation {
  const found: Conversation = { input: [], output: [] };
  const add = (side: "input" | "output", role: string, source: Row) => { const item = message(role, source); if (item) found[side].push(item); };
  for (const { name, attributes } of events) {
    const role = MESSAGE_EVENT.exec(name)?.[1];
    if (role) add("input", role, attributes);
    else if (name === "gen_ai.choice") add("output", "assistant", attributes);
    else if (name === "gen_ai.content.prompt") for (const item of plain(attributes["gen_ai.prompt"], "user")) found.input.push(item);
    else if (name === "gen_ai.content.completion") for (const item of plain(attributes["gen_ai.completion"], "assistant")) found.output.push(item);
    else if (name === "gen_ai.client.inference.operation.details") {
      add("input", "system", { content: attributes["gen_ai.system_instructions"] });
      found.input.push(...spoken(attributes["gen_ai.input.messages"], "user"));
      found.output.push(...spoken(attributes["gen_ai.output.messages"], "assistant"));
    }
  }
  return found;
}

const FINISH = /^(?:gen_ai\.)?(?:response\.)?(?:finish_?reasons?|stop_?reason)$/i;
/** Each value once, where it stands last. The last reason is the one about the end of the run. */
export const lastPlaces = (values: readonly string[]): string[] => [...new Set([...values].reverse())].reverse();
/** Why the model stopped, as the events of a response state it: beside the message, or in it. */
export function eventFinishReasons(events: readonly SpanEventInput[]): string[] {
  const stated = (source: unknown) => Object.entries(row(decode(source)) ?? {}).flatMap(([key, value]) => FINISH.test(key) ? [decode(value)].flat() : []);
  return lastPlaces(events.filter(({ name }) => name.startsWith("gen_ai.") && !MESSAGE_EVENT.test(name)).flatMap(({ attributes }) => {
    const body = row(decode(attributes["gen_ai.event.content"])), message = attributes.message ?? body?.message, lists = [attributes["gen_ai.output.messages"], attributes["gen_ai.completion"]];
    // As text, a message has to name a speaker, because the reply itself can be JSON with such a field.
    return [...stated(attributes), ...stated(body), ...(typeof message === "string" && !wrappedMessage(message) ? [] : stated(message)), ...lists.flatMap(items => list(items).flatMap(stated))];
  }).filter((reason): reason is string => typeof reason === "string" && !!reason.trim()));
}

const rows = (items: readonly unknown[]): Row[] => items.map(row).filter((item): item is Row => item !== null);
export const list = (value: unknown): Row[] => { const items = decode(value); return Array.isArray(items) ? rows(items) : []; };

const spoken = (value: unknown, role: string): Row[] => rows(list(value).map(item => message(roleOf(item.role ?? role), item)));

const REQUEST = /^(?:tool[-_]?(?:calls?|use)|function[-_]?call)$/i;
const isRequestPart = (value: unknown): boolean => { const part = row(value); return !!part && (REQUEST.test(String(part.type)) || ["functionCall", "function_call", "toolUse"].some(key => !!part[key]) || part.type === "other" && isRequestPart(part.value)); };
const isResultPart = (value: unknown): boolean => { const part = row(value); return !!part && (/(?:result|response|output)$/i.test(String(part.type)) || ["functionResponse", "function_response", "toolResult"].some(key => !!part[key]) || part.type === "other" && isResultPart(part.value)); };
const isOpen = (blocks: readonly unknown[]): boolean => blocks.some((item, index) => isRequestPart(item) && !blocks.slice(index + 1).some(isResultPart));
/**
 * Whether a request for a tool is open in a message, in the form of any provider, also when the request has no name. A
 * provider that runs a tool itself puts the result behind the request.
 */
function hasOpenRequest(item: Row): boolean {
  const from = wrappedMessage(item.message) ?? item, body = decode(from.parts ?? from.content), calls = decode(from.tool_calls ?? item.tool_calls);
  return Array.isArray(calls) && calls.length > 0 || !!from.function_call || !!item.function_call || isOpen(Array.isArray(body) ? body : [body]) || isOpen(list(message("assistant", item)?.parts));
}
/** An agent can record its whole turn or the whole conversation. Its reply is the last message, if the agent wrote it and no request for a tool is open in it. */
export function finalMessage(messages: readonly unknown[]): Row | null {
  const last = row(messages.at(-1));
  return last && roleOf(last.role ?? "assistant") === "assistant" && !hasOpenRequest(last) ? last : null;
}

/** The parts of the reply that stand behind the last tool result in it, or null if it holds no result. */
export function partsAfterResult(messages: readonly unknown[]): unknown[] | null {
  const parts = decode(finalMessage(messages)?.parts), last = Array.isArray(parts) ? parts.map(isResultPart).lastIndexOf(true) : -1;
  return last < 0 ? null : (parts as unknown[]).slice(last + 1);
}

/** Whether the response that a step states as messages leaves a request for a tool open. */
function asksInMessages(messages: unknown): boolean {
  const last = list(messages).at(-1);
  return !!last && roleOf(last.role ?? "assistant") === "assistant" && hasOpenRequest(last);
}

/** A message list, or the text alone. */
function plain(value: unknown, role: string): Row[] {
  const items = list(value).filter(item => typeof item.role === "string" && SPEAKERS.has(item.role.toLowerCase()));
  return rows(items.length ? items.map(item => message(roleOf(item.role), item)) : [message(role, { content: value })]);
}

const roleOf = (value: unknown) => { const role = String(value).toLowerCase(); return ROLES[role] ?? role; };

export const ADK_REQUEST = "gcp.vertex.agent.llm_request";
export const ADK_RESPONSE = "gcp.vertex.agent.llm_response";

/** Google ADK stores the Gemini request and response. It writes "{}" for both when it is told not to record content. */
function adkConversation(attrs: Row): Conversation {
  const request = row(decode(attrs[ADK_REQUEST])), response = row(decode(attrs[ADK_RESPONSE]));
  const contents = (value: unknown) => rows(rows(Array.isArray(value) ? value : [value]).map(content => message(roleOf(content.role ?? "user"), content)));
  const system = message("system", { content: row(request?.config)?.system_instruction });
  return { input: [...(system ? [system] : []), ...contents(request?.contents)], output: contents(response?.content).map(item => ({ ...item, role: "assistant" })) };
}

/** Records written by Pydantic AI and Logfire as one attribute, in the shape of the GenAI events. */
export function recordedEvents(value: unknown): SpanEventInput[] {
  return list(value).flatMap(item => typeof item["event.name"] === "string" ? [{ name: item["event.name"], attributes: item }] : []);
}

export function libraryConversation(attrs: Row, given: readonly SpanEventInput[] = []): Conversation {
  if (attrs[ADK_REQUEST] !== undefined || attrs[ADK_RESPONSE] !== undefined) return adkConversation(attrs);
  const events = eventConversation(given);
  return events.input.length || events.output.length ? events : eventConversation(recordedEvents(attrs.events));
}

/** Whether a model call left a request for a tool open, in its messages or in events. Words beside it are no reply yet. */
export function leavesRequestOpen(attributes: Record<string, unknown>, events: readonly SpanEventInput[]): boolean {
  return asksInMessages(attributes["gen_ai.output.messages"]) || asksInMessages(libraryConversation(attributes, events).output);
}

/** The tools a model call asked for, where its reply is not in the GenAI attributes. */
export function libraryRequests(attrs: Record<string, unknown>, events: readonly SpanEventInput[]): Row[] {
  const { output } = libraryConversation(attrs, events);
  return output.flatMap(item => list(item.parts)).filter(item => item?.type === "tool_call");
}
