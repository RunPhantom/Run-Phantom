import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getReplayTraces } from "../replay-map";
import type { TraceState } from "./execution-protocol";
import type { CaseResult, Experiment } from "./protocol";
import { aggregate } from "./service";
import { amendExperiment, getExperimentRecord } from "./store";
import { EvaluationError } from "./validation";

export const LATE_STEPS = "The trace changed after it was graded, so this result is unknown.";

/** At most two runs per source. Two claims are enough to prove a conflict. */
export function claimsOf(db: Database, attemptId: string): Set<string> {
  return new Set([...(db.query("SELECT id FROM runs WHERE event_id=? LIMIT 2").all(attemptId) as Array<{ id: string }>).map(row => row.id), ...getReplayTraces(attemptId)]);
}

/** Of the content and not of the times, because a step that is sent again with another answer keeps its own times. */
export function traceState(db: Database, runId: string): TraceState | null {
  const hash = createHash("sha256");
  let spanCount = 0;
  for (const row of db.query(`SELECT id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,model,provider,input_tokens,output_tokens,input_payload,output_payload,attributes,otlp_evidence
    FROM spans WHERE run_id=? ORDER BY id`).values(runId)) { spanCount++; hash.update(JSON.stringify(row)); }
  return spanCount ? { spanCount, digest: hash.digest("hex") } : null;
}

export interface GradedTrace extends TraceState { runId: string; attemptId: string }
/** False for a deleted run, which leaves nothing newer to look at. */
export function changedSince(db: Database, { runId, attemptId, digest }: GradedTrace): boolean {
  if ([...claimsOf(db, attemptId)].some(id => id !== runId)) return true;
  const now = traceState(db, runId);
  return now !== null && now.digest !== digest;
}

/** Graded runs whose trace has more or fewer steps, or other failures, than when it was graded. A result never changes by itself, so its reader has to know. */
export function changedRuns(db: Database, { results }: Experiment): string[] {
  const count = db.query("SELECT count(*) spans,coalesce(sum(status='ERROR'),0) errors FROM spans WHERE run_id=?");
  return [...new Set(results.filter(({ runId, snapshot }) => {
    const now = count.get(runId) as { spans: number; errors: number };
    return now.spans > 0 && (snapshot.spanCount !== undefined && now.spans !== snapshot.spanCount || snapshot.metrics.errorSpans !== null && now.errors > snapshot.metrics.errorSpans);
  }).map(result => result.runId))];
}

const unfinished = ({ status }: Pick<Experiment, "status">) => status === "queued" || status === "running";
/** Changes the experiment and returns true when a finished result was still standing. */
export function takeBack(experiment: Experiment, affected: (result: CaseResult) => boolean): boolean {
  if (unfinished(experiment)) return false;
  const results = experiment.results.filter(result => affected(result) && (result.snapshot.complete || result.checks.some(check => check.reason !== LATE_STEPS)));
  for (const result of results) {
    result.snapshot = { ...result.snapshot, complete: false, warnings: [...result.snapshot.warnings, LATE_STEPS] };
    // What the judge used stays on record, because it was spent. Its answers were about another state of the trace.
    result.checks = result.checks.map(({ requirements: _requirements, ...check }) => ({ ...check, ...(check.source === "llm" ? { actual: null } : {}), status: "inconclusive", score: null, reason: LATE_STEPS }));
  }
  if (results.length) aggregate(experiment);
  return results.length > 0;
}
/**
 * Saves that in the experiment and in every regrade of its evidence. Returns false while one of them is still being
 * graded. Call it again after that.
 */
export function withdrawResults(db: Database, experimentId: string, caseIds: ReadonlySet<string>): boolean {
  return db.transaction(() => {
    const seen = new Set<string>(), open = [experimentId];
    let done = true;
    for (let id = open.pop(); id !== undefined; id = open.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      open.push(...(db.query("SELECT id FROM evaluation_experiments WHERE json_extract(summary,'$.derivedFrom.experimentId')=?").all(id) as Array<{ id: string }>).map(row => row.id));
      let experiment: Experiment;
      try { ({ experiment } = getExperimentRecord(id)); } catch (error) { if (error instanceof EvaluationError && error.status === 404) continue; throw error; }
      if (unfinished(experiment)) done = false;
      else if (takeBack(experiment, result => caseIds.has(result.caseId))) amendExperiment(experiment);
    }
    return done;
  }).immediate();
}
