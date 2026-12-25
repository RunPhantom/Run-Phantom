import { isPartOf, storedCountedElsewhere, withHighest } from "../../../src/pricing/repeated-calls";
import { parseSpanAttributes } from "./span-evidence";
import type { Span } from "./types";

const known = new WeakMap<readonly Span[], Span[]>();

/** Model calls as the run list counts them: a call that another one repeats, sums up or encloses is not counted again. */
export function countedLlmSpans(spans: readonly Span[]): Span[] {
  const before = known.get(spans);
  if (before) return before;
  const elsewhere = storedCountedElsewhere(spans, span => parseSpanAttributes(span.attributes) ?? {}), byId = new Map(spans.map(span => [span.id, span]));
  const above = (span: Span) => {
    const found: { id: string; kind: string | null }[] = [], seen = new Set([span.id]);
    for (let at = span.parent_span_id; at && !seen.has(at); at = byId.get(at)?.parent_span_id ?? null) { seen.add(at); found.push({ id: at, kind: byId.get(at)?.span_type?.includes("LLM") ? "LLM_GENERATION" : byId.get(at)?.span_type ?? null }); }
    return found;
  };
  const counted = spans.filter(span => span.span_type?.includes("LLM") && !elsewhere.skipped.has(span.id) && !isPartOf(above(span), elsewhere)).map(span => {
    const highest = elsewhere.highest.get(span.id);
    return highest ? { ...span, input_tokens: highest.inputTokens, output_tokens: highest.outputTokens, attributes: JSON.stringify(withHighest(parseSpanAttributes(span.attributes) ?? {}, highest)) } : span;
  });
  known.set(spans, counted);
  return counted;
}
