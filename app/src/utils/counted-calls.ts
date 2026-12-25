import { storedCountedElsewhere } from "../../../src/pricing/repeated-calls";
import { parseSpanAttributes } from "./span-evidence";
import type { Span } from "./types";

const isModelCall = (span: Span) => !!span.span_type?.includes("LLM");
const known = new WeakMap<readonly Span[], Span[]>();

/** Model calls as the run list counts them: a call that another one repeats, sums up or encloses is not counted again. */
export function countedLlmSpans(spans: readonly Span[]): Span[] {
  const before = known.get(spans);
  if (before) return before;
  const { skipped, open } = storedCountedElsewhere(spans, span => parseSpanAttributes(span.attributes) ?? {});
  const enclosing = new Set(spans.filter(span => isModelCall(span) && !open.has(span.id)).map(span => span.id));
  const counted = spans.filter(span => isModelCall(span) && !skipped.has(span.id) && !(span.parent_span_id && enclosing.has(span.parent_span_id)));
  known.set(spans, counted);
  return counted;
}
