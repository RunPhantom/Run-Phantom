import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { redactText } from "../verification/serialization";
import { failureSignature, firstFailures, runFailureSignature, SIGNATURE_VERSION, withoutTraceback, type FailureFields, type FailureSignature, type TraceStep, type UngroupedReason } from "./failure-signature";
import type { RuleResult } from "./protocol";
import { FAILURE_DAYS, FAILURE_LIMITS as F, type FailurePattern, type FailurePatterns, type UngroupedRun } from "./standing-protocol";
import type { RunHead } from "./standing-runs";
import type { StandingStore } from "./standing-store";
import { EvaluationError } from "./validation-primitives";

const MAX_ATTRIBUTE_BYTES = 64 * 1024, MAX_OUTPUT_BYTES = 16 * 1024;
const FAILED_STEP_SQL = "EXISTS(SELECT 1 FROM spans e WHERE e.run_id=r.id AND e.status='ERROR')";
const FAILED_CHECK_SQL = `EXISTS(SELECT 1 FROM standing_results s JOIN standing_checks c ON c.id=s.check_id AND c.revision=s.revision WHERE s.run_id=r.id AND s.status='fail' AND json_extract(s.record,'$.writes')=a.writes)`;
const redact = (text: string) => redactText(text);

const REASONS: Record<UngroupedReason, string> = {
  tooFewFields: "The failing step recorded no message that can be compared safely.",
  tooLong: "The message is too long to compare.",
  cutShort: "The message was masked or cut short.",
  unreadable: "The message lost characters.",
  unclearStep: "It is unclear which step failed first.",
  unclearField: "The agent, step or error type is missing or masked.",
};

type Attributes = Record<string, unknown>;
const record = (text: string | null): Attributes => {
  if (!text) return {};
  try { const value: unknown = JSON.parse(text); return value && typeof value === "object" && !Array.isArray(value) ? value as Attributes : {}; } catch { return {}; }
};
const firstText = (attributes: Attributes, keys: readonly string[]) => keys.map(key => attributes[key]).find((value): value is string => typeof value === "string" && !!value.trim()) ?? null;
/** The error a tool returned as JSON. Plain output is not used: a tool can return ordinary text and still be marked as failed. */
function returnedError(output: string | null): string | null {
  const value = record(output), error = value.error;
  return typeof error === "string" && error.trim() ? error : error && typeof error === "object" && !Array.isArray(error) ? firstText(error as Attributes, ["message"]) : firstText(value, ["message", "reason", "detail"]);
}
interface EvidenceEvent { name?: unknown; attributes?: Array<{ key?: unknown; value?: { stringValue?: unknown } }> }
function exceptionType(evidence: string | null): string | null {
  const events = record(evidence).events;
  if (!Array.isArray(events)) return null;
  for (const event of events as EvidenceEvent[]) {
    const type = event?.name === "exception" && Array.isArray(event.attributes) ? event.attributes.find(item => item?.key === "exception.type")?.value?.stringValue : null;
    if (typeof type === "string" && type.trim()) return type;
  }
  return null;
}
interface SpanRow { id: string; parent: string | null; name: string; status: string | null; startedAt: number | null; attributes: string | null; oversized: number; output: string | null; evidence: string | null }
export function failureFields(span: Pick<SpanRow, "attributes" | "oversized" | "output" | "evidence">): FailureFields {
  // An unread message must not look like a message that was never there.
  if (span.oversized) return { errorClass: null, errorCode: null, httpStatus: null, message: "[TRUNCATED]" };
  const attributes = record(span.attributes);
  const type = firstText(attributes, ["error.type"]), statusType = type !== null && /^[1-9]\d\d$/.test(type);
  const http = attributes["http.response.status_code"] ?? attributes["http.status_code"] ?? (statusType ? Number(type) : null), httpStatus = typeof http === "string" && /^\d{3}$/.test(http) ? Number(http) : http;
  const code = ["error.code", "exception.code", "db.response.status_code", "rpc.grpc.status_code"].map(key => attributes[key]).find(value => typeof value === "string" || typeof value === "number") as string | number | undefined;
  return {
    // OpenTelemetry writes "_OTHER" when it has no name for the error.
    errorClass: type !== null && !statusType && type !== "_OTHER" ? type : firstText(attributes, ["exception.type"]) ?? exceptionType(span.evidence),
    errorCode: code ?? null, httpStatus: typeof httpStatus === "number" ? httpStatus : null,
    message: firstText(attributes, ["otel.status.message", "exception.message", "error.message", "ai.response.error"]) ?? returnedError(span.output),
  };
}

