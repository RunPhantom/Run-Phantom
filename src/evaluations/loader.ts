import { getDrizzleDb } from "../db";
import { EVALUATION_LIMITS as L, type SnapshotRun, type SnapshotSpan } from "./protocol";
import { snapshotRun, sanitizeSnapshotText } from "./snapshot";
import { parseId, EvaluationError } from "./validation";

export interface SnapshotBudget { remainingSpans: number; remainingBytes: number }

function assertSpanBounds(runId: string, budget?: SnapshotBudget): void {
  const db = getDrizzleDb().$client;
  const limit = Math.min(L.MAX_SPANS, budget?.remainingSpans ?? L.MAX_SPANS);
  const count = db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM spans WHERE run_id = ? LIMIT ?)").get(runId, limit + 1) as { n: number };
  if (count.n > limit) throw new EvaluationError("Trace exceeds the evaluation span limit", 413);
  if (budget) budget.remainingSpans -= count.n;
  const oversizedIds = db.query(`SELECT COUNT(*) AS n FROM spans WHERE run_id = ? AND
    (length(id) > 128 OR length(parent_span_id) > 128 OR length(CAST(id AS BLOB)) > 512 OR length(CAST(parent_span_id AS BLOB)) > 512)`).get(runId) as { n: number };
  if (oversizedIds.n) throw new EvaluationError("Trace identity exceeds the evaluation acquisition limit", 413);
}

/** Response choices use the same exact-identity limits, without loading any trace payload. */
export function listResponseSpans(runId: string): { spans: Array<{ id: string; name: string; spanType: string | null }>; truncated: boolean } {
  parseId(runId); const db = getDrizzleDb();
  return db.transaction(() => {
    if (!db.$client.query("SELECT 1 FROM runs WHERE id=?").get(runId)) throw new EvaluationError("Run not found", 404);
    assertSpanBounds(runId);
    const rows = db.$client.query(`SELECT id,
      CASE WHEN length(CAST(name AS BLOB)) <= 4096 THEN name ELSE NULL END AS name,
      CASE WHEN length(CAST(span_type AS BLOB)) <= 128 THEN span_type ELSE NULL END AS span_type,
      COALESCE(length(CAST(span_type AS BLOB)) > 128,0) AS type_withheld
      FROM spans WHERE run_id=? ORDER BY start_time_ms,id`).all(runId) as Array<{ id: string; name: string | null; span_type: string | null; type_withheld: number }>;
    let truncated = false;
    const spans = rows.map((row) => {
      parseId(row.id);
      const name = sanitizeSnapshotText(row.name), type = sanitizeSnapshotText(row.span_type);
      truncated ||= row.name === null || !!row.type_withheld || name.redacted || name.truncated || (name.value?.length ?? 0) > 200 || type.redacted || type.truncated;
      return { id: row.id, name: (name.value ?? "[UNAVAILABLE]").slice(0, 200), spanType: type.value };
    });
    return { spans, truncated };
  });
}

/** Exporters repeat the tool result among the attributes. A large one must not hide the name of the tool beside it. */
const RESULT_ATTRIBUTES = ["ai.toolCall.result", "gen_ai.tool.call.result", "traceloop.entity.output", "runphantom.output", "tool.output", "output.value", "lk.function_tool.output"];
/** A long prompt must not hide the short reply beside it. The input is stored on its own. */
const PROMPTS = ["gen_ai.input.messages", "gen_ai.system_instructions", "gen_ai.tool.definitions", "gen_ai.prompt", "ai.prompt", "ai.prompt.*", "input.value", "traceloop.entity.input", "runphantom.input",
  "gen_ai.prompt.*", "llm.input_messages.*", "llm.prompts.*", "llm.tools.*", "llm.request.functions.*", "lk.chat_ctx"];
const WITHOUT_PROMPTS = `(SELECT json_group_object(key, CASE type WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') WHEN 'object' THEN json(value) WHEN 'array' THEN json(value) ELSE value END)
  FROM json_each(attributes) WHERE NOT (${PROMPTS.map(key => `key GLOB '${key}'`).join(" OR ")}))`;
