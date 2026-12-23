import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { EvaluationError } from "./validation-primitives";

/**
 * Run inside the transaction that clears the rest. Operation identities stay, so that a repeated request is refused
 * instead of being sent again, and spending stays, so that clearing never restarts a limit. No content is left in either.
 */
export function clearEvaluationExtras(db: Database): void {
  if (!db.inTransaction) throw new EvaluationError("Evaluation clear requires a transaction", 409);
  db.exec(`DELETE FROM evaluation_case_index; DELETE FROM evaluation_judge_index; DELETE FROM evaluation_baselines; DELETE FROM evaluation_rubric_trials;
    DELETE FROM evaluation_scenario_revisions; DELETE FROM evaluation_scenarios; DELETE FROM conversation_content;
    DELETE FROM standing_results; DELETE FROM standing_checks; DELETE FROM failure_marks;
    UPDATE dataset_execution_batches SET record=NULL,status=CASE status WHEN 'running' THEN 'cancelled' ELSE status END;
    UPDATE evaluation_fix_checks SET record=NULL,run_id=NULL,status=CASE status WHEN 'running' THEN 'cancelled' ELSE status END;
    UPDATE prompt_runs SET record=NULL,experiment_id=NULL,status=CASE WHEN status IN ('queued','running') THEN 'cancelled' ELSE status END;`);
  for (const { id } of db.query("SELECT id FROM conversation_receipts WHERE status IN ('queued','running')").all() as Array<{ id: string }>) {
    db.query("UPDATE conversation_receipts SET status='cancelled',job_token=? WHERE id=?").run(randomUUID(), id);
  }
  db.exec("UPDATE conversation_receipts SET status='deleted' WHERE status<>'deleted'");
}
