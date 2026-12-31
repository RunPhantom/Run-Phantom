/**
 * How long a step or a run took, for every place that shows, sums, sorts, compares or grades a time.
 *
 * OTLP has no word for a missing time, so a step that was sent without its end is stored with an end of 0 (coding agent
 * hooks store null). Nobody knows how long such a step took, whatever its status says. Steps that an older version stored
 * can still hold a duration of 0 or a negative one beside that end, so the end decides and not the stored duration.
 */
export interface StepTimes {
  readonly start_time_ms?: number | null;
  readonly end_time_ms?: number | null;
  readonly duration_ms?: number | null;
}

const known = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

export function recordedEnd({ end_time_ms: end }: StepTimes): number | null {
  return known(end) && end !== 0 ? end : null;
}

export function stepDurationMs(step: StepTimes): number | null {
  return recordedEnd(step) !== null && known(step.duration_ms) && step.duration_ms >= 0 ? step.duration_ms : null;
}

/** From the first start to the last end, once every outermost step has recorded its end. */
export function runDurationMs(steps: readonly (StepTimes & { readonly parent_span_id: string | null })[]): number | null {
  const roots = steps.filter(step => !step.parent_span_id);
  if (!roots.length || roots.some(root => recordedEnd(root) === null)) return null;
  let first = Infinity, last = -Infinity;
  for (const step of steps) {
    if (known(step.start_time_ms)) first = Math.min(first, step.start_time_ms);
    last = Math.max(last, recordedEnd(step) ?? -Infinity);
  }
  return Number.isFinite(first) && last >= first ? last - first : null;
}

/** The same rules in SQL. `table` is an alias from the caller, never user input. */
export const recordedEndSql = (table = "spans") => `(CASE WHEN ${table}.end_time_ms <> 0 THEN ${table}.end_time_ms END)`;
export const stepDurationSql = (table = "spans") => `(CASE WHEN ${table}.end_time_ms <> 0 AND ${table}.duration_ms >= 0 THEN ${table}.duration_ms END)`;

/**
 * Start order, for every place that lists steps. Two steps often start in the same millisecond, and only the receipt of the
 * trace holds the nanoseconds. Steps without them come first and keep their order.
 */
export function byStart(a: StepStart, b: StepStart): number {
  return (a.start_time_ms ?? 0) - (b.start_time_ms ?? 0) || nanos(a).localeCompare(nanos(b));
}
interface StepStart { readonly start_time_ms?: number | null; readonly otlp_evidence?: string | null }
const nanos = ({ otlp_evidence: receipt }: StepStart): string => (receipt && /"startTimeUnixNano":"(\d+)"/.exec(receipt)?.[1] || "").padStart(20, "0");
export const byStartSql = (table = "spans", direction: "ASC" | "DESC" = "ASC") =>
  `${table}.start_time_ms ${direction}, CASE WHEN json_valid(${table}.otlp_evidence) THEN CAST(json_extract(${table}.otlp_evidence, '$.startTimeUnixNano') AS INTEGER) END ${direction}`;
