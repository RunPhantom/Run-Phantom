import { ADK_REQUEST, ADK_RESPONSE, eventConversation, finalReply, libraryConversation, list, present, type Row, type SpanEventInput } from "./library-messages";
import { parseJsonOrRaw } from "./helpers";
import { readGenAiConversation } from "./traceloop";
import type { AdapterInput, SpanAdapter } from "./types";

/** Model calls. On a stored span the message list is in the input payload. */
export const libraryLlmAdapter: SpanAdapter = {
  name: "library-llm",
  apply(input) {
    if (input.spanType !== "LLM_GENERATION") return null;
    const { attrs } = input, system = attrs["gen_ai.system_instructions"];
    const found = libraryConversation(attrs, input.events);
    const stored = !found.input.length && !found.output.length && input.inputPayload ? storedMessages(input.inputPayload) : [];
    const messages = stored.length ? stored : found.input;
    if (!messages.length && !found.output.length && !present(system)) return null;
    const read = readGenAiConversation(messages, found.output, messages.some(item => item.role === "system") ? null : parseJsonOrRaw(typeof system === "string" ? system : undefined));
    const model = attrs["gen_ai.response.model"] ?? attrs["gen_ai.request.model"];
    return {
      inputPayload: messages.length ? JSON.stringify(messages) : generic(attrs, INPUTS) ?? input.inputPayload,
      // A reply that only asks for tools has no text, and a raw payload would not be the text either.
      outputPayload: found.output.length ? read.output : generic(attrs, OUTPUTS) ?? input.outputPayload,
      ...(found.output.length && read.output === undefined ? { outputUnavailable: true } : {}),
      normalized: { kind: "llm", messages: read.messages, userMessage: read.userMessage, systemPrompt: read.systemPrompt, model: typeof model === "string" ? model : undefined },
    };
  },
};

/** The attributes any library may use for the raw payload. One side can be there while the other is recorded elsewhere. */
const INPUTS = ["runphantom.input", "traceloop.entity.input", "tool.input", "input.value"], OUTPUTS = ["runphantom.output", "traceloop.entity.output", "tool.output", "output.value"];
function generic(attrs: AdapterInput["attrs"], keys: readonly string[]): string | undefined {
  const value = keys.map(key => attrs[key]).find(item => item !== undefined);
  return value === undefined ? undefined : String(value);
}

function storedMessages(payload: string): Row[] {
  if (!payload.startsWith("[")) return [];
  const items = list(payload);
  return items.every(item => typeof item.role === "string" && Array.isArray(item.parts)) ? items : [];
}

const TOOL_ARGUMENTS = ["tool_arguments", "gcp.vertex.agent.tool_call_args"], TOOL_RESULTS = ["tool_response", "gcp.vertex.agent.tool_response"];

/** The arguments and result of a tool step that keeps them outside the GenAI attributes. */
export function libraryToolPayload(input: AdapterInput): { arguments?: unknown; result?: unknown } {
  const { attrs } = input;
  const stated = (value: unknown) => present(value) && value !== "N/A"; // Google ADK writes N/A where another span has the value.
  const given = TOOL_ARGUMENTS.map(key => attrs[key]).find(stated), returned = TOOL_RESULTS.map(key => attrs[key]).find(stated);
  const events = eventConversation(input.events ?? []);
  const one = (items: Row[]) => {
    const all = items.flatMap(item => list(item.parts)), only = all.length === 1 ? all[0] : null;
    return all.length ? only ? only.response ?? only.content ?? only : all : undefined;
  };
  // Gemini CLI records both sides under the message attributes of a model call.
  const gemini = isGeminiCli(attrs);
  return {
    arguments: given ?? one(events.input) ?? (gemini ? attrs["gen_ai.input.messages"] : undefined) ?? generic(attrs, INPUTS),
    result: returned ?? one(events.output) ?? (gemini ? attrs["gen_ai.output.messages"] : undefined) ?? generic(attrs, OUTPUTS),
  };
}

