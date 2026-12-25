import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { getDrizzleDb } from "../db";
import { evaluation_baselines as baselines, evaluation_datasets as datasets } from "../db/schema";
import { baselineFileOf, baselineFileProblem, baselineSide, formatBaselineFile, parseBaselineFile, singleLine } from "./baseline-file";
import { foldPasses, sideProblems } from "./batch-fold";
import { COMPARISON_PROBLEMS, comparisonProblem, type ComparisonProblem, type ComparisonSide } from "./compare-new-cases";
import { exportFile } from "./dataset-file-store";
import { evaluatorVersion } from "./evaluator-versions";
import type { SavedBaselineFile } from "./experiments-protocol";
import { gatePolicyProblem } from "./gate-policy";
import { EVALUATION_LIMITS as L, type ApproveBaselineRequest, type Baseline, type Experiment, type GatePolicy } from "./protocol";
import { EvaluationRefusal, listNames } from "./refusal";
import { planRegrade } from "./regrade";
import { sanitizeSnapshotText } from "./snapshot";
import type { EvaluationReport } from "./report";
import type { EvaluationService } from "./service";
import * as store from "./store";
import { boundedText, EvaluationError, fields, object, parseId, parseVersion } from "./validation";

const OWN_BASELINE = "This experiment is the approved baseline. Choose another one to compare with it.";
const safeText = (text: string) => sanitizeSnapshotText(text).value ?? "[UNAVAILABLE]";
const fromRow = (row: typeof baselines.$inferSelect): Baseline => ({ id: row.id, datasetId: row.dataset_id, version: row.version, hash: row.hash, experimentId: row.experiment_id,
  note: row.note, knownFailures: row.known_failures, approvedAt: row.approved_at, endedAt: row.ended_at });
const current = (datasetId: string) => and(eq(baselines.dataset_id, datasetId), isNull(baselines.ended_at));

export function listBaselines(datasetId: string): Baseline[] {
  store.datasetSettings(parseId(datasetId));
  return getDrizzleDb().select().from(baselines).where(eq(baselines.dataset_id, datasetId)).orderBy(desc(baselines.approved_at), desc(baselines.id)).all().map(fromRow);
}
export function currentBaseline(datasetId: string): Baseline | null {
  const row = getDrizzleDb().select().from(baselines).where(current(datasetId)).get();
  return row ? fromRow(row) : null;
}

export const sideOf = (experiment: Experiment): ComparisonSide => ({ id: experiment.id, passes: experiment.batch ? store.batchPasses(experiment.batch.id) : [experiment] });

/** Why this result cannot be the reference, or null. Failed cases are a choice, so they are not a reason here. */
export function approvalProblem(experiment: Experiment): string | null {
  const { passes } = sideOf(experiment), fold = foldPasses(passes);
  if (fold.promptRun) return "A prompt run never ran your agent, so it cannot be the baseline.";
  if (passes.some(({ batch }) => batch?.proof)) return "The proof of a fix only repeats one failed case, so it cannot be the baseline.";
  if (fold.passes > 1) return "This experiment ran each case more than once. Approve one with a single run per case.";
  if (experiment.partial) return "This experiment has cases without a result. Approve one that covers every case.";
  if (experiment.status !== "completed" || sideProblems(passes, fold).length) return "Only an experiment that finished with intact evidence can be the baseline.";
  const unknown = fold.cases.filter(item => item.status === "inconclusive");
  return unknown.length ? `${unknown.length === 1 ? "1 case" : `${unknown.length} cases`} could not be checked: ${listNames(unknown.map(item => item.caseName))}.` : null;
}

function parseApproval(value: unknown): ApproveBaselineRequest {
  const body = object(value, "baseline"); fields(body, ["version", "experimentId", "note", "acceptFailures"], "baseline");
  if (Object.hasOwn(body, "acceptFailures") && body.acceptFailures !== true) throw new EvaluationError("acceptFailures must be true or left out");
  return { version: parseVersion(body.version), experimentId: parseId(body.experimentId), ...(body.note === undefined ? {} : { note: boundedText(body.note, "baseline note", L.MAX_BASELINE_NOTE, true) }),
    ...(body.acceptFailures ? { acceptFailures: true } : {}) };
}

