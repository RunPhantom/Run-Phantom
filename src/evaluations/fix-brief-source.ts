import type { Database } from "bun:sqlite";
import { readRunCode } from "./code-version-store";
import { fixBrief, isGoodRun } from "./fix-brief";
import { ownCommandOf } from "./own-command";
import type { CaseResult } from "./protocol";
import { getExperiment } from "./store";
import { EvaluationError } from "./validation";
import { IS_PACKAGED_RUNTIME } from "../version";

const MAX_LOOKED_AT = 10;

/** Passes of this case. A recorded code version comes first, because without one no change can be listed. Then runs from before the failure, then the newest. */
function passes(database: Database, failed: CaseResult, experimentId: string): Array<{ experimentId: string; caseId: string; newer: 0 | 1 }> {
  return database.query(`SELECT i.experiment_id experimentId,i.case_id caseId,
    coalesce((SELECT started_at FROM runs WHERE id=i.run_id)>(SELECT started_at FROM runs WHERE id=?),i.created_at>(SELECT created_at FROM evaluation_experiments WHERE id=?)) newer FROM evaluation_case_index i
    WHERE i.case_id=? AND i.status='pass' AND i.origin='agentRun' AND i.run_id<>? AND i.experiment_id<>? ORDER BY EXISTS(SELECT 1 FROM run_code_versions WHERE run_id=i.run_id) DESC,newer,i.created_at DESC LIMIT ?`)
    .all(failed.runId, experimentId, failed.caseId, failed.runId, experimentId, MAX_LOOKED_AT) as ReturnType<typeof passes>;
}

/** The same text for the page and for the MCP tool. */
export function readFixBrief(database: Database, experimentId: string, caseId: string, port: number | undefined): string {
  const experiment = getExperiment(experimentId);
  if (experiment.status !== "completed") throw new EvaluationError("That experiment has not finished", 409);
  if (experiment.origin === "promptRun") throw new EvaluationError("A prompt run does not run your agent, so there is no code to fix from it", 409);
  const failed = experiment.results.find(item => item.caseId === caseId);
  if (!failed) throw new EvaluationError("That case has no result in this experiment", 404);
  const write = (good: CaseResult | null, goodIsNewer = false) => fixBrief({ failed, good, experimentId, port, fromSource: !IS_PACKAGED_RUNTIME, ownCommand: ownCommandOf(database, failed.runId) !== null, code: { before: good && readRunCode(database, good.runId), after: readRunCode(database, failed.runId), goodIsNewer } });
  for (const candidate of passes(database, failed, experimentId)) {
    const good = getExperiment(candidate.experimentId).results.find(item => item.caseId === candidate.caseId) ?? null;
    if (good && isGoodRun(good, failed)) return write(good, !!candidate.newer);
  }
  return write(null);
}
