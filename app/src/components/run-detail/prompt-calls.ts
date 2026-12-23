import type { ModelCall, PromptMessage } from "../../../../src/evaluations/prompt-fill";
import { normalizeUsage, validTokenCount } from "../../../../src/pricing/usage";
import type { Span } from "../../utils/types";
import { parseSpanAttributes } from "../../utils/span-evidence";
import { isLlmSpan, traceKind } from "./trace-model";

type Row = Record<string, unknown>;

const record = (value: unknown): Row | null => value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
const parsed = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
};
const list = (value: unknown): unknown[] | null => { const found = parsed(value); return Array.isArray(found) ? found : null; };
const named = (...values: unknown[]): string | undefined => values.find((value): value is string => typeof value === "string" && value !== "");

/** `prefix.0.role`, `prefix.0.content`, … as one row per index. */
function indexed(attributes: Row, prefix: string): Row[] {
  const rows = new Map<number, Row>();
  for (const [key, value] of Object.entries(attributes)) {
    const match = key.startsWith(prefix) && /^(\d+)\.(.+)$/.exec(key.slice(prefix.length));
    if (match) rows.set(Number(match[1]), { ...rows.get(Number(match[1])), [match[2]!]: value });
  }
  return [...rows].sort(([a], [b]) => a - b).map(([, row]) => row);
}

/** Some libraries drop attributes past a limit. Positions that are missing, here or inside a message, show that text was lost. */
function hasGaps(attributes: Row, prefix: string): boolean {
  const lists = new Map<string, Set<number>>();
  for (const key of Object.keys(attributes)) if (key.startsWith(prefix)) {
    const parts = key.split(".");
    parts.forEach((part, at) => { if (/^\d+$/.test(part)) { const list = parts.slice(0, at).join("."); lists.set(list, (lists.get(list) ?? new Set()).add(Number(part))); } });
  }
  return [...lists.values()].some(positions => Math.max(...positions) !== positions.size - 1);
}

/** No rows mean that nothing was recorded, which is not the same as an empty message. */
const someOf = <T,>(rows: T[]): T[] | undefined => rows.length ? rows : undefined;

