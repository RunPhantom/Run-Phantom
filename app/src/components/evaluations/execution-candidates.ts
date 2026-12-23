import type { DatasetExecution } from "../../../../src/evaluations/execution-protocol";
import type { DatasetRevision } from "../../../../src/evaluations/protocol";
import type { ExperimentCandidates } from "./experiment-candidates";

export function matchesRevision(record: DatasetExecution, revision: DatasetRevision) {
  const { dataset, request } = record;
  return dataset.id === revision.datasetId && dataset.version === revision.version && dataset.hash === revision.hash
    && request.datasetId === revision.datasetId && request.version === revision.version && request.datasetHash === revision.hash;
}

export function executionCandidates(record: DatasetExecution, revision: DatasetRevision): ExperimentCandidates | null {
  if (record.status !== "completed" || record.completedAt === null || !matchesRevision(record, revision)
    || !revision.cases.length || record.cases.length !== revision.cases.length) return null;

  const byCase = new Map(record.cases.map(item => [item.case.id, item]));
  const reserved = new Set(revision.cases.map(item => item.sourceRunId));
  const attempts = new Set<string>();
  const assignments: ExperimentCandidates["assignments"] = [];
  for (const frozen of revision.cases) {
    const item = byCase.get(frozen.id);
    if (!item || frozen.input === null || frozen.input !== item.case.input || frozen.sourceRedacted || frozen.sourceTruncated
      || item.case.sourceRedacted || item.case.sourceTruncated || item.case.sourceRunId !== frozen.sourceRunId
      // Steps that arrived later were never graded, so this is no longer the evidence that someone reviewed.
      || item.grading.lateSteps || item.grading.checks.length !== frozen.rules.length || item.attempts.length !== record.request.maxAttempts) return null;
    byCase.delete(frozen.id);

    // Only the coordinator can attribute a fresh capture to both the successful attempt and its grade.
    // A failing check can still be valid evidence for a comparison.
    const successful = item.attempts.filter(attempt => attempt.status === "transport_success");
    const [attempt] = successful;
    const runId = item.grading.runId;
    if (successful.length !== 1 || !runId || attempt.runId !== runId || reserved.has(runId)
      || !attempt.id || attempts.has(attempt.id) || attempt.startedAt === null || attempt.completedAt === null
      || item.attempts.some(other => other !== attempt && other.runId !== null)) return null;
    attempts.add(attempt.id);
    reserved.add(runId);
    assignments.push({ caseId: frozen.id, runId });
  }
  return { datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash, assignments };
}
