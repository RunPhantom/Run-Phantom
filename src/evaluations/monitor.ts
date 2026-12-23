import { createHash } from "node:crypto";
import { getDrizzleDb } from "../db";
import { hasDuplicateJsonKeys } from "../json-keys";
import { runStatusSql } from "../run-status-sql";
import { isSampleRun } from "../sample-runs";
import { normalizeStoredSpan } from "../spans/normalize";
import { captureCompletion } from "../spans/normalized";
import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import { loadSnapshot } from "./loader";
import type { MonitorPreview, MonitorRequest, MonitorRow } from "./monitor-protocol";
import { PROMPT_ONLY_SQL } from "./prompt-run-evidence";
import { EVALUATION_LIMITS as L, type DatasetCase, type Snapshot } from "./protocol";
import { endingGap } from "./run-ending";
import { evaluateRule } from "./rules";
import { sanitizeInput } from "./snapshot";
import { canonicalCaseDefinitions, EvaluationError, fields, object, parseId, parseRule, parseVersion } from "./validation";

const LIMIT = { batch: 8, recent: 100, spans: 256, traceBytes: 256 * 1024, metadataBytes: 16 * 1024 };
const db = () => getDrizzleDb().$client;
const normalizedInput = (value: string) => value.replace(/\r\n/g, "\n");
const dotSegment = (id: string | null) => id === "." || id === "..";

export function parseMonitorRequest(body: unknown): MonitorRequest {
  const value = object(body, "monitor request");
  fields(value, ["datasetId", "version", "runIds", "samplePercent"], "monitor request");
  const { samplePercent, runIds } = value;
  if (samplePercent !== 10 && samplePercent !== 25 && samplePercent !== 50 && samplePercent !== 100) {
    throw new EvaluationError("Choose a sample of 10, 25, 50 or 100 percent");
  }
  if (!Array.isArray(runIds) || !runIds.length) throw new EvaluationError("Select at least one recent run");
  if (runIds.length > LIMIT.batch) throw new EvaluationError("Select at most eight recent runs", 413);
  const ids = Array.from({ length: runIds.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(runIds, String(index));
    if (!entry || !("value" in entry)) throw new EvaluationError("Select explicit run IDs");
    const id = parseId(entry.value);
    if (dotSegment(id)) throw new EvaluationError("Invalid run ID");
    return id;
  });
  if (new Set(ids).size !== ids.length) throw new EvaluationError("Select each run only once");
  return { datasetId: parseId(value.datasetId), version: parseVersion(value.version), samplePercent, runIds: ids };
}

/** Keep the same cohort across revisions, independent of request order and arrival time. */
export function monitorSample(datasetId: string, runId: string, percent: MonitorRequest["samplePercent"]): boolean {
  const bucket = createHash("sha256").update(JSON.stringify(["monitor-v1", datasetId, runId])).digest().readUInt32BE(0);
  return bucket / 2 ** 32 * 100 < percent;
}

function frozenCases(request: MonitorRequest): DatasetCase[] {
  const row = db().query(`SELECT CASE WHEN length(CAST(cases AS BLOB))<=? THEN cases END AS cases,
    CASE WHEN length(CAST(hash AS BLOB))=64 THEN hash END AS hash
    FROM evaluation_revisions WHERE dataset_id=? AND version=?`).get(L.MAX_FROZEN_EXPERIMENT, request.datasetId, request.version) as
    { cases: string | null; hash: string | null } | null;
  if (!row) throw new EvaluationError("Dataset revision not found", 404);
  if (row.cases === null) throw new EvaluationError("Dataset revision exceeds the monitor size limit", 413);
  try {
    const cases = strictEvidenceJson(row.cases, readerLimits({ maxDepth: 32 })) as DatasetCase[];
    if (!Array.isArray(cases) || !cases.length || cases.length > L.MAX_CASES ||
      new Set(cases.map(item => parseId(item.id))).size !== cases.length ||
      createHash("sha256").update(canonicalCaseDefinitions(cases)).digest("hex") !== row.hash) throw new Error();
    for (const item of cases) {
      if (item.input !== null && typeof item.input !== "string" || !Array.isArray(item.rules)
        || !item.rules.length || item.rules.length > L.MAX_RULES) throw new Error();
      item.rules = item.rules.map(parseRule);
    }
    return cases;
  } catch { throw new EvaluationError("Monitor requires a valid, nonempty frozen dataset revision", 409); }
}

