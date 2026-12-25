/** What tells whether the usage of a model call stands on another span as well. */
export interface RecordedCall {
  /** Set when the calls come from several runs. An imported run repeats the response IDs of the one it was exported from. */
  readonly run?: string;
  readonly id: string; readonly parent: string | null; readonly startedAt: number | null; readonly endedAt: number | null;
  /** The library that wrote the span. */
  readonly scope: unknown; readonly responseId: string | undefined;
  /** The operation of the AI SDK. */
  readonly operation: unknown;
  readonly inputTokens: number | null; readonly outputTokens: number | null; readonly reportsCost: boolean;
}

export const REPORTED_COST_KEYS = ["gen_ai.usage.cost_usd", "gen_ai.usage.cost", "runphantom.cost.usd", "llm.cost.total", "llm.usage.cost", "ai.usage.cost"];
export const RESPONSE_IDS = ["gen_ai.response.id", "ai.response.id", "llm.response.id"];
/** What the attributes of a model call say about its record. */
export function recordedBy(values: Record<string, unknown>): Pick<RecordedCall, "scope" | "responseId" | "operation" | "reportsCost"> {
  return { scope: values["otel.scope.name"], responseId: RESPONSE_IDS.map(key => values[key]).find((id): id is string => typeof id === "string" && id !== ""), operation: values["ai.operationId"],
    reportsCost: REPORTED_COST_KEYS.some(key => Object.hasOwn(values, key)) };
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
 * stand side by side or one inside the other. The record with the most tokens is kept, so that no limit passes on the lower count.
 */
export function repeatedModelCalls(calls: readonly RecordedCall[], parents: Parents): Set<string> {
  const groups = new Map<string, RecordedCall[]>(), repeated = new Set<string>();
  for (const call of calls) {
    if (!call.responseId || !isUniqueResponseId(call.responseId) || typeof call.scope !== "string" || !call.scope || call.startedAt === null || call.endedAt === null) continue;
    const key = `${call.run ?? ""}\n${call.responseId}`, group = groups.get(key);
    if (group) group.push(call); else groups.set(key, [call]);
  }
  for (const group of groups.values()) {
    if (group.length < 2 || new Set(group.map(({ scope }) => scope)).size !== group.length) continue;
    const isPair = (a: RecordedCall, b: RecordedCall) => a.startedAt! < b.endedAt! && b.startedAt! < a.endedAt! && (a.parent === b.parent || isAbove(a, b, parents) || isAbove(b, a, parents));
    if (!group.every((call, index) => group.slice(index + 1).every(other => isPair(call, other)))) continue;
    const kept = group.reduce((best, call) => (total(call) - total(best) || Number(call.reportsCost) - Number(best.reportsCost) || best.startedAt! - call.startedAt!) > 0 ? call : best);
    for (const call of group) if (call !== kept) repeated.add(call.id);
  }
  return repeated;
}

/** What to leave out when model calls are added up. */
export interface CountedElsewhere {
  /** Spans whose usage stands on others. */
  readonly skipped: ReadonlySet<string>;
  /** Spans whose usage holds nothing of the calls below them, so those count as well. */
  readonly open: ReadonlySet<string>;
}
/**
 * Which spans of model calls add nothing to the others: second records of one call, and sums of the AI SDK. It adds up its own
 * steps on a span around them, such as `ai.generateText` around `ai.generateText.doGenerate`. That sum leaves out a sub-agent that a
 * tool started. A step that did not arrive leaves the steps below the stated sum. Then only the span has it, and stays.
 */
export function countedElsewhere(calls: readonly RecordedCall[], parents: Parents): CountedElsewhere {
  const skipped = repeatedModelCalls(calls, parents), open = new Set(skipped);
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
    if (outer.reportsCost || !covers("inputTokens") || !covers("outputTokens")) continue;
    skipped.add(outer.id);
    for (const { id } of [outer, ...own]) open.add(id);
  }
  return { skipped, open };
}

interface StoredSpan {
  readonly id: string; readonly parent_span_id: string | null; readonly span_type: string | null; readonly start_time_ms: number | null; readonly end_time_ms: number | null;
  readonly input_tokens: number | null; readonly output_tokens: number | null;
}
/** The same for the stored spans of one run. */
export function storedCountedElsewhere<S extends StoredSpan>(spans: readonly S[], attributesOf: (span: S) => Record<string, unknown>): CountedElsewhere {
  const calls = spans.filter(span => span.span_type === "LLM_GENERATION"), parents = new Map(spans.map(span => [span.id, span.parent_span_id]));
  if (calls.length < 2) return { skipped: new Set(), open: new Set() };
  return countedElsewhere(calls.map(span => ({ id: span.id, parent: span.parent_span_id, startedAt: span.start_time_ms, endedAt: span.end_time_ms, inputTokens: span.input_tokens, outputTokens: span.output_tokens,
    ...recordedBy(attributesOf(span)) })), id => parents.get(id));
}
