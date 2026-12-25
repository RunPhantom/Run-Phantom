import { getDrizzleDb, runInTransaction } from "../db";
import { readRows } from "../db/read-rows";
import { buildCostAnalyticsReport, type CostAnalyticsReport } from "../team/pricing";
import { PROJECT_ATTRIBUTES_ABOVE_BYTES, shortAttributesSql } from "./attribute-projection";
import { ANALYTICS_LIMITS, CostAnalyticsError, parseCostAnalyticsRequest, type AnalyticsSpan } from "./analytics";

/** Model call attributes SQLite may scan in one request, which holds up the daemon while it runs. */
const SCANNED_ATTRIBUTE_BYTES = 512 * 1024 * 1024;
const tooLarge = () => new CostAnalyticsError("too_large", "Cost analytics exceeds a complete-population limit; select a smaller window");

/** Every selected run supplies full ancestry, including parents outside the time window. */
export function getLocalCostAnalytics(input: unknown): CostAnalyticsReport {
  const request = parseCostAnalyticsRequest(input);
  return runInTransaction(() => {
    const db = getDrizzleDb().$client;
    const selection = `run_id IN (SELECT DISTINCT run_id FROM spans WHERE span_type='LLM_GENERATION' AND ((start_time_ms>=? AND start_time_ms<?) OR start_time_ms IS NULL OR start_time_ms<0 OR start_time_ms>8640000000000000))`;
    // Only a model call's attributes are read, and never its prompt, so a busy day is not refused for the text it captured.
    const attributes = `CASE WHEN span_type='LLM_GENERATION' THEN CASE WHEN octet_length(attributes)>${PROJECT_ATTRIBUTES_ABOVE_BYTES} THEN ${shortAttributesSql("attributes")} ELSE attributes END END`;
    const identityBytes = ["'local'", "run_id", "id", "parent_span_id", "span_type", "model", "provider"].map(field => `length(CAST(COALESCE(${field},'') AS BLOB))`).join("+");
    const size = db.query(`SELECT COUNT(*) AS n,COALESCE(SUM(${identityBytes}),0) AS bytes,COALESCE(SUM(CASE WHEN span_type='LLM_GENERATION' THEN octet_length(attributes) END),0) AS scanned FROM spans WHERE ${selection}`).get(request.from, request.to) as { n: number; bytes: number; scanned: number };
    if (!Number.isSafeInteger(size.n) || !Number.isSafeInteger(size.bytes) || size.n > ANALYTICS_LIMITS.spans || size.bytes > ANALYTICS_LIMITS.projectionBytes || size.scanned > SCANNED_ATTRIBUTE_BYTES) throw tooLarge();
    const spans: AnalyticsSpan[] = [];
    let attributeBytes = 0;
    for (const span of readRows<AnalyticsSpan>(db, `SELECT 'local' AS projectId,run_id AS runId,id,parent_span_id AS parentSpanId,span_type AS kind,start_time_ms AS startedAt,end_time_ms AS endedAt,model,provider,input_tokens AS inputTokens,output_tokens AS outputTokens,${attributes} AS attributes FROM spans WHERE ${selection} ORDER BY run_id,id`, request.from, request.to)) {
      attributeBytes += span.attributes === null ? 0 : Buffer.byteLength(span.attributes);
      if (attributeBytes > ANALYTICS_LIMITS.attributeBytes || size.bytes + attributeBytes > ANALYTICS_LIMITS.projectionBytes) throw tooLarge();
      spans.push(span);
    }
    return buildCostAnalyticsReport({ kind: "local", projectId: "local" }, spans, request, Date.now());
  });
}
