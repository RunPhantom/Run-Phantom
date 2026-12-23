import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getReplayTraces } from "../replay-map";
import type { TraceState } from "./execution-protocol";
import type { Experiment } from "./protocol";
import { aggregate } from "./service";
import { amendExperiment, getExperiment } from "./store";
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

const unfinished = ({ status }: Pick<Experiment, "status">) => status === "queued" || status === "running";
/**
 * Takes the verdict back in the saved experiment and in every regrade of its evidence, because pages, reports and gates
 * read only those. Returns false while one of them is still being graded. Call it again after that.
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
      try { experiment = getExperiment(id); } catch (error) { if (error instanceof EvaluationError && error.status === 404) continue; throw error; }
      if (unfinished(experiment)) { done = false; continue; }
      const affected = experiment.results.filter(result => caseIds.has(result.caseId) && result.checks.some(check => check.reason !== LATE_STEPS));
      if (!affected.length) continue;
      for (const result of affected) {
        result.snapshot = { ...result.snapshot, complete: false, warnings: [...result.snapshot.warnings, LATE_STEPS] };
        // What the judge used stays on record. It was spent.
        result.checks = result.checks.map(check => ({ ...check, status: "inconclusive", score: null, reason: LATE_STEPS }));
      }
      aggregate(experiment);
      amendExperiment(experiment);
    }
    return done;
  }).immediate();
}
