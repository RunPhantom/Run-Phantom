import type { Rule, SnapshotSpan, Status } from "../../src/evaluations/protocol";
import { evaluateRule } from "../../src/evaluations/rules";
import { snapshotRun } from "../../src/evaluations/snapshot";
import { parseOtlpRequest } from "../../src/parse";

type Values = Record<string, unknown>;
/** One step of a captured trace, without the attributes that say nothing about it. Synthetic data only. */
export interface LibraryStep { id: number; parent?: number; name: string; at: number; end: number; scope: string; values: Values; failed?: string }
export const TRACE = "c".repeat(32);
export const spanId = (value: number) => value.toString(16).padStart(16, "0");
export const START = 1_798_000_000_000;

const nanos = (ms: number) => String(BigInt(START + ms) * 1_000_000n);
const encoded = (value: unknown) => typeof value === "number" ? { intValue: String(value) } : { stringValue: typeof value === "string" ? value : JSON.stringify(value) };
export function otlp(steps: readonly LibraryStep[], traceId = TRACE) {
  return { resourceSpans: [{ scopeSpans: steps.map(({ id, parent, name, at, end, scope, values, failed }) => ({ scope: { name: scope }, spans: [{ traceId, spanId: spanId(id), ...(parent === undefined ? {} : { parentSpanId: spanId(parent) }), name,
    startTimeUnixNano: nanos(at), endTimeUnixNano: nanos(end), status: failed ? { code: 2, message: failed } : { code: 1 }, attributes: Object.entries(values).map(([key, value]) => ({ key, value: encoded(value) })) }] })) }] };
}
export function storedSpans(steps: readonly LibraryStep[]): SnapshotSpan[] {
  return parseOtlpRequest(otlp(steps)).map(span => ({ id: span.spanId, run_id: TRACE, parent_span_id: span.parentSpanId ?? null, name: span.name, span_type: span.spanType, status: span.status, input_payload: span.inputPayload ?? null, output_payload: span.outputPayload ?? null,
    start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, duration_ms: span.durationMs, model: span.model ?? null, provider: span.provider ?? null, input_tokens: span.inputTokens ?? null, output_tokens: span.outputTokens ?? null, attributes: JSON.stringify(span.attributes), otlp_evidence: JSON.stringify(span.otlpEvidence) }) as SnapshotSpan);
}
export const libraryRun = (steps: readonly LibraryStep[]) => snapshotRun({ id: TRACE, name: "shop", last_updated_at: 10 }, storedSpans(steps));
export const verdict = (rule: Rule, steps: readonly LibraryStep[]): Status => evaluateRule(rule, libraryRun(steps)).status;
