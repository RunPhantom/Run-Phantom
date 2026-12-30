import { eventFinishReasons, lastPlaces, libraryRequests, recordedEvents } from "../../spans/adapters/library-messages";
import { parseJsonOrRaw } from "../../spans/adapters/helpers";

/** One thing a model was shown or produced. The order is the order of the conversation. */
export type ConversationPart =
  | { type: "text"; role: string; text: string }
  | { type: "request"; key: string; name: string | null; args: unknown }
  | { type: "result"; key: string | null; name: string | null; value: unknown; failed: boolean };

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const text = (...values: unknown[]): string | null => values.find((value): value is string => typeof value === "string" && value.length > 0) ?? null;

const INDEXED = ["gen_ai.prompt", "gen_ai.completion", "llm.input_messages", "llm.output_messages", "llm.request.functions", "llm.tools"] as const;
type IndexedGroup = typeof INDEXED[number];
const MAX_INDEX = 2000;
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

/** Some exporters write a list as `llm.input_messages.0.message.role`. This puts the list back together. */
export function expandIndexed(attributes: Fields): Map<IndexedGroup, unknown[]> {
  const groups = new Map<IndexedGroup, unknown[]>();
  for (const [key, value] of Object.entries(attributes)) {
    const group = INDEXED.find(prefix => key.startsWith(prefix) && key[prefix.length] === ".");
    if (!group) continue;
    const path = key.slice(group.length + 1).split(".");
    if (!/^\d+$/.test(path[0]) || path.some(part => UNSAFE.has(part) || /^\d+$/.test(part) && Number(part) > MAX_INDEX)) continue;
    let target: Fields | unknown[] = groups.get(group) ?? [];
    groups.set(group, target as unknown[]);
    path.forEach((part, index) => {
      const owner = target as Fields;
      if (index === path.length - 1) { if (!isObject(owner[part]) && !Array.isArray(owner[part])) owner[part] = value; return; }
      if (!owner[part] || typeof owner[part] !== "object") owner[part] = /^\d+$/.test(path[index + 1]) ? [] : {};
      target = owner[part] as Fields;
    });
  }
  for (const [group, list] of groups) groups.set(group, list.filter(item => item !== undefined));
  return groups;
}

const REQUEST_BLOCK = /^(?:tool[-_](?:call|use)|(?:function|custom_tool)_call)$/;
const RESULT_BLOCK = /^(?:tool[-_]result|tool_call_response|(?:function|custom_tool)_call_output)$/;

/** The answer itself, without the wrapping of an SDK. */
export function unwrapResult(value: unknown): unknown {
  if (typeof value === "string") { const parsed = parseJsonOrRaw(value); return typeof parsed === "string" ? parsed : unwrapResult(parsed); }
  if (isObject(value) && Array.isArray(value.content) && Object.keys(value).every(key => ["content", "isError", "is_error", "structuredContent", "_meta", "meta"].includes(key))) return unwrapResult(value.content);
  // The AI SDK tags its results, and MCP and Anthropic return text blocks.
  if (isObject(value) && (value.type === "json" || value.type === "text" || value.type === "error-text" || value.type === "error-json") && Object.hasOwn(value, "value")) return unwrapResult(value.value);
  if (Array.isArray(value) && value.length && value.every(item => isObject(item) && item.type === "text" && typeof item.text === "string")) {
    return parseJsonOrRaw(value.map(item => (item as { text: string }).text).join("\n"));
  }
  return value;
}

type Raw = { type: "text"; role: string; text: string } | { type: "request"; id: string | null; name: string | null; args: unknown } | { type: "result"; id: string | null; name: string | null; value: unknown; failed: boolean };

