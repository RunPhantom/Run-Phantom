import { getDrizzleDb } from "../db";
import { VerificationHttpError } from "./bridge";
import { boundControlSource } from "./build/source";
import { evaluatePredicate, hasUnavailableValue, structurallyEqual } from "./predicates";
import { BUSINESS_CAPABILITY, VERIFICATION_LIMITS as L, type BusinessPredicate, type RuntimeEvent,
  type VerificationCheckContext, type VerificationReportContext } from "./protocol";
import type { RunOutcomeCheck, RunOutcomes } from "./run-outcome-types";
import { sanitizeWithReport } from "./serialization";
import { selectPath } from "./state-select";
import { parseBrowserMessage, parseCoverage, parsePredicate, validateOrigin } from "./validation";

const REPORT_LIMIT = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Receipt = { id: string; session_id: string; created_at: number; status: string; context: string; evidence: string };

function displayValue(value: unknown): string | null {
  if (value !== null && typeof value === "object") return null;
  const safe = sanitizeWithReport(value);
  if (safe.redacted || safe.truncation || hasUnavailableValue(safe.value)) return null;
  const text = JSON.stringify(safe.value);
  return Buffer.byteLength(text) <= 512 ? text : null;
}

// The bridge adds a cursor and copies request metadata onto the body after validating the wire event.
function validReceipt(events: RuntimeEvent[], check: VerificationCheckContext, contract: BusinessPredicate): boolean {
  if (!Array.isArray(events) || events.length < 3 || events.length > 4 || hasUnavailableValue(events)) return false;
  const [start, headers, body, witness] = events;
  if (start.actionId !== undefined && !UUID.test(start.actionId)) return false;
  if (check.controlSource) {
    const source = boundControlSource(check.controlSource);
    if (!source || source.actionId !== start.actionId || source.generation !== check.generation
      || source.commandCursor !== check.since || source.cursor >= start.t) return false;
  }
  if (start.type !== "network.start" || headers.type !== "network" || body.type !== "network.body"
    || start.t >= headers.t || headers.t >= body.t || body.data.status !== headers.data.status
    || start.data.initiator !== headers.data.initiator || typeof headers.data.status !== "number"
    || headers.data.status < 100 || headers.data.ok !== (headers.data.status >= 200 && headers.data.status < 400)
    || body.data.state !== "complete" || body.data.source !== "sdk-reported" || typeof body.data.format !== "string"
    || !body.data.bytes || !body.data.chunks
    || witness && (witness.type !== contract.witness?.kind || witness.t <= start.t || witness.t === headers.t || witness.t === body.t)) return false;
  for (const { t, ...event } of events) {
    if (!Number.isSafeInteger(t) || t <= check.since || t > check.through || event.truncated || event.actionId !== start.actionId) return false;
    if (event.type.startsWith("network") && (event.data.requestId !== start.data.requestId
      || event.data.url !== start.data.url || event.data.method !== start.data.method)) return false;
    if (event.type === "network.body") {
      const { status: _status, method: _method, url: _url, ...data } = event.data;
      event.data = data;
    }
    parseBrowserMessage({ type: "event", event });
  }
  return true;
}