export function approveBaseline(datasetId: string, value: unknown): Baseline {
  const { version, experimentId, note = "", acceptFailures } = parseApproval(value);
  const revision = store.getRevision(parseId(datasetId), version), experiment = store.getExperiment(experimentId);
  if (experiment.datasetId !== datasetId || experiment.datasetVersion !== version || experiment.datasetHash !== revision.hash) {
    throw new EvaluationError("This experiment did not use that revision of the dataset", 409);
  }
  const problem = approvalProblem(experiment);
  if (problem) throw new EvaluationError(problem, 409);
  const failed = foldPasses([experiment]).cases.filter(item => item.status === "fail").map(item => item.caseName);
  if (failed.length && !acceptFailures) {
    throw new EvaluationRefusal("knownFailures", `${failed.length === 1 ? "1 case fails" : `${failed.length} cases fail`} in this experiment: ${listNames(failed)}. Accept ${failed.length === 1 ? "it" : "them"} to approve it anyway.`, failed);
  }
  const row = { id: randomUUID(), dataset_id: datasetId, version, hash: revision.hash, experiment_id: experimentId, note: safeText(note), known_failures: failed.length, approved_at: Date.now(), ended_at: null };
  getDrizzleDb().transaction(tx => {
    const before = tx.select().from(baselines).where(current(datasetId)).get();
    if (before) {
      row.approved_at = Math.max(row.approved_at, before.approved_at + 1);
      tx.update(baselines).set({ ended_at: row.approved_at }).where(eq(baselines.id, before.id)).run();
    }
    tx.insert(baselines).values(row).run();
  }, { behavior: "immediate" });
  return fromRow(row);
}

/** The approved baseline as a file for a repository. Only reads: whoever asked writes the text where it belongs. */
export function exportBaseline(datasetId: string, approvedBy?: unknown): SavedBaselineFile {
  const name = approvedBy === undefined ? undefined : singleLine(approvedBy, "The name of who approved it").trim();
  if (name !== undefined && safeText(name) !== name) throw new EvaluationError("The name of who approved it contains credentials or unavailable data");
  store.datasetSettings(parseId(datasetId));
  const baseline = currentBaseline(datasetId);
  if (!baseline) throw new EvaluationRefusal("noBaseline", "This machine has no approved baseline for this dataset. Approve a finished experiment in the app first.");
  const experiment = store.getExperiment(baseline.experimentId), problem = approvalProblem(experiment);
  if (problem) throw new EvaluationError(`The approved baseline can no longer be used. ${problem}`, 409);
  const dataset = exportFile(datasetId);
  return { baselineId: baseline.id, fileName: `${dataset.key}.baseline.json`, text: formatBaselineFile(baselineFileOf(experiment, dataset, store.getRevision(datasetId), { ...baseline, approvedBy: name })) };
}

/** The report of an experiment against the baseline file of a repository. Saves nothing. */
export function reportWithFile(service: EvaluationService, id: string, value: unknown): EvaluationReport {
  const file = parseBaselineFile(value), candidate = store.getExperiment(parseId(id)), { datasetId, datasetVersion } = candidate, { approvedAt, approvedBy, digest } = file;
  if (currentBaseline(datasetId)?.experimentId === id) throw new EvaluationError(OWN_BASELINE, 409);
  const problem = baselineFileProblem(file, exportFile(datasetId, datasetVersion));
  if (problem) throw new EvaluationError(problem, 409);
  return { ...service.reportWith(id, baselineSide(file, store.getRevision(datasetId, datasetVersion), sideOf(candidate))), baselineFile: { approvedAt, ...(approvedBy ? { approvedBy } : {}), digest } };
}

export function endBaseline(datasetId: string): void {
  store.datasetSettings(parseId(datasetId));
  if (!getDrizzleDb().update(baselines).set({ ended_at: Date.now() }).where(current(datasetId)).returning({ id: baselines.id }).all().length) {
    throw new EvaluationError("This dataset has no approved baseline", 404);
  }
}

