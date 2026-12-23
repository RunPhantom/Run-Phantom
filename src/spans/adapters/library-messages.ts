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

/** One part of a message in the GenAI shape. The keys tell the source apart: Gemini, Bedrock and Anthropic use different ones. */
function part(value: unknown): Row {
  if (typeof value === "string") return { type: "text", content: value };
  const item = row(value);
  if (!item) return { type: "text", content: JSON.stringify(value) ?? "" };
  const geminiCall = row(item.functionCall ?? item.function_call), geminiResult = row(item.functionResponse ?? item.function_response);
  if (geminiCall) return { type: "tool_call", id: geminiCall.id, name: geminiCall.name, arguments: geminiCall.args };
  if (geminiResult) return { type: "tool_call_response", id: geminiResult.id, response: geminiResult.response };
  const bedrockCall = row(item.toolUse), bedrockResult = row(item.toolResult);
  if (bedrockCall) return { type: "tool_call", id: bedrockCall.toolUseId, name: bedrockCall.name, arguments: bedrockCall.input };
  if (bedrockResult) return { type: "tool_call_response", id: bedrockResult.toolUseId, response: textOf(bedrockResult.content) };
  if (item.type === undefined && typeof item.text === "string") return { type: item.thought === true ? "reasoning" : "text", content: item.text };
  return item;
}

/** Bedrock wraps the result of a tool in a list of blocks. A list of texts is their text, anything else stays as it is. */
function textOf(blocks: unknown): unknown {
  const texts = Array.isArray(blocks) ? blocks.map(block => row(block)?.text) : [];
  return texts.length && texts.every(text => typeof text === "string") ? texts.join("\n") : blocks;
}

function parts(content: unknown): Row[] {
  const value = decode(content);
  if (!present(value)) return [];
  if (Array.isArray(value)) return value.map(part);
  // Text that happens to be JSON, such as "42" or an object the user typed, is still what was said.
  const item = row(value);
  return [item && ["text", "type", "functionCall", "function_call", "toolUse", "toolResult"].some(key => key in item) ? part(item)
    : { type: "text", content: typeof content === "string" ? content : JSON.stringify(content) }];
}

function toolCalls(value: unknown): Row[] {
  const calls = decode(value);
  return Array.isArray(calls) ? calls.flatMap(call => {
    const item = row(call), target = row(item?.function) ?? item;
    return item && target && typeof target.name === "string" ? [{ type: "tool_call", id: item.id, name: target.name, arguments: decode(target.arguments) }] : [];
  }) : [];
}

function message(role: string, source: Row): Row | null {
  const body = row(decode(source.message)) ?? null;
  const wrapped = body && ["content", "parts", "tool_calls", "role"].some(key => key in body) ? body : null;
  const from = wrapped ?? source;
  const content = wrapped ? from.parts ?? from.content : source.parts ?? source.content ?? source.message;
  const all = [...parts(content), ...toolCalls(from.tool_calls ?? source.tool_calls)];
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
      found.input.push(...list(attributes["gen_ai.input.messages"]));
      found.output.push(...list(attributes["gen_ai.output.messages"]));
    }
  }
  return found;
}

const rows = (items: readonly unknown[]): Row[] => items.map(row).filter((item): item is Row => item !== null);
export const list = (value: unknown): Row[] => { const items = decode(value); return Array.isArray(items) ? rows(items) : []; };

/** A message list, or the text alone. */
function plain(value: unknown, role: string): Row[] {
  const items = list(value).filter(item => typeof item.role === "string");
  return rows(items.length ? items.map(item => message(roleOf(item.role), item)) : [message(role, { content: value })]);
}

const roleOf = (value: unknown) => { const role = String(value).toLowerCase(); return ROLES[role] ?? role; };

export const ADK_REQUEST = "gcp.vertex.agent.llm_request";
const ADK_RESPONSE = "gcp.vertex.agent.llm_response";

/** Google ADK stores the Gemini request and response. It writes "{}" for both when it is told not to record content. */
function adkConversation(attrs: Row): Conversation {
  const request = row(decode(attrs[ADK_REQUEST])), response = row(decode(attrs[ADK_RESPONSE]));
  const contents = (value: unknown) => rows(rows(Array.isArray(value) ? value : [value]).map(content => message(roleOf(content.role ?? "user"), content)));
  const system = message("system", { content: row(request?.config)?.system_instruction });
  return { input: [...(system ? [system] : []), ...contents(request?.contents)], output: contents(response?.content).map(item => ({ ...item, role: "assistant" })) };
}

/** Records written by Pydantic AI and Logfire as one attribute, in the shape of the GenAI events. */
function recordedEvents(value: unknown): SpanEventInput[] {
  return list(value).flatMap(item => typeof item["event.name"] === "string" ? [{ name: item["event.name"], attributes: item }] : []);
}

export function libraryConversation(attrs: Row, given: readonly SpanEventInput[] = []): Conversation {
  if (attrs[ADK_REQUEST] !== undefined || attrs[ADK_RESPONSE] !== undefined) return adkConversation(attrs);
  const events = eventConversation(given);
  return events.input.length || events.output.length ? events : eventConversation(recordedEvents(attrs.events));
}

/** The tools a model call asked for, where its reply is not in the GenAI attributes. */
export function libraryRequests(attrs: Record<string, unknown>, events: readonly SpanEventInput[]): Row[] {
  const { output } = libraryConversation(attrs, events);
  return output.flatMap(item => list(item.parts)).filter(item => item?.type === "tool_call");
}