/** The start of a list or object in JSON. "[Image] describe this" is text. */
const BROKEN_JSON = /^\s*(?:\[\s*[[{"]|\{\s*")/;
/** The exporter counts the attributes that it left out, for example past the limit for one span. */
function hasDropped(span: Span): boolean {
  const evidence = (span as { otlp_evidence?: unknown }).otlp_evidence, count = record(parsed(evidence))?.droppedAttributesCount;
  return typeof count === "number" && count > 0;
}

/** How the run detail ends an attribute that it shortened. The whole text is at GET /api/spans/:id. */
const SHORTENED = /\u2026 \[[^\]]* chars; read with get_span_payload\]$/;
export const isShortened = (span: Pick<Span, "attributes">) => !!span.attributes?.includes("chars; read with get_span_payload]");

interface Captured { messages: unknown[]; instructions?: unknown; tools?: unknown; shortened: boolean; /** One attribute per message, so attributes that were dropped can be messages. */ indexed?: true }

/**
 * What is left of JSON that was cut short, with the open text and lists closed. A piece that cannot be closed is left out.
 * Undefined when nothing can be read.
 */
function repaired(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\[TRUNCATED\]$/, "");
  if (!/^\s*[[{]/.test(text)) return undefined;
  const open: string[] = [];
  let inText = false, escaped = false, whole: string | undefined;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (escaped) escaped = false;
    else if (inText) { if (char === "\\") escaped = true; else if (char === '"') inText = false; }
    else if (char === '"') inText = true;
    else if (char === "[" || char === "{") open.push(char === "[" ? "]" : "}");
    else if (char === "]" || char === "}") { open.pop(); whole = undefined; if (open.length) whole = String(at + 1) + ":" + [...open].reverse().join(""); }
  }
  const closing = [...open].reverse().join("");
  const closed = parsed((inText ? `${text.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "")}[TRUNCATED]"` : text) + closing);
  if (closed !== undefined || whole === undefined) return closed;
  const [end, rest] = whole.split(":");
  return parsed(text.slice(0, Number(end)) + rest);
}

const isBroken = (value: unknown): value is string => typeof value === "string" && BROKEN_JSON.test(value) && parsed(value) === undefined;
/** Instructions and tool definitions that are stored as JSON. */
const STORED_JSON = /^(?:gen_ai\.(?:system_instructions|tool\.definitions|request\.tools)$|ai\.prompt\.(?:tools|system)$|llm\.(?:tools|request\.functions)\.\d+\.)/;

/** A limit on the length of an attribute cuts it without a mark. JSON that does not parse any more shows it. */
function captured(source: Row, span: Span): Captured | null {
  let lost = false;
  const mark = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mark);
    if (typeof value === "string" && SHORTENED.test(value)) { lost = true; return value; }
    if (!isBroken(value)) return value;
    lost = true;
    return `${value.replace(/\[TRUNCATED\]$/, "")}[TRUNCATED]`;
  };
  const prompt = readPrompt(Object.fromEntries(Object.entries(source).map(([key, value]) => [key, STORED_JSON.test(key) ? mark(value) : value])), span);
  return prompt && lost ? { ...prompt, shortened: true } : prompt;
}

/** The prompt as the instrumentation wrote it. The normalized view leaves out parts that this has to count. */
function readPrompt(source: Row, span: Span, repair = false): Captured | null {
  const read = (value: unknown) => parsed(value) ?? (repair ? repaired(value) : undefined);
  const listOf = (value: unknown) => { const found = read(value); return Array.isArray(found) ? found : null; };
  const cut = new Set<string>();
  const attributes = Object.fromEntries(Object.entries(source).map(([key, value]) => {
    if (typeof value !== "string" || !SHORTENED.test(value)) return [key, value];
    cut.add(key);
    return [key, value.replace(SHORTENED, "[TRUNCATED]")];
  }));
  const isCut = (prefix: string) => [...cut].some(key => key.startsWith(prefix));
  const instructions = parsed(attributes["gen_ai.system_instructions"]) ?? repaired(attributes["gen_ai.system_instructions"]) ?? attributes["gen_ai.system_instructions"] ?? attributes["ai.prompt.system"];
  const functions = indexed(attributes, "llm.request.functions.").map(row => ({ ...row, parameters: parsed(row.parameters) ?? row.parameters }));
  const indexedTools = [...indexed(attributes, "llm.tools.").map(row => parsed(row["tool.json_schema"]) ?? row["tool.json_schema"]), ...functions];
  const tools = attributes["gen_ai.tool.definitions"] ?? attributes["gen_ai.request.tools"] ?? attributes["ai.prompt.tools"] ?? (indexedTools.length ? indexedTools : undefined);
  const genAi = listOf(attributes["gen_ai.input.messages"]);
  if (genAi) return { messages: genAi, instructions, tools, shortened: false };
  const inference = indexed(attributes, "llm.input_messages.");
  if (inference.length) return { indexed: true, instructions, tools, shortened: isCut("llm.input_messages.") || hasGaps(attributes, "llm.input_messages.") || inference.some(row => row["message.role"] === undefined), messages: inference.map(row => ({
    role: row["message.role"], tool_call_id: row["message.tool_call_id"], name: row["message.name"],
    content: row["message.content"] ?? someOf(indexed(row, "message.contents.").map(part => ({ type: part["message_content.type"], text: part["message_content.text"] }))),
    tool_calls: someOf(indexed(row, "message.tool_calls.").map(call => ({ id: call["tool_call.id"], name: call["tool_call.function.name"], arguments: call["tool_call.function.arguments"] }))),
  })) };
  const legacy = indexed(attributes, "gen_ai.prompt.");
  if (legacy.length) return { indexed: true, instructions, tools, shortened: isCut("gen_ai.prompt.") || hasGaps(attributes, "gen_ai.prompt.") || legacy.some(row => row.role === undefined || isBroken(row.content) && blocksOf(row) !== null), messages: legacy.map(row => ({ ...row, content: blocksOf(row) ?? row.content, tool_calls: someOf(indexed(row, "tool_calls.")) })) };
  const aiSdk = listOf(attributes["ai.prompt.messages"]);
  if (aiSdk) return { messages: aiSdk, instructions, tools, shortened: false };
  for (const candidate of [attributes["ai.prompt"], attributes["lk.chat_ctx"], span.input_payload, attributes["traceloop.entity.input"], attributes["input.value"]]) {
    const value = read(candidate), body = record(value);
    if (Array.isArray(value) && value.some(item => record(item)?.role !== undefined)) return { messages: value, instructions, tools, shortened: false };
    if (!body) continue;
    const plain = typeof body.prompt === "string" ? body.prompt : typeof body.input === "string" ? body.input : null;
    const messages = [body.messages, body.contents, body.items, body.input].find(Array.isArray) as unknown[] | undefined ?? (plain === null ? null : [{ role: "user", content: plain }]);
    if (messages) return { messages, instructions: body.system ?? body.instructions ?? body.systemInstruction ?? body.system_instruction ?? instructions, tools: body.tools ?? tools, shortened: false };
  }
  if (repair) return null;
  const rest = readPrompt(source, span, true);
  if (rest) return { ...rest, shortened: true };
  // Some instrumentations record the text alone. A piece of JSON that does not parse was cut short.
  const raw = named(attributes["ai.prompt"]);
  if (raw === undefined && span.normalized?.kind === "llm" && span.normalized.messages.length) return null;
  const text = [raw, attributes["traceloop.entity.input"], attributes["input.value"], span.input_payload]
    .find((candidate): candidate is string => { const found = parsed(candidate); return typeof candidate === "string" && candidate.trim() !== "" && !(found && typeof found === "object"); });
  if (text === undefined) return null;
  const value = parsed(text);
  return { messages: [{ role: "user", content: typeof value === "string" ? value : text }], instructions, tools, shortened: text.endsWith("[TRUNCATED]") || BROKEN_JSON.test(text) };
}

const ROLES: Record<string, PromptMessage["role"]> = { system: "system", developer: "developer", assistant: "assistant", model: "assistant", ai: "assistant", tool: "tool", function: "tool", ipython: "tool" };
const TEXT = new Set(["text", "input_text", "output_text", "thinking", "reasoning"]), CALL = new Set(["tool_call", "tool-call", "tool_use", "function_call"]);
const RESULT = new Set(["tool_call_response", "tool-result", "tool_result", "function_call_output"]), FILE = new Set(["image", "image_url", "input_image", "file", "input_file", "document", "audio", "input_audio", "video", "blob", "uri",
  "media", "image-data", "image-url", "image-file-id", "file-data", "file-url", "file-id"]);
const FILE_KEYS = ["source", "data", "content", "image", "image_url", "input_audio", "file", "file_id", "fileId", "file_data", "url", "uri", "mimeType", "mime_type", "mediaType", "media_type"];
const typeOf = (row: Row | null) => typeof row?.type === "string" ? row.type : "";
/** A record such as { type: "file", name: "a.txt" } is data, not an attached file. */
const isFile = (row: Row | null) => FILE.has(typeOf(row)) && FILE_KEYS.some(key => row![key] !== undefined);
const isText = (row: Row | null) => TEXT.has(typeOf(row)) && typeof (row!.text ?? row!.content ?? row!.thinking) === "string";

/** Content blocks that were stored as text. Any other JSON is the text itself, above all in the result of a tool. */
function typedBlocks(content: unknown, fromTool: boolean): unknown[] | null {
  const value = parsed(content), blocks = (Array.isArray(value) ? value : [value]).map(record);
  if (!blocks.length) return null;
  const known = fromTool ? blocks.every(block => RESULT.has(typeOf(block))) || blocks.every(isText) : blocks.every(block => RESULT.has(typeOf(block)) || CALL.has(typeOf(block)) || isText(block) || isFile(block));
  return known ? blocks : null;
}
const blocksOf = ({ content, role }: Row) => typedBlocks(isBroken(content) ? repaired(content) : content, role === "tool");
/** AI SDK results come as { type, value }, and only the value is sent. */
const WRAPPED = new Set(["text", "json", "error-text", "error-json", "content"]);

class Reader {
  readonly messages: PromptMessage[] = [];
  complete = true;
  readonly #tools = new Map<string, string>();

  /** Text of a value that may hold blocks. Anything it cannot read makes the prompt incomplete. */
  #text(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(item => this.#text(item)).filter(Boolean).join("\n");
    const row = record(value);
    const text = row ? named(row.text, row.content, row.thinking) : undefined;
    if (text !== undefined) return text;
    if (Array.isArray(row?.parts)) return this.#text(row.parts);
    if (row && Array.isArray(row.content)) return this.#text(row.content);
    return JSON.stringify(value);
  }
  /** A result is sent whole. Only a list of typed content blocks is reduced to its text, and its images are counted apart. */
  #result(value: unknown): { content: string; otherParts: number } {
    const row = record(value), type = typeof row?.type === "string" ? row.type : "";
    if (row && "value" in row && WRAPPED.has(type)) return type === "content" ? this.#result(row.value) : { content: typeof row.value === "string" ? row.value : JSON.stringify(row.value ?? null), otherParts: 0 };
    const blocks = (Array.isArray(value) ? value : row ? [row] : []).map(record);
    if (blocks.length && blocks.every(block => isFile(block) || isText(block))) {
      const texts = blocks.filter(isText);
      return { content: texts.map(block => named(block!.text, block!.content, block!.thinking) ?? "").filter(Boolean).join("\n"), otherParts: blocks.length - texts.length };
    }
    return { content: value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value), otherParts: 0 };
  }
  #call(row: Row): string {
    const inner = record(row.function) ?? record(row.functionCall) ?? row, name = named(inner.name, row.toolName) ?? "";
    const ids = [row.call_id, row.id, row.toolCallId, inner.id].filter((id): id is string => typeof id === "string" && id !== ""), sent = inner.arguments ?? inner.input ?? inner.args ?? row.input ?? {};
    if (name) for (const id of ids) this.#tools.set(id, name);
    if (isBroken(sent)) { this.complete = false; return JSON.stringify({ name, arguments: `${sent}[TRUNCATED]` }); }
    return JSON.stringify({ name, arguments: parsed(sent) ?? sent });
  }
  #toolResult(id: string | undefined, name: string | undefined, { content, otherParts }: { content: string; otherParts: number }): void {
    const toolName = name ?? (id && this.#tools.get(id));
    this.messages.push({ role: "tool", content, ...(toolName ? { toolName } : {}), ...(otherParts ? { otherParts } : {}) });
  }

  instructions(value: unknown): void {
    const content = this.#text(value);
    if (content) this.messages.push({ role: "system", content });
  }
  add(value: unknown): void {
    const message = record(value);
    if (!message) { this.complete = false; return; }
    // OpenAI Responses and LiveKit put calls and results between the messages, without a role.
    const itemType = message.role === undefined && typeof message.type === "string" ? message.type : "message";
    if (itemType !== "message") {
      if (CALL.has(itemType)) this.messages.push({ role: "assistant", content: this.#call(message) });
      else if (RESULT.has(itemType)) this.#toolResult(named(message.call_id, message.id), named(message.name), this.#result(message.output ?? message.content));
      else this.complete = false;
      return;
    }
    if (message.content === undefined && message.parts === undefined && !Array.isArray(message.tool_calls) && !record(message.function_call)) { this.complete = false; return; }
    const role = ROLES[String(message.role ?? "user").toLowerCase()] ?? "user";
    const parts = Array.isArray(message.parts) ? message.parts : Array.isArray(message.content) ? message.content : null;
    const texts: string[] = [];
    let otherParts = 0, results = 0;
    if (!parts) texts.push(this.#text(message.content));
    for (const part of parts ?? []) {
      if (typeof part === "string") { texts.push(part); continue; }
      const row = record(part), type = typeof row?.type === "string" ? row.type : "", response = record(row?.functionResponse);
      if (!row) this.complete = false;
      else if (response) { results++; this.#toolResult(named(response.id), named(response.name), this.#result(response.response)); }
      else if (CALL.has(type) || record(row.functionCall)) texts.push(this.#call(row));
      else if (RESULT.has(type)) { results++; this.#toolResult(named(row.tool_use_id, row.id, row.toolCallId, row.call_id), named(row.name, row.toolName), this.#result(row.content ?? row.response ?? row.result ?? row.output)); }
      else if (FILE.has(type) || row.inlineData || row.fileData) otherParts++;
      else {
        const text = TEXT.has(type) || !type ? named(row.text, row.content, row.thinking) : undefined;
        // An empty text block holds nothing. Hidden reasoning and unknown kinds hold something that cannot be measured.
        if (text !== undefined) texts.push(text); else if (!(TEXT.has(type) && (row.text === "" || row.content === ""))) this.complete = false;
      }
    }
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) { const row = record(call); if (row) texts.push(this.#call(row)); else this.complete = false; }
    const legacyCall = record(message.function_call);
    if (legacyCall) texts.push(this.#call(legacyCall));
    const content = texts.filter(Boolean).join("\n");
    if (role === "tool" && !results) this.#toolResult(named(message.tool_call_id, message.toolCallId, message.id), named(message.name), { content, otherParts });
    else if (content || otherParts) this.messages.push({ role: role === "tool" ? "user" : role, content, ...(otherParts ? { otherParts } : {}) });
  }
}

function toolDefinitions(value: unknown): string | null {
  const tools = list(value);
  // Shortened definitions are not valid JSON any more, but they were captured.
  if (!tools && typeof value === "string" && value) return value;
  return tools ? tools.length ? JSON.stringify(tools.map(tool => parsed(tool) ?? tool)) : "" : null;
}

/** Names that the cost calculation does not read. */
function cachedByOtherNames(attributes: Row): number | null {
  const counts = new Set(["ai.usage.cachedInputTokens", "gen_ai.usage.cache_read_input_tokens"].flatMap(key => attributes[key] === undefined ? [] : [attributes[key]])), [count] = counts;
  return counts.size === 1 && validTokenCount(count) ? count : null;
}

interface Requests { requests: Span[]; /** The model spans around each request, the nearest first. */ around: Map<string, Span[]>; /** How many requests each of them holds. */ held: Map<string, number> }
function findRequests(spans: readonly Span[]): Requests {
  const byId = new Map(spans.map(span => [span.id, span])), wrappers = new Set<string>(), above = new Map<string, Span[]>();
  // An observed prompt or answer is not a request. A streamed placeholder repeats a call that also has a real span.
  const models = spans.filter(span => isLlmSpan(span) && !["prompt", "assistant"].includes(span.normalized?.capture?.entityKind ?? ""));
  const isPlaceholder = (span: Span) => span.id.startsWith("evt_") || span.span_type === "LLM", hasReal = models.some(span => !isPlaceholder(span));
  const candidates = models.filter(span => !hasReal || !isPlaceholder(span));
  for (const span of candidates) {
    // An SDK wraps its request in a span of its own. Above a tool or an agent, a model call is a request in its own right.
    const seen = new Set([span.id]), own: Span[] = [];
    for (let next = byId.get(span.parent_span_id ?? ""); next && !seen.has(next.id) && !["tool", "agent"].includes(traceKind(next)); next = byId.get(next.parent_span_id ?? "")) { seen.add(next.id); wrappers.add(next.id); if (isLlmSpan(next)) own.push(next); }
    above.set(span.id, own);
  }
  const requests = candidates.filter(span => !wrappers.has(span.id)).sort((a, b) => a.start_time_ms - b.start_time_ms), held = new Map<string, number>();
  for (const { id } of requests) for (const wrapper of above.get(id)!) held.set(wrapper.id, (held.get(wrapper.id) ?? 0) + 1);
  return { requests, around: above, held };
}

/** The spans of real requests to a model, in the order they started. */
export const modelRequests = (spans: readonly Span[]): Span[] => findRequests(spans).requests;

const attributesOf = (span: Span): Row => parseSpanAttributes(span.attributes) ?? {};

/** Each request with the span that holds its prompt. That is the span around it when only that one recorded the text and holds no other request. */
export function promptSources(spans: readonly Span[]): Array<{ request: Span; source: Span }> {
  const { requests, around, held } = findRequests(spans);
  return requests.map(request => {
    const wrappers = around.get(request.id)!.filter(({ id }) => held.get(id) === 1);
    if (!wrappers.length || captured(attributesOf(request), request) || request.normalized?.kind === "llm" && request.normalized.messages.length) return { request, source: request };
    return { request, source: wrappers.find(span => captured(attributesOf(span), span)) ?? request };
  });
}

export function promptCalls(spans: readonly Span[]): ModelCall[] {
  return promptSources(spans).map(({ request, source: span }): ModelCall => {
    const attributes = attributesOf(request), usage = normalizeUsage(attributes).categories, prompt = captured(attributesOf(span), span);
    const reader = new Reader();
    if (prompt) { reader.instructions(prompt.instructions); prompt.messages.forEach(message => reader.add(message)); }
    else if (span.normalized?.kind === "llm") {
      reader.complete = false;
      reader.instructions(span.normalized.systemPrompt);
      for (const { role, content, toolCallId } of span.normalized.messages) if (role !== "system") reader.add({ role, content, tool_call_id: toolCallId });
    }
    return { spanId: request.id, messages: prompt || reader.messages.length ? reader.messages : null, messagesComplete: reader.complete && !prompt?.shortened && !(prompt?.indexed && hasDropped(span)) && !span.normalized?.capture,
      toolDefinitions: toolDefinitions(prompt?.tools), inputTokens: usage.input.count, cachedTokens: usage.cache_read.state === "missing" ? cachedByOtherNames(attributes) : usage.cache_read.count };
  });
}