const status = runStatusSql("r");
function recentFinished(ids: string[]): Set<string> {
  // Intersect after selecting the window. An explicit ID cannot reach older history. Prompt runs take no place in it, but one that was asked for gets its own reason.
  const chosen = ids.map(() => "?").join(",");
  const rows = db().query(`WITH agents AS (SELECT id,metadata FROM runs WHERE NOT ${PROMPT_ONLY_SQL} ORDER BY last_updated_at DESC, rowid DESC LIMIT ${LIMIT.recent}),
    recent AS MATERIALIZED (
      SELECT CASE WHEN length(CAST(id AS BLOB))<=512 AND coalesce(length(CAST(metadata AS BLOB)),0)<=${LIMIT.metadataBytes} THEN id END AS id,
        CASE WHEN length(CAST(metadata AS BLOB))<=${LIMIT.metadataBytes} THEN metadata END AS metadata
      FROM (SELECT * FROM agents UNION ALL SELECT id,metadata FROM runs WHERE id IN (${chosen}) AND ${PROMPT_ONLY_SQL})
    )
    SELECT r.id,r.metadata FROM recent r WHERE r.id IN (${chosen}) AND CASE
      WHEN r.metadata IS NOT NULL AND NOT json_valid(r.metadata) THEN 0
      WHEN r.metadata IS NOT NULL AND json_type(r.metadata)!='object' THEN 0
      WHEN EXISTS(SELECT 1 FROM spans WHERE run_id=r.id LIMIT 1 OFFSET ${LIMIT.spans}) THEN 0
      ELSE ${status.finished} AND ${status.replay} IS NULL END`).all(...ids, ...ids) as { id: string; metadata: string | null }[];
  return new Set(rows.filter(row => !isSampleRun(row) && !(row.metadata && hasDuplicateJsonKeys(row.metadata))).map(row => row.id));
}

