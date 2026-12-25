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

/**
 * The content of the message that a LangChain tool returned. A message with another state than success stays as it is,
 * because the state is the only sign that the tool failed.
 */
export function framedResult(attributes: Fields, value: unknown): { content: unknown } | null {
  if (!isObject(value)) return null;
  let message: unknown;
  if (attributes["otel.scope.name"] === OPENINFERENCE && value.type === "tool" && Object.keys(value).length === 2) message = value.data;
  else if (attributes["otel.scope.name"] === TRACELOOP && isObject(value.output) && value.output.type === "constructor" && Array.isArray(value.output.id) && value.output.id.at(-1) === "ToolMessage") message = value.output.kwargs;
  if (!isObject(message) || message.type !== "tool" || message.status !== "success" || !hasKeys(message, ["content", "tool_call_id"])) return null;
  const { content } = message, [only, more] = Array.isArray(content) ? content : [];
  return { content: more === undefined && isObject(only) && only.type === "text" && typeof only.text === "string" ? only.text : content };
}