const KEPT = `CASE WHEN COALESCE(length(CAST(attributes AS BLOB)), 0) <= ? THEN attributes WHEN NOT json_valid(attributes) THEN attributes WHEN json_type(attributes) IS NOT 'object' THEN attributes
  WHEN span_type = 'TOOL_CALL' THEN json_remove(attributes, ${RESULT_ATTRIBUTES.map(key => `'$."${key}"'`).join(", ")}) WHEN span_type = 'LLM_GENERATION' THEN ${WITHOUT_PROMPTS} ELSE attributes END`;
/** The receipt repeats the attributes of the step. Its events and counts still matter when those are long. */
const EVIDENCE = `CASE WHEN COALESCE(length(CAST(otlp_evidence AS BLOB)), 0) <= ? THEN otlp_evidence WHEN NOT json_valid(otlp_evidence) THEN otlp_evidence WHEN span_type IS NOT 'LLM_GENERATION' THEN otlp_evidence
  ELSE json_replace(otlp_evidence, '$.attributes', json('[]')) END`;
/** GenAI tools report a failure inside the result, which is too large to read here. */
const LARGE_RESULT = `json_extract(attributes, '$."gen_ai.tool.call.result"')`;
// Nested, because only CASE promises that text which is not JSON never reaches a function that rejects it.
const LARGE_ERROR = `CASE WHEN NOT (span_type = 'TOOL_CALL' AND length(CAST(attributes AS BLOB)) > ?) THEN 0 WHEN NOT json_valid(attributes) THEN 0
  WHEN json_extract(attributes, '$."gen_ai.operation.name"') IS NOT 'execute_tool' THEN 0 WHEN json_type(attributes, '$."gen_ai.tool.call.result"') IS NOT 'text' THEN 0
  WHEN NOT json_valid(${LARGE_RESULT}) THEN 0 ELSE json_type(${LARGE_RESULT}, '$.isError') IS 'true' END`;