export function setGate(datasetId: string, value: unknown): GatePolicy | null {
  parseId(datasetId);
  const problem = value === null ? null : gatePolicyProblem(value);
  if (problem) throw new EvaluationError(problem);
  // Case tags are stored through the same filter, so a hidden tag still matches its case.
  const gate = value === null ? null : { minPassRate: (value as GatePolicy).minPassRate, mustPassTags: (value as GatePolicy).mustPassTags.map(safeText) };
  const after = gate && gatePolicyProblem(gate);
  if (after) throw new EvaluationError(after);
  if (!getDrizzleDb().update(datasets).set({ gate: gate && JSON.stringify(gate) }).where(eq(datasets.id, datasetId)).returning({ id: datasets.id }).get()) throw new EvaluationError("Dataset not found", 404);
  return gate;
}

/** Problems that grading the saved baseline runs again can solve. */
const REGRADE_SOLVES: ReadonlySet<ComparisonProblem> = new Set<ComparisonProblem>(["differentRevision", "differentCheckVersions", "partialBaseline", "caseList"]);
const currentChecks = ({ results }: Experiment) => results.every(({ checks, case: { rules } }) => checks.every((check, index) => check.evaluatorVersion === evaluatorVersion(rules[index])));

/**
 * The experiment that stands for the approved baseline when `candidateId` is judged: the approved one itself, or its
 * newest finished regrade that fits. Starts no work. Always looks at regrades of the approved experiment, never at a regrade of one.
 */
export function approvedFor(candidateId: string): string {
  const candidate = store.getExperiment(parseId(candidateId)), baseline = currentBaseline(candidate.datasetId);
  if (!baseline) throw new EvaluationRefusal("noBaseline", "This dataset has no approved baseline.");
  if (baseline.experimentId === candidateId) throw new EvaluationError(OWN_BASELINE, 409);
  const approved = store.getExperiment(baseline.experimentId), right = sideOf(candidate), problem = comparisonProblem(sideOf(approved), right);
  if (problem === null || !REGRADE_SOLVES.has(problem)) return approved.id;
  if (candidate.datasetVersion < approved.datasetVersion) {
    throw new EvaluationRefusal("candidateOutdated", `The baseline uses revision ${approved.datasetVersion} and this experiment uses revision ${candidate.datasetVersion}. Regrade this experiment on revision ${approved.datasetVersion}.`);
  }
  // Only the newest regrade speaks for the baseline. An older one may hold a run that was taken back since, so it never
  // stands in for one that stopped or does not fit.
  let upToDate = false, newer = false;
  for (const { id, derivedFrom, datasetVersion, status, error } of store.listExperiments()) {
    if (derivedFrom?.experimentId !== approved.id || derivedFrom.mode !== "rules" || datasetVersion !== candidate.datasetVersion || id === candidateId) continue;
    if (status === "queued" || status === "running") { newer = true; continue; }
    if (status !== "completed" || error !== null) break;
    const regrade = store.getExperiment(id);
    if (comparisonProblem(sideOf(regrade), right) === null) {
      if (newer) throw new EvaluationRefusal("regrading", "The approved baseline is being graded again. Wait until that is finished.");
      return id;
    }
    upToDate = currentChecks(regrade);
    break;
  }
  // The baseline is already graded by this build, so the candidate is the side with old check versions.
  if (upToDate) throw new EvaluationRefusal("candidateOutdated", "This experiment used older check versions than the baseline. Regrade this experiment to compare them.");
  const { calls } = planRegrade(approved.id, candidate.datasetVersion).judge;
  const why = problem === "differentRevision" ? `The approved baseline used revision ${approved.datasetVersion}. Regrade it on revision ${candidate.datasetVersion} from its saved runs.` : COMPARISON_PROBLEMS[problem];
  if (calls) throw new EvaluationRefusal("needsConsent", `${why} That needs ${calls} model judge ${calls === 1 ? "call" : "calls"}.`);
  throw new EvaluationRefusal("needsRegrade", why);
}
/** `approved` in a query, or an ordinary ID. */
export const resolveBaseline = (value: unknown, candidateId: string): string => value === "approved" ? approvedFor(candidateId) : parseId(value);