/** One line that fits a list. */
const inOneLine = (message: string) => { const line = message.replace(/\s+/g, " ").trim(), letters = [...line.slice(0, 1_200)]; return letters.length > 300 ? `${letters.slice(0, 299).join("").trimEnd()}…` : line; };
interface Failed { run: RunHead; signature: FailureSignature | null; checks: Array<NonNullable<FailurePattern["check"]> & { name: string }> }
type Mark = Map<string, number>;

export class FailurePatternReader {
  #signatures = new Map<string, { writes: number; agent: string | null; signature: FailureSignature }>();
  constructor(private readonly db: Database, private readonly checks: StandingStore, private readonly now: () => number = Date.now) {}
  forget(): void { this.#signatures.clear(); }
  /** A run that was deleted and sent again counts its writes from one again. */
  forgetRun(id: string): void { this.#signatures.delete(id); }

  #signature(run: RunHead): FailureSignature {
    const hit = this.#signatures.get(run.id);
    if (hit?.writes === run.writes && hit.agent === run.agent) return hit.signature;
    const signature = runFailureSignature(run.agent ?? "", this.#steps(run.id), redact);
    if (this.#signatures.size >= 2 * F.MAX_RUNS) this.#signatures.delete(this.#signatures.keys().next().value!);
    this.#signatures.set(run.id, { writes: run.writes, agent: run.agent, signature });
    return signature;
  }

  #steps(runId: string): TraceStep[] {
    const spans = this.db.query(`SELECT id,parent_span_id parent,name,status,start_time_ms startedAt,
      CASE WHEN status='ERROR' AND octet_length(attributes)<=${MAX_ATTRIBUTE_BYTES} THEN attributes END attributes,coalesce(octet_length(attributes)>${MAX_ATTRIBUTE_BYTES},0) oversized,
      CASE WHEN status='ERROR' AND octet_length(output_payload)<=${MAX_OUTPUT_BYTES} THEN output_payload END output,
      CASE WHEN status='ERROR' AND octet_length(otlp_evidence)<=${MAX_ATTRIBUTE_BYTES} THEN otlp_evidence END evidence
      FROM spans WHERE run_id=? LIMIT 5001`).all(runId) as SpanRow[];
    const none: FailureFields = { errorClass: null, errorCode: null, httpStatus: null, message: null };
    return spans.map((span): TraceStep => ({ id: span.id, parentId: span.parent, name: span.name, startedAt: span.startedAt, failed: span.status === "ERROR",
      ...(span.status === "ERROR" ? failureFields(span) : none) }));
  }

  #failed(from: number): { runs: Failed[]; total: number } {
    const where = `r.started_at>=? AND (${FAILED_STEP_SQL} OR ${FAILED_CHECK_SQL})`;
    const failed = this.checks.runs.select(where, [from]), heads = failed.slice(0, F.MAX_RUNS);
    const checks = new Map(this.checks.list().map(check => [check.id, check]));
    const results = this.db.query("SELECT check_id id,revision,record FROM standing_results WHERE run_id=? AND status='fail' AND json_extract(record,'$.writes')=?");
    const hasError = this.db.query("SELECT 1 FROM spans WHERE run_id=? AND status='ERROR' LIMIT 1");
    return { total: failed.length, runs: heads.map(run => ({ run, signature: hasError.get(run.id) ? this.#signature(run) : null,
      checks: (results.all(run.id, run.writes) as Array<{ id: string; revision: number; record: string }>).flatMap(row => {
        const check = checks.get(row.id);
        if (!check || check.revision !== row.revision) return [];
        return (JSON.parse(row.record) as { checks: RuleResult[] }).checks.flatMap((result, index) => result.status === "fail" && check.rules[index]
          ? [{ id: check.id, name: check.name, rule: check.rules[index], ...(check.rules[index].kind === "review" && typeof result.actual === "string" ? { problem: result.actual } : {}) }] : []);
      }) })) };
  }

  #marks(): Mark { return new Map((this.db.query("SELECT signature_key key,resolved_at at FROM failure_marks").all() as Array<{ key: string; at: number }>).map(row => [row.key, row.at])); }

  /** Every group in the period, most runs first, with the counts that say what is not in them. */
  #read(from: number): { groups: FailurePattern[]; scanned: number; total: number; ungrouped: UngroupedRun[] } {
    return this.db.transaction(() => {
      const { runs, total } = this.#failed(from), marks = this.#marks(), groups = new Map<string, FailurePattern>(), newest = new Map<string, number>(), times = new Map<string, string>(), ungrouped: UngroupedRun[] = [];
      const add = (run: RunHead, key: string, fields: Omit<FailurePattern, "key" | "signatureVersion" | "timeVaries" | "message" | "runs" | "firstSeen" | "lastSeen" | "exampleRunIds" | "state">, time = "") => {
        const group = groups.get(key);
        newest.set(key, Math.max(newest.get(key) ?? -Infinity, run.startedBy));
        if (!group) { times.set(key, time); groups.set(key, { key, signatureVersion: SIGNATURE_VERSION, ...fields, runs: 1, firstSeen: run.startedAt, lastSeen: run.startedAt, exampleRunIds: [run.id], state: "open" }); return; }
        group.runs++;
        if (times.get(key) !== time) group.timeVaries = true;
        group.firstSeen = Math.min(group.firstSeen, run.startedAt);
        group.lastSeen = Math.max(group.lastSeen, run.startedAt);
        if (group.exampleRunIds.length < F.MAX_EXAMPLES) group.exampleRunIds.push(run.id);
      };
      for (const { run, signature, checks } of runs) {
        if (signature?.grouped) {
          const { source, agent, step, errorClass, errorCode, httpStatus, pattern, messageUse, key, times: time } = signature;
          add(run, key, { source, agent, step, errorClass, errorCode, httpStatus, pattern, messageUse }, time);
        }
        const counted = new Set<string>();
        for (const { name, ...check } of checks) {
          const key = createHash("sha256").update(JSON.stringify([`standing-check:${SIGNATURE_VERSION}`, check.id, run.agent, check.rule, ...(check.problem === undefined ? [] : [check.problem])])).digest("hex");
          // The error itself already has a pattern, and that one says more than "a step failed".
          if (counted.has(key) || check.rule.kind === "errors" && signature?.grouped) continue;
          counted.add(key);
          add(run, key, { source: "standingCheck", agent: shownAgent(run.agent), step: name, errorClass: null, errorCode: null, httpStatus: null, pattern: null, messageUse: "absent", check });
        }
        if (signature && !signature.grouped) ungrouped.push({ runId: run.id, reason: REASONS[signature.reason] });
      }
      for (const group of groups.values()) {
        const resolvedAt = marks.get(group.key);
        // A run that had already started may still have used the old code, so only a later start shows that it came back.
        if (resolvedAt !== undefined) group.state = newest.get(group.key)! > resolvedAt ? "returned" : "resolved";
      }
      return { scanned: runs.length, total, ungrouped, groups: [...groups.values()].sort((a, b) => b.runs - a.runs || b.lastSeen - a.lastSeen || a.key.localeCompare(b.key)) };
    })();
  }