function recheck(row: Receipt, context: VerificationReportContext, check: VerificationCheckContext,
  contract: BusinessPredicate): RunOutcomeCheck {
  const outcome: RunOutcomeCheck = {
    reportId: row.id, createdAt: row.created_at, origin: validateOrigin(context.origin),
    operationId: contract.operationId, phase: contract.phase, path: contract.path,
    status: "inconclusive", expected: displayValue(contract.equals), observed: null, conflicting: false,
    reason: "The saved check lacks a complete, consistent request record. Review the original report or check again in a sandbox.",
  };
  if (context.execution || context.executionOmitted || check.status !== row.status || check.step !== 1 || check.complete !== true || check.settled !== true
    || check.coverage?.network !== true || check.dropped !== 0 || context.quietMs !== L.QUIET_MS
    || !Number.isSafeInteger(check.generation) || check.generation < 1 || !Number.isSafeInteger(check.since)
    || check.since < 0 || !Number.isSafeInteger(check.through)) return outcome;

  const events: RuntimeEvent[] = JSON.parse(row.evidence);
  if (JSON.stringify(events) !== row.evidence || !validReceipt(events, check, contract)) return outcome;
  const result = evaluatePredicate(contract, {
    events, coverage: parseCoverage(check.coverage), complete: true, settled: true,
    capabilities: [BUSINESS_CAPABILITY], actionId: events[0].actionId,
  });
  // Replaying a retained subset can never upgrade the live check's original verdict.
  if (result.status !== check.status) return outcome;
  outcome.reason = result.reason;
  if (result.status === "inconclusive") return outcome;
  outcome.status = result.status;
  outcome.httpStatus = events[1].data.status as number;
  const field = selectPath(events[2].data.body, contract.path);
  if (field.found) outcome.observed = displayValue(field.value);
  return outcome;
}

export function listRunOutcomes(runId: string): RunOutcomes {
  const db = getDrizzleDb();
  return db.transaction(() => {
    const run = db.$client.query("SELECT started_at FROM runs WHERE id=?").get(runId) as { started_at: number } | null;
    if (!run) throw new VerificationHttpError(404, "The linked run is no longer available");
    // Select the window by row ID before loading large evidence and context fields.
    const rows = db.$client.query(`SELECT
      CASE WHEN length(CAST(id AS BLOB))=36 THEN id END AS id,
      CASE WHEN length(CAST(session_id AS BLOB))=36 THEN session_id END AS session_id,
      created_at, CASE WHEN status IN ('pass','fail','inconclusive') THEN status END AS status,
      CASE WHEN length(CAST(context AS BLOB))<=? THEN context END AS context,
      CASE WHEN length(CAST(evidence AS BLOB))<=? THEN evidence END AS evidence
      FROM verification_reports WHERE rowid IN (
        SELECT rowid FROM verification_reports WHERE run_id=? AND flow_id IS NULL
        ORDER BY created_at DESC, id DESC LIMIT ?
      ) ORDER BY created_at DESC, verification_reports.id DESC`).all(L.MAX_CONTEXT_BYTES, L.MAX_EVIDENCE_BYTES, runId, REPORT_LIMIT + 1) as Receipt[];
    const result: RunOutcomes = { runId, reportsInspected: Math.min(rows.length, REPORT_LIMIT),
      hasOlderReports: rows.length > REPORT_LIMIT, unavailable: 0, checks: [] };
    const contracts: BusinessPredicate[] = [];
    for (const row of rows.slice(0, REPORT_LIMIT)) {
      try {
        const context: VerificationReportContext = JSON.parse(row.context);
        if (!UUID.test(row.id) || !UUID.test(row.session_id) || !Number.isSafeInteger(row.created_at)
          || row.created_at < run.started_at || !row.status || !row.evidence || !context || JSON.stringify(context) !== row.context
          || context.redacted !== false || context.truncated !== false || !Array.isArray(context.checks) || context.checks.length !== 1) {
          result.unavailable++;
          continue;
        }
        const check = context.checks[0];
        const contract = parsePredicate(check.predicate);
        if (contract.kind !== "business-response") continue;
        if (hasUnavailableValue(contract) || typeof contract.phase !== "string") { result.unavailable++; continue; }
        const outcome = recheck(row, context, check, contract);
        result.checks.forEach((other, index) => {
          if (other.origin === outcome.origin && other.status !== "inconclusive" && outcome.status !== "inconclusive"
            && other.status !== outcome.status && structurallyEqual(contracts[index], contract)) {
            other.conflicting = outcome.conflicting = true;
          }
        });
        result.checks.push(outcome);
        contracts.push(contract);
      } catch {
        result.unavailable++;
      }
    }
    return result;
  });
}
