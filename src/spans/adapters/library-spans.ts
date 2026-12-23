import { ADK_REQUEST, eventConversation, libraryConversation, list, present, type Row, type SpanEventInput } from "./library-messages";
import { readGenAiConversation } from "./traceloop";
import type { AdapterInput, SpanAdapter } from "./types";

/** Model calls. On a stored span the message list is in the input payload. */
export const libraryLlmAdapter: SpanAdapter = {
  name: "library-llm",
  apply(input) {
    if (input.spanType !== "LLM_GENERATION") return null;
    const found = libraryConversation(input.attrs, input.events);
    const stored = !found.input.length && !found.output.length && input.inputPayload ? storedMessages(input.inputPayload) : [];
    const messages = stored.length ? stored : found.input;
    if (!messages.length && !found.output.length) return null;
    const read = readGenAiConversation(messages, found.output, null);
    const model = input.attrs["gen_ai.response.model"] ?? input.attrs["gen_ai.request.model"];
    return {
      inputPayload: messages.length ? JSON.stringify(messages) : undefined,
      outputPayload: read.output ?? input.outputPayload,
      // A reply that only asks for tools has no text. The raw payload is not the text either.
      ...(found.output.length && read.output === undefined ? { outputUnavailable: true } : {}),
      normalized: { kind: "llm", messages: read.messages, userMessage: read.userMessage, systemPrompt: read.systemPrompt, model: typeof model === "string" ? model : undefined },
    };
  },
};

function storedMessages(payload: string): Row[] {
  if (!payload.startsWith("[")) return [];
  const items = list(payload);
  return items.every(item => typeof item.role === "string" && Array.isArray(item.parts)) ? items : [];
}

const TOOL_ARGUMENTS = ["tool_arguments", "gcp.vertex.agent.tool_call_args"], TOOL_RESULTS = ["tool_response", "gcp.vertex.agent.tool_response"];

/** The arguments and result of a tool step that keeps them outside the GenAI attributes. */
export function libraryToolPayload(input: AdapterInput): { arguments?: unknown; result?: unknown } {
  const { attrs } = input;
  const given = TOOL_ARGUMENTS.map(key => attrs[key]).find(present), returned = TOOL_RESULTS.map(key => attrs[key]).find(present);
  const events = eventConversation(input.events ?? []);
  const one = (items: Row[]) => {
    const all = items.flatMap(item => list(item.parts)), only = all.length === 1 ? all[0] : null;
    return all.length ? only ? only.response ?? only.content ?? only : all : undefined;
  };
  // Gemini CLI records both sides under the message attributes of a model call.
  const gemini = isGeminiCli(attrs);
  return {
    arguments: given ?? one(events.input) ?? (gemini ? attrs["gen_ai.input.messages"] : undefined),
    result: returned ?? one(events.output) ?? (gemini ? attrs["gen_ai.output.messages"] : undefined),
  };
}

const isGeminiCli = (attrs: AdapterInput["attrs"]) => attrs["gen_ai.agent.name"] === "gemini-cli";

/** What an agent was asked and what it answered, as text and message list. */
export function agentPayload(attrs: AdapterInput["attrs"], events: readonly SpanEventInput[]): { input?: string; output?: string } {
  const found = eventConversation(events);
  const input = found.input.length ? found.input : list(attrs["gen_ai.input.messages"]);
  const output = found.output.length ? found.output : list(attrs["gen_ai.output.messages"]);
  const final = attrs.final_result;
  return {
    input: input.length ? JSON.stringify(input) : undefined,
    output: readGenAiConversation([], output, null).output ?? (present(final) && attrs["gen_ai.agent.name"] !== undefined ? String(final) : undefined),
  };
}

/** The kind of a step whose library does not use the GenAI operation names. */
export function librarySpanType(attrs: AdapterInput["attrs"]): "LLM_GENERATION" | "TOOL_CALL" | "AGENT_ROOT" | "TRACE" | null {
  if (isGeminiCli(attrs)) {
    const kind = { llm_call: "LLM_GENERATION", tool_call: "TOOL_CALL", agent_call: "AGENT_ROOT" } as const;
    const operation = attrs["gen_ai.operation.name"];
    if (operation === "llm_call" || operation === "tool_call" || operation === "agent_call") return kind[operation];
  }
  // ADK repeats the usage on this span and on the call inside it. Without usage here, the inner call has to be counted.
  if (attrs[ADK_REQUEST] !== undefined && attrs["gen_ai.usage.input_tokens"] !== undefined) return "LLM_GENERATION";
  const names = attrs["gen_ai.tool.name"];
  if (typeof names === "string" && names && (attrs["gen_ai.tool.call.id"] !== undefined || TOOL_ARGUMENTS.some(key => attrs[key] !== undefined))) return "TOOL_CALL";
  if (attrs["gen_ai.agent.name"] !== undefined && ["final_result", "pydantic_ai.all_messages", "all_messages_events"].some(key => attrs[key] !== undefined)) return "AGENT_ROOT";
  if (attrs["traceloop.span.kind"] === "agent") return "AGENT_ROOT";
  if (attrs["traceloop.span.kind"] === "workflow") return "TRACE";
  return null;
}
