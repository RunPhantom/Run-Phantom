import type { Database } from "bun:sqlite";
import { EVALUATION_LIMITS as L, type SnapshotSpan } from "./protocol";

/** Exporters repeat the tool result among the attributes. A large one must not hide the name of the tool beside it. */
const RESULTS = ["ai.toolCall.result", "gen_ai.tool.call.result", "traceloop.entity.output", "runphantom.output", "tool.output", "output.value", "lk.function_tool.output"];
/** A long prompt must not hide the short reply beside it. */
const PROMPTS = ["gen_ai.input.messages", "gen_ai.system_instructions", "gen_ai.tool.definitions", "gen_ai.prompt", "ai.prompt", "ai.prompt.*", "input.value", "traceloop.entity.input", "runphantom.input",
  "gen_ai.prompt.*", "llm.input_messages.*", "llm.prompts.*", "llm.tools.*", "llm.request.functions.*", "lk.chat_ctx"];
/** GenAI tools report a failure inside the result, which is too large to read here. */
const RESULT = `json_extract(attributes, '$."gen_ai.tool.call.result"')`;
// Nested, because only CASE promises that text which is not JSON never reaches a function that rejects it.
const FAILED = `CASE WHEN span_type <> 'TOOL_CALL' THEN 0 WHEN NOT json_valid(attributes) THEN 0
  WHEN json_extract(attributes, '$."gen_ai.operation.name"') IS NOT 'execute_tool' THEN 0 WHEN json_type(attributes, '$."gen_ai.tool.call.result"') IS NOT 'text' THEN 0
  WHEN NOT json_valid(${RESULT}) THEN 0 ELSE json_type(${RESULT}, '$.isError') IS 'true' END`;
const WITHOUT_PROMPTS = `(SELECT json_group_object(key, CASE type WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') WHEN 'object' THEN json(value) WHEN 'array' THEN json(value) ELSE value END)
  FROM json_each(attributes) WHERE NOT (${PROMPTS.map(key => `key GLOB '${key}'`).join(" OR ")}))`;
const KEPT = `CASE WHEN NOT json_valid(attributes) THEN NULL WHEN json_type(attributes) IS NOT 'object' THEN NULL
  WHEN span_type = 'TOOL_CALL' THEN json_remove(attributes, ${RESULTS.map(key => `'$."${key}"'`).join(", ")}) ELSE ${WITHOUT_PROMPTS} END`;
/** The receipt repeats the attributes of the step. Its events and counts still matter when those are long. */
const RECEIPT = "CASE WHEN span_type <> 'LLM_GENERATION' THEN NULL WHEN NOT json_valid(otlp_evidence) THEN NULL ELSE json_replace(otlp_evidence, '$.attributes', json('[]')) END";

/**
 * Reads what can still be used of steps whose attributes are over the limit. A tool step gets its attributes back
 * without the result. A model step stays withheld, because its input would be missing, and gets a separate copy of its
 * reply that only answers which tools were asked for. SQLite reads at most the allowance of one trace, in span order.
 */
export function readLongAttributes(db: Database, runId: string, spans: readonly SnapshotSpan[]): void {
  const long = spans.filter(({ span_type, unavailable }) => (unavailable?.attributes || span_type === "LLM_GENERATION" && unavailable?.otlpEvidence) && (span_type === "TOOL_CALL" || span_type === "LLM_GENERATION"));
  if (!long.length) return;
  const byId = new Map(long.map(span => [span.id, span]));
  const rows = db.query(`WITH sized AS MATERIALIZED (SELECT rowid AS at, SUM(COALESCE(length(CAST(attributes AS BLOB)), 0) + COALESCE(length(CAST(otlp_evidence AS BLOB)), 0)) OVER (ORDER BY start_time_ms, id ROWS UNBOUNDED PRECEDING) AS total
      FROM spans WHERE run_id = ? AND id IN (SELECT value FROM json_each(?))),
    kept AS MATERIALIZED (SELECT id, ${KEPT} AS attributes, ${RECEIPT} AS receipt, ${FAILED} AS failed FROM spans WHERE rowid IN (SELECT at FROM sized WHERE total <= ?))
    SELECT id, failed, CASE WHEN length(CAST(attributes AS BLOB)) <= ? THEN attributes END AS attributes, CASE WHEN length(CAST(receipt AS BLOB)) <= ? THEN receipt END AS receipt FROM kept`)
    .all(runId, JSON.stringify([...byId.keys()]), L.MAX_ACQUIRED_PAYLOAD_BYTES, L.MAX_PAYLOAD_BYTES, L.MAX_PAYLOAD_BYTES) as Array<{ id: string; failed: number; attributes: string | null; receipt: string | null }>;
  for (const { id, failed, attributes, receipt } of rows) {
    const span = byId.get(id)!;
    if (failed) span.status = "ERROR";
    if (span.span_type === "LLM_GENERATION") span.reply = { attributes: span.unavailable!.attributes ? attributes : span.attributes, receipt: span.unavailable!.otlpEvidence ? receipt : span.otlp_evidence ?? null };
    else if (attributes !== null) { span.attributes = attributes; span.unavailable!.attributes = false; }
  }
}
