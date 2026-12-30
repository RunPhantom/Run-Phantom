/** What tells whether the usage of a model call stands on another span as well. */
export interface RecordedCall {
  /** Set when the calls come from several runs. An imported run repeats the response IDs of the one it was exported from. */
  readonly run?: string;
  readonly id: string; readonly parent: string | null; readonly startedAt: number | null; readonly endedAt: number | null;
  /** The library that wrote the span. */
  readonly scope: unknown; readonly responseId: string | undefined;
  /** The operation of the AI SDK. */
  readonly operation: unknown;
  readonly inputTokens: number | null; readonly outputTokens: number | null;
  /** Null if the span states no cost. */
  readonly cost: number | null;
}
export interface HighestUsage { readonly inputTokens: number | null; readonly outputTokens: number | null }

export const REPORTED_COST_KEYS = ["gen_ai.usage.cost_usd", "gen_ai.usage.cost", "runphantom.cost.usd", "llm.cost.total", "llm.usage.cost", "ai.usage.cost"];
export const RESPONSE_IDS = ["gen_ai.response.id", "ai.response.id", "llm.response.id"];
export const MODEL_KEYS = ["gen_ai.response.model", "ai.response.model", "llm.response.model_name", "gen_ai.request.model", "ai.model.id", "llm.request.model", "llm.model_name"];
export const INPUT_KEYS = ["gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "ai.usage.inputTokens", "ai.usage.promptTokens", "ai.usage.prompt_tokens", "llm.token_count.prompt"];
export const OUTPUT_KEYS = ["gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "ai.usage.outputTokens", "ai.usage.completionTokens", "ai.usage.completion_tokens", "llm.token_count.completion"];
/** Some libraries state the ID only inside the recorded response, which starts with it. */
const ID_INSIDE = /^\s*\{\s*"id"\s*:\s*"([^"\\]{8,200})"/;
export function responseIdOf(attributes: Record<string, unknown> | null): string | undefined {
  const stated = RESPONSE_IDS.map(key => attributes?.[key]).find((value): value is string => typeof value === "string" && !!value), response = attributes?.["output.value"];
  return stated ?? (typeof response === "string" ? ID_INSIDE.exec(response)?.[1] : undefined);
}
/** What the attributes of a model call say about its record. */
export function recordedBy(values: Record<string, unknown>): Pick<RecordedCall, "scope" | "responseId" | "operation" | "cost"> {
  const costs = REPORTED_COST_KEYS.filter(key => Object.hasOwn(values, key)).map(key => values[key]).map(cost => typeof cost === "number" && Number.isFinite(cost) ? cost : 0);
  return { scope: values["otel.scope.name"], responseId: responseIdOf(values), operation: values["ai.operationId"], cost: costs.length ? Math.max(...costs) : null };
}
/** The attributes of the record that is kept, with the higher counts of all records. */
export function withHighest(values: Record<string, unknown>, highest: HighestUsage | undefined): Record<string, unknown> {
  if (!highest) return values;
  const rest = Object.fromEntries(Object.entries(values).filter(([key]) => !INPUT_KEYS.includes(key) && !OUTPUT_KEYS.includes(key)));
  return { ...rest, ...(highest.inputTokens === null ? {} : { [INPUT_KEYS[0]]: highest.inputTokens }), ...(highest.outputTokens === null ? {} : { [OUTPUT_KEYS[0]]: highest.outputTokens }) };
}
const COLUMNS = [["gen_ai.response.model", MODEL_KEYS, "model"], [INPUT_KEYS[0], INPUT_KEYS, "input_tokens"], [OUTPUT_KEYS[0], OUTPUT_KEYS, "output_tokens"]] as const;
/** What a call says about its use: the attributes of the kept record, and the stored columns for what they leave out. */
export function statedUsage(span: { model?: string | null; input_tokens?: number | null; output_tokens?: number | null }, attributes: Record<string, unknown>, highest?: HighestUsage): Record<string, unknown> {
  const values = { ...withHighest(attributes, highest) };
  for (const [name, keys, column] of COLUMNS) if (span[column] != null && !keys.some(key => Object.hasOwn(values, key))) values[name] = span[column];
  return values;
}
/** Some local servers use short numbers, such as `chatcmpl-123`, and give them out again. */
export const isUniqueResponseId = (id: string) => id.length >= 20 || /[A-Za-z0-9]{8}$/.test(id);

type Parents = (id: string) => string | null | undefined;
const isAbove = (outer: RecordedCall, inner: RecordedCall, parents: Parents): boolean => {
  const seen = new Set<string>();
  for (let at = inner.parent; at && !seen.has(at) && seen.size < 256; at = parents(at) ?? null) { if (at === outer.id) return true; seen.add(at); }
  return false;
};
const total = ({ inputTokens, outputTokens }: RecordedCall) => inputTokens === null || outputTokens === null ? -1 : inputTokens + outputTokens;

/**
 * The spans that describe a model call which another span describes as well. An SDK that traces itself and the library that
 * instruments it both write one. They have to state one unique response ID, come from different libraries, overlap in time and
 * stand side by side or one inside the other. If the records differ, the higher input and the higher output count, so that no limit
 * passes by mistake. The choice of the record does not depend on which one arrived first.
 */
export function repeatedModelCalls(calls: readonly RecordedCall[], parents: Parents): { repeated: Set<string>; highest: Map<string, HighestUsage> } {
  const groups = new Map<string, RecordedCall[]>(), repeated = new Set<string>(), highest = new Map<string, HighestUsage>();
  for (const call of calls) {
    if (!call.responseId || !isUniqueResponseId(call.responseId) || typeof call.scope !== "string" || !call.scope || call.startedAt === null || call.endedAt === null) continue;
    const key = `${call.run ?? ""}\n${call.responseId}`, group = groups.get(key);
    if (group) group.push(call); else groups.set(key, [call]);
  }
  for (const group of groups.values()) {
    if (group.length < 2 || new Set(group.map(({ scope }) => scope)).size !== group.length) continue;
    const isPair = (a: RecordedCall, b: RecordedCall) => a.startedAt! < b.endedAt! && b.startedAt! < a.endedAt! && (a.parent === b.parent || isAbove(a, b, parents) || isAbove(b, a, parents));
    if (!group.every((call, index) => group.slice(index + 1).every(other => isPair(call, other)))) continue;
    const [kept, ...others] = [...group].sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || total(b) - total(a) || a.startedAt! - b.startedAt! || (a.id < b.id ? -1 : 1));
    for (const { id } of others) repeated.add(id);
    const most = (key: keyof HighestUsage) => group.reduce<number | null>((best, call) => call[key] !== null && call[key] > (best ?? -1) ? call[key] : best, null);
    const inputTokens = most("inputTokens"), outputTokens = most("outputTokens");
    if (inputTokens !== kept.inputTokens || outputTokens !== kept.outputTokens) highest.set(kept.id, { inputTokens, outputTokens });
  }
  return { repeated, highest };
}

