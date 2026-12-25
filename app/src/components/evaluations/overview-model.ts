import type { Dataset, ExperimentSummary, Status } from "../../../../src/evaluations/protocol";

/** Matches the newest-first window returned by listExperiments. */
export const EXPERIMENT_LIST_LIMIT = 200;

/** Milliseconds until the next list read. MCP and CLI clients start experiments too, so an idle or failing list slows down but never stops. */
export function experimentRefreshInterval(experiments: readonly ExperimentSummary[] | undefined, failed = false) {
  return !failed && experiments?.some(item => item.status === "queued" || item.status === "running") ? 1500 : 5000;
}

export interface DatasetRow {
  dataset: Dataset;
  experimentCount: number;
  latest: ExperimentSummary | null;
  latestCompleted: ExperimentSummary | null;
}

const newestFirst = (a: ExperimentSummary, b: ExperimentSummary) => b.createdAt - a.createdAt || b.id.localeCompare(a.id);

/** Joins each dataset with the experiments listed for it. The experiment list is capped by the API, so counts describe that list only. */
export function datasetRows(datasets: readonly Dataset[], experiments: readonly ExperimentSummary[]): DatasetRow[] {
  return datasets.map(dataset => {
    const own = experiments.filter(item => item.datasetId === dataset.id).sort(newestFirst);
    return { dataset, experimentCount: own.length, latest: own[0] ?? null, latestCompleted: own.find(item => item.status === "completed" && !item.origin && isWhole(item)) ?? null };
  });
}

/** False for a pass of a batch that is still running or was stopped. */
export const isWhole = ({ batchResult }: ExperimentSummary) => !batchResult || batchResult.state === "finished";

/**
 * The newest completed experiment before `experiment` on the same dataset revision and evaluation/snapshot versions,
 * matching the compare API's preconditions. Per-check evaluator versions are not in the summary, so the API can still
 * refuse a pair here; the comparison view shows that refusal.
 */
export function previousComparable(experiment: ExperimentSummary, experiments: readonly ExperimentSummary[]): ExperimentSummary | null {
  if (experiment.status !== "completed" || !isWhole(experiment)) return null;
  return experiments
    // A partial, regraded or prompt result is no earlier full result, and a pass of the same batch is the same result.
    .filter(item => item.id !== experiment.id && !item.partial && !item.derivedFrom && !item.origin && !item.batch?.proof && item.error === null && isWhole(item) && (!item.batch || item.batch.id !== experiment.batch?.id) && item.status === "completed" && item.datasetId === experiment.datasetId
      && item.datasetVersion === experiment.datasetVersion && item.datasetHash === experiment.datasetHash
      && item.evaluationVersion === experiment.evaluationVersion && item.snapshotVersion === experiment.snapshotVersion
      && (item.createdAt < experiment.createdAt || item.createdAt === experiment.createdAt && item.id < experiment.id))
    .sort(newestFirst)[0] ?? null;
}

export function percent(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

/** The name of a whole batch. Each pass is saved as "Name · run 2 of 5", or "pass 2 of 5" by a person's own command. */
export const batchName = ({ name, batch }: ExperimentSummary) => batch && batch.passes > 1 ? name.replace(/ · (?:run|pass) \d+ of \d+$/, "") : name;

/** One row for each batch, at the place of its newest pass. A single pass never stands for its batch. */
export interface ExperimentRow { experiment: ExperimentSummary; passes: ExperimentSummary[] }
export function experimentRows(experiments: readonly ExperimentSummary[]): ExperimentRow[] {
  const seen = new Set<string>();
  return experiments.flatMap((experiment): ExperimentRow[] => {
    const { batch } = experiment;
    if (!batch || batch.passes === 1) return [{ experiment, passes: [experiment] }];
    if (seen.has(batch.id)) return [];
    seen.add(batch.id);
    const passes = experiments.filter(item => item.batch?.id === batch.id).sort((a, b) => a.batch!.pass - b.batch!.pass);
    return [{ experiment: passes[0], passes }];
  });
}

/** A prompt run never gets a passing verdict, because it says nothing about the agent. Its cases can still all have passed. */
export const allPromptsPassed = ({ origin, status, verdict, summary }: Pick<ExperimentSummary, "origin" | "status" | "verdict" | "summary">): boolean =>
  origin === "promptRun" && status === "completed" && verdict === "inconclusive" && summary.total > 0 && summary.pass === summary.total;
export interface RowState { state: "active" | "completed" | "cancelled" | "stopped"; /** Null until the row has a result that counts. */ verdict: Status | null }
export function rowState({ experiment }: ExperimentRow): RowState {
  const { status, verdict, batchResult } = experiment;
  if (batchResult) return batchResult.state === "finished" ? { state: "completed", verdict: batchResult.fail ? "fail" : batchResult.inconclusive || !batchResult.total ? "inconclusive" : "pass" }
    : { state: batchResult.state === "running" ? "active" : "stopped", verdict: null };
  return status === "queued" || status === "running" ? { state: "active", verdict: null } : { state: status, verdict: status !== "completed" ? null : allPromptsPassed(experiment) ? "pass" : verdict };
}
/** How a row with several passes reads. A batch that did not finish says so before any number. */
export function batchText({ experiment, passes }: ExperimentRow): { status: string; rate: string; note: string | null } {
  const { batchResult: result, batch } = experiment, saved = result?.saved ?? 0, total = experiment.summary.total;
  if (result?.state === "finished") return { status: "Finished", rate: `${result.pass} of ${result.total} ${result.total === 1 ? "case" : "cases"} passed`, note: null };
  const done = passes.filter(pass => pass.status === "completed").map(pass => pass.summary.pass), low = Math.min(...done), high = Math.max(...done);
  const rate = !done.length ? "No saved run" : `${low === high ? low : `${low} to ${high}`} of ${total} in ${done.length === 1 ? "the saved run" : `each of ${done.length} saved runs`}`;
  return { status: `${result?.state === "stopped" ? "Stopped" : "Running"} · ${saved} of ${batch!.passes} runs saved`, rate, note: result?.state === "stopped" ? "No result" : "Not finished" };
}
/** For the page of one pass. The total comes from the batch, because the evidence of all passes is not there while one is graded. */
export const savedRuns = (batchResult: { saved: number }, batch: { passes: number }): string => `${batchResult.saved} of ${batch.passes} runs per case`;