const isGeminiCli = (attrs: AdapterInput["attrs"]) => attrs["gen_ai.agent.name"] === "gemini-cli";

/** The last user message, or undefined if a user sent more than text. The text alone would match an evaluation case without the image. */
function question(messages: readonly Row[]): string | undefined {
  const turns = messages.filter(({ role }) => role === "user").map(({ content, parts }) => typeof content === "string" ? [{ type: "text", content }]
    : list(parts ?? content).filter(({ type }) => type !== "tool_call_response" && type !== "tool_result")).filter(blocks => blocks.length);
  if (!turns.flat().every((block: Row) => block.type === "text" || block.type === undefined && typeof block.text === "string")) return undefined;
  return readGenAiConversation([{ role: "user", parts: turns.at(-1) }], null, null).userMessage || undefined;
}

/**
 * What a step around model calls was asked and answered, as text. Evaluations compare this input word for word with the
 * input of a case, so it is the last user message and not the message list.
 */
export function surroundingPayload(spanType: AdapterInput["spanType"], attrs: AdapterInput["attrs"], events: readonly SpanEventInput[]): { input?: string; output?: string } {
  // Google ADK wraps each model call in a span that repeats the usage. The call inside is counted, this one only shows the text.
  if (spanType === "INTERNAL" && (attrs[ADK_REQUEST] !== undefined || attrs[ADK_RESPONSE] !== undefined)) {
    const found = libraryConversation(attrs);
    return { input: found.input.length ? JSON.stringify(found.input) : undefined, output: readGenAiConversation([], found.output, null).output };
  }
  if (spanType !== "AGENT_ROOT") return {};
  const found = eventConversation(events);
  const read = readGenAiConversation([], finalReply(found.output.length ? found.output : list(attrs["gen_ai.output.messages"])), null);
  const final = attrs.final_result;
  return { input: question(found.input.length ? found.input : list(attrs["gen_ai.input.messages"])), output: (read.output?.trim() ? read.output : undefined) ?? (present(final) && attrs["gen_ai.agent.name"] !== undefined ? String(final) : undefined) };
}

/**
 * OpenLIT and others name the tools that a reply asks for in the attributes of a tool step. Without a result, a step that
 * states a model call or an operation other than a tool asked for the tool, and nothing shows that it ran.
 */
function onlyAsksForTool(attrs: AdapterInput["attrs"]): boolean {
  if (["gen_ai.tool.call.result", ...TOOL_RESULTS].some(key => attrs[key] !== undefined)) return false;
  const operation = attrs["gen_ai.operation.name"];
  return operation !== undefined && !/tool|function/i.test(String(operation)) || Object.keys(attrs).some(key => /^gen_ai\.(?:(?:request|response)\.model|usage\..+|output\.messages|response\.finish_reasons)$/.test(key)
    || /(?:span[._]?type|observation\.type)$/i.test(key) && /^"?(?:llm|chat_model|generation)"?$/i.test(String(attrs[key])));
}

/** The kind of a step whose library does not use the GenAI operation names. */
export function librarySpanType(attrs: AdapterInput["attrs"]): "LLM_GENERATION" | "TOOL_CALL" | "AGENT_ROOT" | null {
  if (isGeminiCli(attrs)) {
    const kind = { llm_call: "LLM_GENERATION", tool_call: "TOOL_CALL", agent_call: "AGENT_ROOT" } as const;
    const operation = attrs["gen_ai.operation.name"];
    if (operation === "llm_call" || operation === "tool_call" || operation === "agent_call") return kind[operation];
  }
  const names = attrs["gen_ai.tool.name"];
  if (typeof names === "string" && names && !onlyAsksForTool(attrs) && (attrs["gen_ai.tool.call.id"] !== undefined || TOOL_ARGUMENTS.some(key => attrs[key] !== undefined))) return "TOOL_CALL";
  if (attrs["gen_ai.agent.name"] !== undefined && ["final_result", "pydantic_ai.all_messages", "all_messages_events"].some(key => attrs[key] !== undefined)) return "AGENT_ROOT";
  return null;
}