function readRequest(value: unknown): Raw {
  const outer = isObject(value) ? value : {}, call = isObject(outer.tool_call) ? outer.tool_call : outer;
  const definition = isObject(call.function) ? call.function : {};
  const args = definition.arguments ?? call.arguments ?? call.args ?? call.input ?? null;
  return { type: "request", id: text(call.call_id, call.id, call.toolCallId, call.tool_call_id), name: text(definition.name, call.name, call.toolName, call.tool_name),
    args: typeof args === "string" ? parseJsonOrRaw(args) : args };
}
function readBlock(block: unknown, role: string, out: Raw[]): void {
  if (typeof block === "string") { if (block) out.push({ type: "text", role, text: block }); return; }
  if (!isObject(block)) return;
  if (isObject(block.message_content)) { readBlock(block.message_content, role, out); return; }
  const type = typeof block.type === "string" ? block.type : "";
  if (REQUEST_BLOCK.test(type)) out.push(readRequest(block));
  else if (RESULT_BLOCK.test(type)) {
    const value = block.content ?? block.response ?? block.result ?? block.output;
    out.push({ type: "result", id: text(block.tool_use_id, block.tool_call_id, block.toolCallId, block.call_id, block.id), name: text(block.name, block.toolName),
      value: unwrapResult(value), failed: block.is_error === true || block.isError === true || isObject(value) && typeof value.type === "string" && value.type.startsWith("error-") });
  } else if (isObject(block.functionCall ?? block.function_call)) out.push(readRequest(block.functionCall ?? block.function_call));
  else if (isObject(block.functionResponse ?? block.function_response)) {
    const answer = (block.functionResponse ?? block.function_response) as Fields;
    out.push({ type: "result", id: text(answer.id), name: text(answer.name), value: unwrapResult(answer.response), failed: false });
  // `ai.response.toolCalls` lists requests without saying that they are.
  } else if (!type && text(block.toolName) && (text(block.toolCallId) || block.args !== undefined || block.input !== undefined)) out.push(readRequest(block));
  else {
    const content = text(block.text, block.content);
    if (content) out.push({ type: "text", role, text: content });
  }
}
function readMessage(value: unknown, fallbackRole: string, out: Raw[]): void {
  if (!isObject(value)) return;
  // A Gemini candidate keeps its message under `content`.
  const message = isObject(value.message) ? value.message : isObject(value.content) && Array.isArray(value.content.parts) ? value.content : value;
  if (typeof message.type === "string" && (REQUEST_BLOCK.test(message.type) || RESULT_BLOCK.test(message.type))) { readBlock(message, fallbackRole, out); return; }
  if (!message.role && text(message.toolName) && (text(message.toolCallId) || message.args !== undefined || message.input !== undefined)) { readBlock(message, fallbackRole, out); return; }
  const role = text(message.role) === "model" ? "assistant" : text(message.role) ?? fallbackRole;
  let content = message.parts ?? message.contents ?? message.content;
  if (typeof content === "string" && /^\s*\[\s*\{/.test(content)) {
    const parsed = parseJsonOrRaw(content);
    if (Array.isArray(parsed) && parsed.every(item => isObject(item) && typeof item.type === "string")) content = parsed;
  }
  const blocks = Array.isArray(content) ? content : content === undefined || content === null ? [] : [content];
  if (role === "tool" || role === "function") {
    if (blocks.some(block => isObject(block) && (RESULT_BLOCK.test(String(block.type)) || isObject(block.functionResponse ?? block.function_response)))) for (const block of blocks) readBlock(block, role, out);
    else out.push({ type: "result", id: text(message.tool_call_id, message.toolCallId), name: text(message.name), value: unwrapResult(content), failed: message.is_error === true || message.isError === true });
    return;
  }
  for (const block of blocks) readBlock(block, role, out);
  const calls = message.tool_calls ?? message.toolCalls;
  if (Array.isArray(calls)) out.push(...calls.map(readRequest));
  if (isObject(message.function_call) && text(message.function_call.name)) out.push(readRequest(message.function_call));
}
function readMessages(source: unknown, fallbackRole: string): Raw[] {
  const out: Raw[] = [];
  const value = typeof source === "string" ? parseJsonOrRaw(source) : source;
  if (typeof value === "string") return value.trim() ? [{ type: "text", role: fallbackRole, text: value }] : out;
  const nested = isObject(value) ? value.messages ?? value.items ?? value.contents ?? value.candidates ?? value.input ?? value.choices ?? value.output : undefined;
  if (isObject(value) && !Array.isArray(nested) && typeof value.prompt === "string" && value.prompt) return [...typeof value.system === "string" && value.system ? [{ type: "text" as const, role: "system", text: value.system }] : [], { type: "text", role: "user", text: value.prompt }];
  const list = Array.isArray(value) ? value : Array.isArray(nested) ? nested : [value];
  for (const item of list) {
    if (typeof item === "string") { if (item.trim()) out.push({ type: "text", role: fallbackRole, text: item }); } else readMessage(item, fallbackRole, out);
  }
  if (isObject(value) && typeof value.system === "string" && value.system) out.unshift({ type: "text", role: "system", text: value.system });
  return out;
}

/** Providers may leave the ID out or use it again in a later turn, so its place in the conversation is part of the key. */
export class CallKeys {
  private readonly uses = new Map<string, number>();
  private readonly open: Array<{ key: string; id: string | null; name: string | null }> = [];
  apply(parts: readonly Raw[]): ConversationPart[] {
    return parts.map((part): ConversationPart => {
      if (part.type === "text") return part;
      if (part.type === "request") {
        const base = part.id ?? `unnamed:${part.name ?? ""}`, use = (this.uses.get(base) ?? 0) + 1;
        this.uses.set(base, use);
        const key = `${base}#${use}`;
        this.open.push({ key, id: part.id, name: part.name });
        return { type: "request", key, name: part.name, args: part.args };
      }
      let at = part.id === null ? -1 : this.open.findIndex(call => call.id === part.id);
      if (at < 0) at = this.open.findIndex(call => (call.id === null || part.id === null) && (part.name === null || call.name === part.name));
      const [call] = at < 0 ? [] : this.open.splice(at, 1);
      return { type: "result", key: call?.key ?? null, name: call?.name ?? part.name, value: part.value, failed: part.failed };
    });
  }
}

const INPUT_KEYS = ["gen_ai.input.messages", "ai.prompt.messages", "ai.prompt", "lk.chat_ctx", "traceloop.entity.input", "input.value", "runphantom.input"];
const OUTPUT_KEYS = ["gen_ai.output.messages", "ai.response.toolCalls", "lk.response.function_calls", "traceloop.entity.output", "output.value", "runphantom.output"];
const TOOL_KEYS = ["gen_ai.tool.definitions", "gen_ai.request.tools", "ai.prompt.tools", "lk.function_tools", "llm.request.tools"];
const FINISH_KEY = /(?:^|[._])(?:finish_?reasons?|(?:stop|done|completion)_?reason)$/i;
/** Python writes an enum with its class, as in `FinishReason.MAX_TOKENS`, and Vertex AI repeats it in the value: `FINISH_REASON_MAX_TOKENS`. */
const bare = (reason: string) => reason.replace(/^[\s['"]+|[\s\]'"]+$/g, "").toLowerCase().replace(/^.*\bfinish_?reason[._:](?!unspecified)/, "");

export interface ToolDefinition { name: string; description: string | null }
export interface Exchange {
  /** Everything the model was shown, or null when it was not recorded in a form this can read. */
  input: ConversationPart[] | null;
  output: ConversationPart[];
  tools: ToolDefinition[];
  /** Lower case, as reported by the provider or SDK. */
  finish: string[];
  /** False when the call has no recorded output at all, which is not the same as an empty one. */
  outputRecorded: boolean;
}

/** Some exporters write the number that Gemini uses for a reason. A number that says nothing is wrong, or that is not known, must not stand before a reason in the response. */
const GEMINI_REASONS: Readonly<Record<number, string>> = { 2: "max_tokens", 3: "safety", 4: "recitation", 6: "blocklist", 7: "prohibited_content", 8: "spii", 9: "malformed_function_call" };
/** Some servers give the number of the token that ended the text. */
const isTokenNumber = (key: string, value: unknown) => /stop_?reason/i.test(key) && /^\s*\d+\s*$/.test(String(value));
function collectReasons(value: unknown, found: string[], depth = 0): void {
  if (depth > 6) return;
  const parsed = typeof value === "string" && /^\s*[[{]/.test(value) ? parseJsonOrRaw(value) : value;
  if (typeof parsed === "number" || typeof parsed === "string" && /^\s*\d+\s*$/.test(parsed)) { const known = GEMINI_REASONS[Number(parsed)]; if (known) found.push(known); }
  else if (typeof parsed === "string") { if (bare(parsed)) found.push(bare(parsed)); }
  else if (Array.isArray(parsed)) for (const item of parsed) collectReasons(item, found, depth + 1);
  else if (isObject(parsed) && typeof parsed.unified === "string") collectReasons(parsed.unified, found, depth + 1);
}
/** Where a provider or a framework keeps the parts of a response. What the model wrote stands in none of them, so its own JSON is never read as a reason. */
const PARTS = ["choices", "candidates", "generations", "messages", "message", "output", "response", "kwargs", "response_metadata", "generation_info", "additional_kwargs", "llm_output", "raw"], USAGE = ["usage", "usage_metadata", "usageMetadata"];
const isResponse = (value: Fields) => value.object === "response" || isObject(value.incomplete_details) || Array.isArray(value.output) && value.output.some(item => isObject(item) && typeof item.type === "string");
/** Finds the reasons inside a whole response, such as `choices[0].finish_reason`. `part` is false for text that may be the answer itself. */
function nestedFinish(value: unknown, found: string[], part = false, depth = 0): void {
  const parsed = depth === 0 && typeof value === "string" ? parseJsonOrRaw(value) : value;
  if (depth > 12 || !parsed || typeof parsed !== "object") return;
  if (Array.isArray(parsed)) {
    // The conversation before the last message was finished by later calls.
    const turns = parsed.length > 1 && parsed.every(item => isObject(item) && (typeof item.role === "string" || ["human", "ai", "tool", "system"].includes(String(item.type)))) && parsed.some(item => (item as Fields).role !== "assistant" && (item as Fields).type !== "ai");
    for (const item of turns ? parsed.slice(-1) : parsed) nestedFinish(item, found, part, depth + 1);
    return;
  }
  const fields = parsed as Fields, response = isResponse(fields);
  if (response && isObject(fields.incomplete_details)) collectReasons(fields.incomplete_details.reason, found);
  if (response && (fields.status === "incomplete" && !isObject(fields.incomplete_details) || ["failed", "cancelled", "in_progress", "queued"].includes(String(fields.status)))) found.push(fields.status as string);
  // Gemini answers a refused prompt without any candidate.
  const feedback = fields.prompt_feedback ?? fields.promptFeedback;
  if (isObject(feedback) && text(feedback.block_reason, feedback.blockReason)) found.push("safety");
  // Anthropic, Ollama and OpenTelemetry put the reason beside the message, Gemini beside its content, Bedrock beside its output and most SDKs beside the usage.
  const { content, output, message } = fields, holds = part || typeof fields.role === "string" || isObject(message) || fields.done === true || isObject(content) && (Array.isArray(content.parts) || typeof content.role === "string")
    || isObject(output) && isObject(output.message) || typeof fields.generation === "string" && Object.hasOwn(fields, "prompt_token_count") || USAGE.some(key => isObject(fields[key]));
  if (holds) for (const [key, item] of Object.entries(fields)) if (FINISH_KEY.test(key) && !isTokenNumber(key, item)) collectReasons(item, found);
  // Titan on Bedrock.
  if (Array.isArray(fields.results)) for (const item of fields.results) if (isObject(item) && typeof item.outputText === "string") collectReasons(item.completionReason, found);
  for (const key of PARTS) if (fields[key] && typeof fields[key] === "object") nestedFinish(fields[key], found, true, depth + 1);
}
/** The reasons that the attributes of a step state directly. */
export function finishReasons(attributes: Fields): string[] {
  const found: string[] = [];
  for (const [key, value] of Object.entries(attributes)) if (FINISH_KEY.test(key) && !isTokenNumber(key, value)) collectReasons(value, found);
  return lastPlaces(found);
}
const ADK_RESPONSE = "gcp.vertex.agent.llm_response";
/** Google ADK records the response on a step of its own around the model call. */
export const holdsAdkResponse = (attributes: Fields | null): boolean => typeof attributes?.[ADK_RESPONSE] === "string";
/** What the events of a step say. Some SDKs record the response only there. */
function eventReasons(events: ReadonlyArray<{ name: string; attributes: Fields }>, found: string[]): void {
  for (const { name, attributes } of events) if (/choice|completion|output|content|assistant/.test(name)) {
    found.push(...finishReasons(attributes));
    for (const value of Object.values(attributes)) if (typeof value === "string" && /^\s*[[{]/.test(value)) nestedFinish(value, found);
  }
}
/** The reason in the last message that an agent step states. Earlier messages had reasons of their own. */
export function lastMessageReasons(attributes: Fields): string[] {
  const stated = attributes["gen_ai.output.messages"], messages = typeof stated === "string" ? parseJsonOrRaw(stated) : null, last = Array.isArray(messages) ? messages.at(-1) : null, found: string[] = [];
  if (isObject(last)) for (const [key, value] of Object.entries(last)) if (FINISH_KEY.test(key)) collectReasons(value, found);
  return found;
}
/** Every reason that a model call gives for its end. What its attributes state directly comes before anything found inside the recorded response. */
export function readFinish(attributes: Fields, output: string | null, events: ReadonlyArray<{ name: string; attributes: Fields }> = [], indexed = expandIndexed(attributes)): string[] {
  const found = finishReasons(attributes);
  eventReasons(events, found);
  const adk = attributes[ADK_RESPONSE], response = typeof adk === "string" ? parseJsonOrRaw(adk) : null;
  if (isObject(response)) {
    nestedFinish(response, found, true);
    const code = text(response.error_code, response.errorCode);
    if (code) found.push(/^stop$/i.test(code) ? "stop" : /safety|block|prohibited|recitation|spii|filter/i.test(code) ? "safety" : /^max_?tokens$/i.test(code) ? "max_tokens" : "error");
  }
  if (found.length) return [...new Set(found)];
  for (const source of [...["gen_ai.output.messages", "output.value", "traceloop.entity.output", "events"].map(key => attributes[key]), output]) nestedFinish(source, found);
  for (const list of [indexed.get("gen_ai.completion"), indexed.get("llm.output_messages")]) if (list) nestedFinish(list, found, true);
  // Pydantic AI and Logfire write the events of a call to one attribute.
  if (attributes.events !== undefined) collectReasons(eventFinishReasons(recordedEvents(attributes.events)), found);
  return [...new Set(found)];
}
/** Everything a model call was shown, in one text. Empty when it was not recorded. */
export const readShown = (attributes: Fields, input: string | null): string => JSON.stringify(readExchange(attributes, { input, output: null }).input ?? "");
/** The text that a model call wrote, whichever attribute holds it, and whether it asked for a tool. */
export function readReply(attributes: Fields, output: string | null): { text: string; asks: boolean; /** The names of the tools it asked for. */ tools: string[] } {
  // The input repeats the whole conversation in every call, and it is not needed here.
  const own = Object.fromEntries(Object.entries(attributes).filter(([key]) => !INPUT_KEYS.includes(key) && !TOOL_KEYS.includes(key) && !/^(?:gen_ai\.prompt|llm\.input_messages|llm\.tools|llm\.request\.functions)\./.test(key)));
  const parts = readExchange(own, { input: null, output }).output;
  return { text: parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n"), asks: parts.some(part => part.type === "request"), tools: parts.flatMap(part => part.type === "request" && part.name ? [part.name] : []) };
}
/** Every call that a model call asked for, with the arguments that the model wrote. One call can be listed by several attributes. */
export function readRequests(attributes: Fields, output: string | null, events: Parameters<typeof libraryRequests>[1]): Array<{ id: string | null; name: string; args: unknown }> {
  const indexed = expandIndexed(attributes);
  return [...OUTPUT_KEYS.map(key => attributes[key]), indexed.get("gen_ai.completion"), indexed.get("llm.output_messages"), output, libraryRequests(attributes, events)]
    .flatMap(source => source === undefined || source === null ? [] : readMessages(source, "assistant"))
    .flatMap(part => part.type === "request" && part.name !== null && part.args !== null && part.args !== "" ? [{ id: part.id, name: part.name, args: part.args }] : []);
}
/** Libraries name the schema of a tool differently. The AI SDK puts it one level deeper. */
function inputSchema(tool: Fields): unknown {
  const own = [tool.parameters, tool.inputSchema, tool.input_schema, tool.parametersJsonSchema, tool.parameters_json_schema].find(value => value !== undefined && value !== null);
  const schema = typeof own === "string" ? parseJsonOrRaw(own) : own;
  return isObject(schema) && isObject(schema.jsonSchema) ? schema.jsonSchema : schema;
}
function definitions(value: unknown, found: Map<string, ToolDefinition & { schema?: unknown }>, depth = 0, schemas = false): void {
  if (depth > 5) return;
  const parsed = typeof value === "string" ? parseJsonOrRaw(value) : value;
  if (Array.isArray(parsed)) { for (const item of parsed.slice(0, 200)) definitions(item, found, depth + 1, schemas); return; }
  if (!isObject(parsed)) return;
  const schema = parsed.json_schema ?? (isObject(parsed.tool) ? parsed.tool.json_schema : undefined);
  if (schema !== undefined) { definitions(schema, found, depth + 1, schemas); return; }
  if (Array.isArray(parsed.functionDeclarations)) { definitions(parsed.functionDeclarations, found, depth + 1, schemas); return; }
  const inner = isObject(parsed.function) ? parsed.function : parsed, name = text(inner.name);
  if (name && (!found.has(name) || schemas && (found.get(name)!.schema ?? null) === null)) found.set(name, { name, description: text(inner.description), ...(schemas ? { schema: inputSchema(inner) } : {}) });
}
/** The tools that a model call declares together with their input. `seen` skips a list that an earlier call declared in the same words. */
export function declaredInputs(attributes: Fields, seen: Set<string>): Array<{ name: string; schema: unknown }> {
  const indexed = Object.keys(attributes).some(key => /^llm\.(?:request\.functions|tools)\./.test(key)) ? expandIndexed(attributes) : null, found = new Map<string, ToolDefinition & { schema?: unknown }>();
  for (const source of [...TOOL_KEYS.map(key => attributes[key]), indexed?.get("llm.request.functions"), indexed?.get("llm.tools")]) {
    if (source === undefined) continue;
    const words = typeof source === "string" ? source : JSON.stringify(source);
    if (seen.has(words)) continue;
    seen.add(words);
    definitions(source, found, 0, true);
  }
  return [...found.values()].flatMap(({ name, schema }) => schema === undefined || schema === null ? [] : [{ name, schema }]);
}

function toolsOf(attributes: Fields, indexed: ReturnType<typeof expandIndexed>): ToolDefinition[] {
  const tools = new Map<string, ToolDefinition>();
  for (const source of [...TOOL_KEYS.map(key => attributes[key]), indexed.get("llm.request.functions"), indexed.get("llm.tools")]) if (source !== undefined) definitions(source, tools);
  return [...tools.values()];
}
/** The tools that a step lists. A step around the model calls may list them for all of them. */
export const readTools = (attributes: Fields): ToolDefinition[] => toolsOf(attributes, expandIndexed(attributes));

/** Reads one model call. Several attributes can describe it, and the fullest description wins. They are never added up. */
export function readExchange(attributes: Fields, payload: { input: string | null; output: string | null }): Exchange {
  const indexed = expandIndexed(attributes);
  const fullest = (sources: unknown[], role: string) => sources.map(source => source === undefined || source === null ? [] : readMessages(source, role))
    .reduce<Raw[]>((best, next) => next.length > best.length ? next : best, []);
  const input = fullest([...INPUT_KEYS.map(key => attributes[key]), indexed.get("gen_ai.prompt"), indexed.get("llm.input_messages"), payload.input], "user");
  const output = fullest([...OUTPUT_KEYS.map(key => attributes[key]), indexed.get("gen_ai.completion"), indexed.get("llm.output_messages"), payload.output], "assistant");
  const system = attributes["gen_ai.system_instructions"] ?? attributes["ai.prompt.system"];
  if (system !== undefined) input.unshift(...readMessages(system, "system").map(part => part.type === "text" ? { ...part, role: "system" } : part));
  const keys = new CallKeys(), parts = keys.apply(input);
  // A system prompt alone does not show what the model was asked.
  return { input: parts.some(part => part.type !== "text" || part.role !== "system") ? parts : null, output: keys.apply(output), tools: toolsOf(attributes, indexed), finish: readFinish(attributes, payload.output, [], indexed),
    outputRecorded: payload.output !== null || OUTPUT_KEYS.some(key => Object.hasOwn(attributes, key)) || indexed.has("gen_ai.completion") || indexed.has("llm.output_messages") };
}