function ambiguousJson(value: string | null): boolean {
  if (!value || !/^\s*(?:\{|\[)/.test(value)) return false;
  try { JSON.parse(value); } catch { return false; }
  return hasDuplicateJsonKeys(value);
}

// An adapter can select a preferred alias even when another SDK reports a different name.
function conflictingToolNames(attributes: string | null): boolean {
  if (!attributes) return false;
  const attrs = JSON.parse(attributes);
  const names = [attrs["ai.toolCall.name"], attrs["gen_ai.tool.name"], attrs["tool.name"], attrs["lk.function_tool.name"]];
  if (attrs["traceloop.span.kind"] === "tool") names.push(attrs["traceloop.entity.name"]);
  const declared = names.filter(value => value !== undefined);
  return new Set(declared).size > 1 || declared.some(name => typeof name !== "string" || !name.trim());
}

const payloadSizes = ["input_payload", "output_payload", "attributes", "otlp_evidence"]
  .map(column => `coalesce(length(CAST(${column} AS BLOB)),0)`);
const payloadSizeSql = `SELECT sum(${payloadSizes.join(" + ")}) AS bytes, max(max(${payloadSizes.join(", ")})) AS largest FROM spans WHERE run_id=?`;

function readableSnapshot(runId: string): Snapshot | null {
  const size = db().query(payloadSizeSql).get(runId) as { bytes: number; largest: number };
  if (size.bytes > LIMIT.traceBytes || size.largest > L.MAX_PAYLOAD_BYTES) return null;
  const spans = db().query(`SELECT attributes,
    CASE WHEN span_type='TOOL_CALL' OR (parent_span_id IS NULL AND span_type='AGENT_ROOT') THEN span_type END AS span_type,
    CASE WHEN span_type='TOOL_CALL' THEN input_payload END AS input_payload
    FROM spans WHERE run_id=?`).all(runId) as { attributes: string | null; span_type: string | null; input_payload: string | null }[];
  for (const span of spans) {
    if (ambiguousJson(span.attributes)) return null;
    if (!span.span_type) continue;
    const root = span.span_type === "AGENT_ROOT";
    if (root && span.attributes && Buffer.byteLength(span.attributes) > LIMIT.metadataBytes) return null;
    try {
      // A captured hook may look finished in SQL while its runtime completion is unverified.
      const match = normalizeStoredSpan({ ...span, name: "", output_payload: null });
      if (root) {
        if (captureCompletion(match.normalized.capture)) return null;
      } else if (conflictingToolNames(span.attributes) || ambiguousJson(span.input_payload ?? match.inputPayload ?? null)) return null;
    } catch { return null; }
  }
  const snapshot = loadSnapshot(runId);
  if (!snapshot.complete || snapshot.input === null || ambiguousJson(snapshot.input)
    || snapshot.tools.some(tool => !tool.name || tool.name.trim() !== tool.name)) return null;
  // Duplicate keys leave the response unreadable, but not the errors and tools around it.
  if (ambiguousJson(snapshot.output.value)) snapshot.output.complete = false;
  return snapshot;
}

/**
 * A failed check stands on its own evidence, even in a crashed run. A pass needs all of it. A missing model call damages
 * nothing that was recorded: tool checks are already inconclusive then, and the other checks do not depend on it.
 */
function canPass({ output, toolsComplete, modelCallMissing, metrics, redacted, truncated }: Snapshot): boolean {
  return output.complete && (toolsComplete || modelCallMissing === true) && metrics.errorSpans !== null && !redacted && !truncated;
}

function checkRun(runId: string, cases: DatasetCase[], eligible: boolean, request: MonitorRequest): MonitorRow {
  const row: MonitorRow = { runId, caseId: null, status: "inconclusive", sourceSpanId: null, checked: 0, total: 0,
    reason: "A recent, complete capture with a usable input is required." };
  if (!eligible) return row;
  if (!monitorSample(request.datasetId, runId, request.samplePercent)) {
    return { ...row, status: "sampled_out", reason: "Outside the selected sample." };
  }
  let snapshot: Snapshot | null;
  try { snapshot = readableSnapshot(runId); }
  catch (error) { if (error instanceof EvaluationError) return row; throw error; }
  if (!snapshot || snapshot.input === null) return row;
  if (snapshot.origin === "promptRun") return { ...row, reason: "A prompt run never ran your agent." };
  row.sourceSpanId = snapshot.output.spanId;
  const input = normalizedInput(snapshot.input);
  const matches = cases.filter(item => item.input !== null && normalizedInput(item.input) === input);
  if (!matches.length) return { ...row, status: "unmatched", reason: "No case has this exact input." };
  if (matches.length > 1) return { ...row, reason: "Several cases share this input. Assign the run manually in an experiment." };
  const item = matches[0];
  if (item.sourceRedacted || item.sourceTruncated || sanitizeInput(item.input) !== item.input) return row;
  row.caseId = item.id; row.total = item.rules.length;
  const checks = item.rules.flatMap((rule, index) => rule.kind === "rubric" ? [] : [{ rule, index, ...evaluateRule(rule, snapshot) }]);
  row.checked = checks.length;
  const failure = checks.find(check => check.status === "fail");
  const unresolved = checks.find(check => check.status === "inconclusive");
  const witness = failure ?? unresolved ?? checks.find(check => check.spanIds.length);
  row.sourceSpanId = witness?.spanIds[0] ?? row.sourceSpanId;
  if (failure) {
    const rule = failure.rule;
    if (rule.kind === "errors") {
      const first = db().query("SELECT id FROM spans WHERE run_id=? AND upper(status)='ERROR' ORDER BY parent_span_id IS NULL, start_time_ms, id LIMIT 1")
        .get(runId) as { id: string } | null;
      row.sourceSpanId = first?.id ?? snapshot.tools.find(tool => tool.error)?.spanId ?? row.sourceSpanId;
    } else if (rule.kind === "tools" && rule.operation === "forbidden") {
      row.sourceSpanId = snapshot.tools.find(tool => rule.names.includes(tool.name))?.spanId ?? row.sourceSpanId;
    }
    return { ...row, status: "fail", reason: "Check " + (failure.index + 1) + " failed." };
  }
  if (unresolved) return { ...row, reason: endingGap(snapshot) ?? "Check " + (unresolved.index + 1) + " lacks enough recorded evidence." };
  if (row.checked < row.total) return { ...row, reason: "Model checks were skipped. Run an experiment to grade them." };
  if (!canPass(snapshot)) return { ...row, reason: "No check failed, but a pass needs the complete response and trace." };
  return { ...row, status: "pass", reason: "Every check passed." };
}

/** A single read transaction pins the revision, capture window and evidence for this batch. */
export function previewMonitor(body: unknown): MonitorPreview {
  const request = parseMonitorRequest(body);
  return getDrizzleDb().transaction(() => {
    const cases = frozenCases(request), eligible = recentFinished(request.runIds);
    const { datasetId, version, samplePercent } = request;
    const rows = request.runIds.map(id => {
      const row = checkRun(id, cases, eligible.has(id), request);
      if (dotSegment(row.sourceSpanId)) row.sourceSpanId = null;
      return row;
    });
    return { datasetId, version, samplePercent, rows };
  });
}