/** Withhold oversized payloads in SQLite before any JavaScript string or normalizer sees them. */
export function loadSnapshot(runId: string, outputSpanId?: string, budget?: SnapshotBudget, expectedUpdatedAt?: number) {
  parseId(runId); if (outputSpanId !== undefined) parseId(outputSpanId);
  const db = getDrizzleDb();
  return db.transaction(() => {
    const run = db.$client.query(`SELECT id,
      CASE WHEN length(CAST(name AS BLOB)) <= 4096 THEN name ELSE NULL END AS name,
      CASE WHEN length(CAST(display_name AS BLOB)) <= 4096 THEN display_name ELSE NULL END AS display_name,
      CASE WHEN length(CAST(event_name AS BLOB)) <= 4096 THEN event_name ELSE NULL END AS event_name,
      started_at, last_updated_at FROM runs WHERE id = ?`).get(runId) as SnapshotRun | null;
    if (!run) throw new EvaluationError("Run not found", 404);
    if (expectedUpdatedAt !== undefined && run.last_updated_at !== expectedUpdatedAt) {
      throw new EvaluationError("A selected run changed. Refresh matches and preview the run again.", 409);
    }
    assertSpanBounds(runId, budget);
    const size = db.$client.query(`SELECT COALESCE(SUM(
      CASE WHEN length(CAST(input_payload AS BLOB)) <= ? THEN length(CAST(input_payload AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(output_payload AS BLOB)) <= ? THEN length(CAST(output_payload AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(kept AS BLOB)) <= ? THEN length(CAST(kept AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(evidence AS BLOB)) <= ? THEN length(CAST(evidence AS BLOB)) ELSE 0 END +
      length(CAST(id AS BLOB)) + length(CAST(run_id AS BLOB)) + COALESCE(length(CAST(parent_span_id AS BLOB)), 0) +
      CASE WHEN length(CAST(name AS BLOB)) <= 4096 THEN length(CAST(name AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(model AS BLOB)) <= 4096 THEN length(CAST(model AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(provider AS BLOB)) <= 4096 THEN length(CAST(provider AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(status AS BLOB)) <= 128 THEN length(CAST(status AS BLOB)) ELSE 0 END +
      CASE WHEN length(CAST(span_type AS BLOB)) <= 128 THEN length(CAST(span_type AS BLOB)) ELSE 0 END), 0) AS bytes
      FROM (SELECT *, ${KEPT} AS kept, ${EVIDENCE} AS evidence FROM spans WHERE run_id = ?)`).get(...Array(6).fill(L.MAX_PAYLOAD_BYTES), runId) as { bytes: number };
    if (size.bytes > L.MAX_ACQUIRED_PAYLOAD_BYTES) throw new EvaluationError("Trace payloads exceed the bounded evaluation acquisition limit", 413);
    // Multiple reads share one allowance. A later normalization failure cannot refund an acquired payload.
    if (budget) {
      const bytes = size.bytes + [run.id, run.name, run.display_name, run.event_name]
        .reduce<number>((total, value) => total + Buffer.byteLength(value ?? ""), 0);
      if (bytes > budget.remainingBytes) throw new EvaluationError("Trace selection exceeds the evaluation acquisition limit", 413);
      budget.remainingBytes -= bytes;
    }
    const rows = db.$client.query(`SELECT id, run_id, parent_span_id,
      CASE WHEN length(CAST(name AS BLOB)) <= 4096 THEN name ELSE '[TRUNCATED]' END AS name,
      CASE WHEN length(CAST(span_type AS BLOB)) <= 128 THEN span_type ELSE NULL END AS span_type,
      CASE WHEN large_error THEN 'ERROR' WHEN length(CAST(status AS BLOB)) <= 128 THEN status ELSE NULL END AS status,
      CASE WHEN length(CAST(model AS BLOB)) <= 4096 THEN model ELSE NULL END AS model,
      CASE WHEN length(CAST(provider AS BLOB)) <= 4096 THEN provider ELSE NULL END AS provider,
      start_time_ms, end_time_ms, duration_ms, input_tokens, output_tokens,
      CASE WHEN length(CAST(input_payload AS BLOB)) <= ? THEN input_payload ELSE NULL END AS input_payload,
      CASE WHEN length(CAST(output_payload AS BLOB)) <= ? THEN output_payload ELSE NULL END AS output_payload,
      CASE WHEN length(CAST(kept AS BLOB)) <= ? THEN kept ELSE NULL END AS attributes,
      CASE WHEN length(CAST(evidence AS BLOB)) <= ? THEN evidence ELSE NULL END AS otlp_evidence,
      COALESCE(length(CAST(input_payload AS BLOB)) > ?, 0) AS input_unavailable,
      COALESCE(length(CAST(output_payload AS BLOB)) > ?, 0) AS output_unavailable,
      COALESCE(length(CAST(kept AS BLOB)) > ?, 0) AS attributes_unavailable,
      COALESCE(length(CAST(evidence AS BLOB)) > ?, 0) AS otlp_unavailable
      FROM (SELECT *, ${KEPT} AS kept, ${EVIDENCE} AS evidence, ${LARGE_ERROR} AS large_error FROM spans WHERE run_id = ?)`).all(...Array(11).fill(L.MAX_PAYLOAD_BYTES), runId) as Array<SnapshotSpan & { input_unavailable: number; output_unavailable: number; attributes_unavailable: number; otlp_unavailable: number }>;
    const spans: SnapshotSpan[] = rows.map(({ input_unavailable, output_unavailable, attributes_unavailable, otlp_unavailable, ...span }) => ({
      ...span, unavailable: { input: !!input_unavailable, output: !!output_unavailable, attributes: !!attributes_unavailable, otlpEvidence: !!otlp_unavailable } }));
    if (outputSpanId !== undefined && !spans.some((span) => span.id === outputSpanId)) throw new EvaluationError("Selected output span does not belong to this exact run", 400);
    return snapshotRun(run, spans, outputSpanId);
  });
}
