type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const parse = (text: unknown): unknown => { if (typeof text !== "string") return undefined; try { return JSON.parse(text); } catch { return undefined; } };
const hasKeys = (value: Fields, keys: readonly string[]) => keys.every(key => Object.hasOwn(value, key));

/** Two tracing libraries record the callbacks of LangChain, each in a frame of its own. */
const TRACELOOP = "opentelemetry.instrumentation.langchain", OPENINFERENCE = "openinference.instrumentation.langchain";
const INPUT_FRAME = ["input_str", "inputs", "tags", "metadata", "kwargs"];

/** The arguments that a tool got. `unreadable` means that the frame around them is known, but not what they were. */
export type FramedInput = { value: unknown } | "unreadable";

/** One tool call that a model asked for, as OpenInference lists it. */
interface AskedCall { id: string; name: string; args: Fields }
const ASKED = /^(llm\.output_messages\.\d+\.message\.tool_calls\.\d+\.tool_call\.)id$/;
export function askedCalls(attributes: Fields): AskedCall[] {
  return Object.entries(attributes).flatMap(([key, id]) => {
    const place = ASKED.exec(key)?.[1], name = attributes[`${place}function.name`], args = parse(attributes[`${place}function.arguments`]);
    return place && typeof id === "string" && id && typeof name === "string" && isObject(args) ? [{ id, name, args }] : [];
  });
}

/**
 * Takes the arguments out of the frame of the tracing library. OpenInference writes the text alone if a tool has a single
 * argument, without its name. The name is known only if the request with the same call ID has that one argument and text. Two libraries can list the same request.
 */
export function framedInput(attributes: Fields, raw: string, parsed: { value: unknown } | null, asked: () => readonly AskedCall[]): FramedInput | null {
  const scope = attributes["otel.scope.name"];
  if (scope === TRACELOOP) {
    if (!parsed || !isObject(parsed.value) || Object.keys(parsed.value).length !== INPUT_FRAME.length || !hasKeys(parsed.value, INPUT_FRAME)) return null;
    return isObject(parsed.value.inputs) ? { value: parsed.value.inputs } : "unreadable";
  }
  if (scope !== OPENINFERENCE) return null;
  const metadata = parse(attributes.metadata), id = isObject(metadata) ? metadata.lc_tool_call_id : undefined;
  const calls = typeof id === "string" && id ? asked().filter(call => call.id === id) : [], [request] = calls;
  if (request && request.name === attributes["tool.name"] && calls.every(call => JSON.stringify(call) === JSON.stringify(request))) {
    const values = Object.values(request.args);
    if (values.length === 1 && values[0] === raw) return { value: request.args };
  }
  return parsed && isObject(parsed.value) ? null : "unreadable";
}

/** Whether something beside the content reports an error. The state of a message only says that the function returned. */
function reportsError(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object") return false;
  if (depth > 8) return true;
  return Object.entries(value).some(([key, item]) => /err(?:or)?s?$|exception|fail/i.test(key) && !isNothing(item) || /^(?:ok|success)$/i.test(key) && item === false || /^(?:status|state)$/i.test(key) && /^(?:err|fail)/i.test(String(item)) || reportsError(item, depth + 1));
}
const isNothing = (value: unknown) => !value || typeof value === "string" && /^(?:false|none|null|0)$/i.test(value) || typeof value === "object" && !Object.keys(value).length;

/**
 * The content of the message that a LangChain tool returned. A message that is not a success, or reports an error beside its content,
 * stays as it is, because only the frame says that the tool failed.
 */
export function framedResult(attributes: Fields, value: unknown): { content: unknown } | null {
  const message = toolMessage(attributes, value);
  if (!message || message.status !== "success" || !hasKeys(message, ["content", "tool_call_id"]) || reportsError(message.additional_kwargs) || reportsError(message.artifact)) return null;
  const { content } = message, [only, more] = Array.isArray(content) ? content : [];
  return { content: more === undefined && isObject(only) && only.type === "text" && typeof only.text === "string" ? only.text : content };
}
function toolMessage(attributes: Fields, value: unknown): Fields | null {
  if (!isObject(value)) return null;
  let message: unknown;
  if (attributes["otel.scope.name"] === OPENINFERENCE && value.type === "tool" && Object.keys(value).length === 2) message = value.data;
  else if (attributes["otel.scope.name"] === TRACELOOP && isObject(value.output) && value.output.type === "constructor" && Array.isArray(value.output.id) && value.output.id.at(-1) === "ToolMessage") message = value.output.kwargs;
  return isObject(message) && message.type === "tool" ? message : null;
}
/** Whether a LangChain tool returned a success with an error beside its content. */
export function hidesError(attributes: Fields, output: string | null): boolean {
  const scope = attributes["otel.scope.name"], message = scope === OPENINFERENCE || scope === TRACELOOP ? toolMessage(attributes, parse(output)) : null;
  return !!message && (reportsError(message.additional_kwargs) || reportsError(message.artifact));
}

/** Whether a model call asked for this tool. OpenInference leaves out arguments that are empty, as those of a handoff are. */
export const asksFor = (attributes: Fields, name: string): boolean => Object.entries(attributes).some(([key, value]) => value === name && /^llm\.output_messages\.\d+\.message\.tool_calls\.\d+\.tool_call\.function\.name$/.test(key));

/** The name that the OpenAI Agents SDK derives for the tool of a handoff. OpenInference states only the two agents. */
export function handoffTool(attributes: Fields, step: string): string | null {
  const target = attributes["output.value"];
  return attributes["otel.scope.name"] === "openinference.instrumentation.openai_agents" && attributes["tool.name"] === undefined && typeof target === "string" && target !== "" && step === `handoff to ${target}`
    ? `transfer_to_${target.replace(/[^a-zA-Z0-9_]/gu, "_").toLowerCase()}` : null;
}

/** Whether a text is the whole state of a LangGraph graph. OpenInference writes it as the input and the output of a graph and its nodes. */
function isGraphState(text: unknown): boolean {
  const state = parse(text);
  return isObject(state) && Array.isArray(state.messages);
}
/**
 * OpenInference calls every step of LangChain an agent whose name holds the word "agent". In a graph that says nothing about who does
 * the work: the graph, one of its nodes, both or none can have such a name. All of them are read as plain steps then, so that the
 * model calls and the state of the outermost step decide, whatever the names are.
 *
 * A chain and an older agent of LangChain can hold the same lists of messages, so only the mark that LangGraph leaves on its steps
 * shows a graph. A prompt inside a node has that mark and such a list as well, but it is no state.
 */
export function readGraphSteps<T extends { span_type: string | null; attributes: string | null }>(steps: T[]): { steps: T[]; isGraph: boolean } {
  const recorded = new Set<T>();
  let marked = false, hasState = false;
  for (const step of steps) {
    if (!step.attributes?.includes(OPENINFERENCE)) continue;
    const attributes = parse(step.attributes);
    if (!isObject(attributes) || attributes["otel.scope.name"] !== OPENINFERENCE) continue;
    recorded.add(step);
    const metadata: unknown = marked ? null : parse(attributes.metadata);
    marked ||= isObject(metadata) && Object.keys(metadata).some(key => key.startsWith("langgraph_"));
    hasState ||= ["AGENT", "CHAIN"].includes(String(attributes["openinference.span.kind"])) && (isGraphState(attributes["input.value"]) || isGraphState(attributes["output.value"]));
  }
  const isGraph = marked && hasState;
  return { steps: isGraph ? steps.map(step => recorded.has(step) && step.span_type === "AGENT_ROOT" ? { ...step, span_type: "TRACE" } : step) : steps, isGraph };
}
