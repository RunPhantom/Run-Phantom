import type { Database } from "bun:sqlite";
import type { EvidenceAttribute, OtlpEvidence } from "../spans/otlp-evidence";
import { redactText } from "../verification/serialization";
import { runFailureSignature, type FailureSignature, type TraceStep } from "./failure-signature";

const MAX_STEPS = 5000;
const textOf = (attributes: readonly EvidenceAttribute[], ...keys: string[]): string | null => {
  for (const key of keys) {
    const value = attributes.find(item => item.key === key)?.value;
    if (value && "stringValue" in value) return value.stringValue;
    if (value && "intValue" in value) return value.intValue;
  }
  return null;
};

/** Null when no step failed. What was not recorded stays null, and then the signature says that it cannot be compared. */
export function readRunFailure(database: Database, runId: string, agent: string): FailureSignature | null {
  const rows = database.query(`SELECT id,parent_span_id parent,name,start_time_ms started,upper(coalesce(status,'')) status,
    CASE WHEN length(CAST(otlp_evidence AS BLOB))<=262144 THEN otlp_evidence END evidence FROM spans WHERE run_id=? LIMIT ?`)
    .all(runId, MAX_STEPS + 1) as Array<{ id: string; parent: string | null; name: string | null; started: number | null; status: string; evidence: string | null }>;
  if (!rows.some(row => row.status === "ERROR")) return null;
  const steps = rows.map((row): TraceStep => {
    const failed = row.status === "ERROR", step = { id: row.id, parentId: row.parent || null, name: row.name ?? "", startedAt: row.started, failed, errorClass: null, errorCode: null, httpStatus: null, message: null };
    if (!failed || !row.evidence) return step;
    let evidence: OtlpEvidence;
    try { evidence = JSON.parse(row.evidence) as OtlpEvidence; } catch { return step; }
    // The last one ended the step. Earlier ones may have been handled.
    const thrown = evidence.events.filter(event => event.name === "exception").at(-1)?.attributes ?? [], http = Number(textOf(evidence.attributes, "http.response.status_code", "http.status_code") ?? NaN);
    return { ...step, errorClass: textOf(thrown, "exception.type") ?? textOf(evidence.attributes, "error.type"), message: textOf(thrown, "exception.message") ?? evidence.status?.message ?? null,
      httpStatus: Number.isInteger(http) && http >= 100 && http <= 999 ? http : null };
  });
  return runFailureSignature(agent, steps, redactText);
}