  /** `messages` adds what the newest run of each group recorded, if its messages could be compared. */
  report(days: FailurePatterns["days"], messages = false, now = this.now()): FailurePatterns {
    const from = now - days * 86_400_000, { groups, scanned, total, ungrouped } = this.#read(from);
    const shown = groups.slice(0, F.MAX_GROUPS);
    if (messages) for (const group of shown) {
      const message = group.messageUse === "compared" && group.exampleRunIds.length ? firstFailures(this.#steps(group.exampleRunIds[0]))?.[0].message : null;
      if (message) group.message = inOneLine(withoutTraceback(message));
    }
    const datedEarlier = this.checks.runs.select(`r.started_at<? AND a.last_at>=? AND (${FAILED_STEP_SQL} OR ${FAILED_CHECK_SQL})`, [from, from]).length;
    return { days, scannedRuns: scanned, failedRuns: total, ungrouped: ungrouped.length, hasMore: total > scanned || groups.length > F.MAX_GROUPS, groups: shown, ungroupedExamples: ungrouped.slice(0, F.MAX_EXAMPLES), datedEarlier };
  }
  mark(key: string, resolved: boolean, now = this.now()): FailurePattern {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new EvaluationError("Invalid error pattern");
    const find = () => this.#read(now - Math.max(...FAILURE_DAYS) * 86_400_000).groups.find(group => group.key === key);
    if (!find()) throw new EvaluationError("This error pattern is no longer in the last 30 days", 404);
    this.db.transaction(() => {
      if (!resolved) { this.db.query("DELETE FROM failure_marks WHERE signature_key=?").run(key); return; }
      this.db.query("INSERT INTO failure_marks(signature_key,resolved_at) VALUES(?,?) ON CONFLICT(signature_key) DO UPDATE SET resolved_at=excluded.resolved_at").run(key, now);
      this.db.query("DELETE FROM failure_marks WHERE signature_key IN (SELECT signature_key FROM failure_marks ORDER BY resolved_at DESC,signature_key LIMIT -1 OFFSET ?)").run(F.MAX_MARKS);
    }).immediate();
    return find()!;
  }
}

/** Applies the display rules of error groups to the agent name, whose text came from a trace. */
function shownAgent(agent: string | null): string {
  if (agent === null) return "Unknown agent";
  const shown = failureSignature({ source: "standingCheck", agent, step: "check", errorClass: null, errorCode: null, httpStatus: null, message: "failed" }, redact);
  return shown.grouped ? shown.agent : "{…}";
}
