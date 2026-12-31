import type { Database } from "bun:sqlite";
import { hasDuplicateJsonKeys } from "../json-keys";
import { shortAttributesSql } from "../pricing/attribute-projection";
import { EVALUATION_LIMITS as L, type SnapshotSpan } from "./protocol";

/** Exporters repeat the tool result among the attributes. A large one must not hide the name of the tool beside it. */
const RESULTS = ["ai.toolCall.result", "gen_ai.tool.call.result", "traceloop.entity.output", "runphantom.output", "tool.output", "output.value", "lk.function_tool.output"];
/** GenAI tools report a failure inside the result, which is too large to read here. */
const RESULT = `json_extract(attributes, '$."gen_ai.tool.call.result"')`;
// Nested, because only CASE promises that text which is not JSON never reaches a function that rejects it.
const FAILED = `CASE WHEN span_type <> 'TOOL_CALL' THEN 0 WHEN NOT json_valid(attributes) THEN 0
  WHEN json_extract(attributes, '$."gen_ai.operation.name"') IS NOT 'execute_tool' THEN 0 WHEN json_type(attributes, '$."gen_ai.tool.call.result"') IS NOT 'text' THEN 0
  WHEN NOT json_valid(${RESULT}) THEN 0 ELSE json_type(${RESULT}, '$.isError') IS 'true' END`;
const KEPT = `CASE WHEN span_type <> 'TOOL_CALL' THEN attributes WHEN NOT json_valid(attributes) THEN NULL WHEN json_type(attributes) IS NOT 'object' THEN NULL
  ELSE json_remove(attributes, ${RESULTS.map(key => `'$."${key}"'`).join(", ")}) END`;

/**
 * Reads what can still be used of steps that are over the limit, usually because of a long prompt or a large result. A
 * tool step gets its attributes back without the result. A model step or an agent stays withheld for everything that a
 * snapshot keeps. Its whole text answers which tools were asked for, what the call used and whether the reply is whole. At
 * most the allowance of one trace is read, in span order and the agents last. Any other step only says what is short.
 */
export function readLongAttributes(db: Database, runId: string, spans: readonly SnapshotSpan[]): void {
  const long = spans.filter(({ span_type: type, unavailable }) => unavailable?.attributes || type === "LLM_GENERATION" && unavailable?.otlpEvidence);
  if (!long.length) return;
  const byId = new Map(long.map(span => [span.id, span]));
  const steps = long.filter(span => span.span_type !== "TOOL_CALL" && span.unavailable?.attributes).map(span => span.id);
  for (const { id, short } of db.query(`SELECT id, ${shortAttributesSql("attributes")} AS short FROM spans WHERE run_id = ? AND id IN (SELECT value FROM json_each(?))`)
    .all(runId, JSON.stringify(steps)) as Array<{ id: string; short: string }>) byId.get(id)!.short_attributes = short;
  const rows = db.query(`WITH sized AS MATERIALIZED (SELECT rowid AS at, SUM(COALESCE(length(CAST(attributes AS BLOB)), 0) + COALESCE(length(CAST(otlp_evidence AS BLOB)), 0)) OVER (ORDER BY span_type = 'AGENT_ROOT', start_time_ms, id ROWS UNBOUNDED PRECEDING) AS total
      FROM spans WHERE run_id = ? AND span_type IN ('LLM_GENERATION', 'TOOL_CALL', 'AGENT_ROOT') AND id IN (SELECT value FROM json_each(?))),
    kept AS MATERIALIZED (SELECT id, span_type, ${KEPT} AS attributes, CASE WHEN span_type = 'TOOL_CALL' THEN NULL WHEN otlp_evidence IS NULL THEN '' WHEN json_valid(otlp_evidence) THEN otlp_evidence END AS receipt, ${FAILED} AS failed FROM spans WHERE rowid IN (SELECT at FROM sized WHERE total <= ?))
    SELECT id, failed, CASE WHEN span_type <> 'TOOL_CALL' OR length(CAST(attributes AS BLOB)) <= ? THEN attributes END AS attributes, receipt FROM kept`)
    .all(runId, JSON.stringify([...byId.keys()]), L.MAX_ACQUIRED_PAYLOAD_BYTES, L.MAX_PAYLOAD_BYTES) as Array<{ id: string; failed: number; attributes: string | null; receipt: string | null }>;
  for (const { id, failed, attributes, receipt } of rows) {
    const span = byId.get(id)!;
    if (failed) span.status = "ERROR";
    if (span.span_type !== "TOOL_CALL") span.whole = { attributes, receipt };
    else if (attributes !== null) { span.attributes = attributes; span.unavailable!.attributes = false; span.shortened = true; }
  }
}

/** The attributes of a long model step or agent, or null when they cannot be read. */
export const wholeAttributes = ({ whole }: SnapshotSpan): Record<string, unknown> | null => read(whole?.attributes);
/** The attributes of a long step with every text cut. They hold for numbers, short names and which fields there are, never for a text. */
export const shortAttributes = ({ short_attributes: short }: SnapshotSpan): Record<string, unknown> | null => read(short);
function read(attributes: string | null | undefined): Record<string, unknown> | null {
  if (!attributes || hasDuplicateJsonKeys(attributes)) return null;
  try {
    const value: unknown = JSON.parse(attributes);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
/** The capture receipt of a step. Empty means that nothing was reported, and null that it was withheld. */
export const receiptOf = ({ whole, unavailable, otlp_evidence }: SnapshotSpan): string | null => whole ? whole.receipt : unavailable?.otlpEvidence ? null : otlp_evidence ?? "";