/** What to leave out when model calls are added up. */
export interface CountedElsewhere {
  /** Spans whose usage stands on others. */
  readonly skipped: ReadonlySet<string>;
  /** Single requests of the AI SDK. The usage of a sub-agent below them is not in theirs, but a client call right inside is the same request. */
  readonly steps: ReadonlySet<string>;
  /** The counts to use for a kept record, where another record states more. */
  readonly highest: ReadonlyMap<string, HighestUsage>;
}
/**
 * Which spans of model calls add nothing to the others: second records of one call, and sums of the AI SDK. It adds up its own
 * steps on a span around them, such as `ai.generateText` around `ai.generateText.doGenerate`. That sum leaves out a sub-agent that a
 * tool started. A step that did not arrive leaves the steps below the stated sum. Then only the span has it, and stays.
 */
export function countedElsewhere(calls: readonly RecordedCall[], parents: Parents): CountedElsewhere {
  const { repeated: skipped, highest } = repeatedModelCalls(calls, parents), requests = new Set<string>();
  const byId = new Map(calls.map(call => [call.id, call])), steps = new Map<RecordedCall, RecordedCall[]>();
  for (const call of calls) {
    const outer = call.parent ? byId.get(call.parent) : undefined;
    const operation = outer?.operation;
    if (!outer || typeof operation !== "string" || !operation.startsWith("ai.") || ![".doGenerate", ".doStream"].some(end => call.operation === `${operation}${end}`)) continue;
    const known = steps.get(outer);
    if (known) known.push(call); else steps.set(outer, [call]);
  }
  for (const [outer, own] of steps) {
    const covers = (key: "inputTokens" | "outputTokens") => own.every(step => step[key] !== null) && own.reduce((sum, step) => sum + step[key]!, 0) >= (outer[key] ?? 0);
    if (outer.cost !== null || !covers("inputTokens") || !covers("outputTokens")) continue;
    skipped.add(outer.id);
    for (const { id } of own) requests.add(id);
  }
  return { skipped, steps: requests, highest };
}

type Step = { readonly id: string; readonly kind: string | null };
/** Whether a model call is a part of one of the steps around it, the nearest first. */
export function isPartOf(above: Iterable<Step>, { skipped, steps }: CountedElsewhere): boolean {
  let delegated = false;
  for (const { id, kind } of above) {
    if (kind === "LLM_GENERATION" && !skipped.has(id) && !(delegated && steps.has(id))) return true;
    delegated ||= kind === "TOOL_CALL" || kind === "AGENT_ROOT";
  }
  return false;
}

interface StoredSpan {
  readonly id: string; readonly parent_span_id: string | null; readonly span_type: string | null; readonly start_time_ms: number | null; readonly end_time_ms: number | null;
  readonly input_tokens: number | null; readonly output_tokens: number | null;
}
/** The same for the stored spans of one run. */
export function storedCountedElsewhere<S extends StoredSpan>(spans: readonly S[], attributesOf: (span: S) => Record<string, unknown>): CountedElsewhere {
  const calls = spans.filter(span => span.span_type === "LLM_GENERATION"), parents = new Map(spans.map(span => [span.id, span.parent_span_id]));
  if (calls.length < 2) return { skipped: new Set(), steps: new Set(), highest: new Map() };
  return countedElsewhere(calls.map(span => ({ id: span.id, parent: span.parent_span_id, startedAt: span.start_time_ms, endedAt: span.end_time_ms, inputTokens: span.input_tokens, outputTokens: span.output_tokens,
    ...recordedBy(attributesOf(span)) })), id => parents.get(id));
}
