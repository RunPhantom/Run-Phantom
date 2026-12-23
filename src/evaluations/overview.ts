import { approvedFor, currentBaseline } from "./baselines";
import { currentResult, datasetHistory, fullRuns, passState, verdictCounts } from "./case-history";
import type { DatasetOverview } from "./experiments-protocol";
import { decideGate, OUTDATED, type GateResult } from "./gate";
import type { ExperimentSummary } from "./protocol";
import { EvaluationRefusal } from "./refusal";
import type { EvaluationService } from "./service";
import { isOutdated } from "./outdated";
import * as store from "./store";
import { EvaluationError } from "./validation";

const TREND = 10;

/** Kept until a count of one of the results behind it changes. */
const decided = new Map<string, Pick<GateResult, "decision" | "summary" | "counts">>();
const MAX_DECIDED = 200;
export function forgetOverview(): void { decided.clear(); }
function decide(service: EvaluationService, candidateId: string, baselineId: string, summaries: readonly ExperimentSummary[]) {
  const state = (id: string) => { const item = summaries.find(summary => summary.id === id); return item?.batch ? passState(item.batch.id, summaries) : item && JSON.stringify([id, item.summary]); };
  const before = state(baselineId), key = before === undefined ? null : `${state(candidateId)} ${before}`, saved = key === null ? undefined : decided.get(key);
  if (saved) return saved;
  const { decision, summary, counts } = decideGate(service.decision(candidateId, baselineId).evidence);
  if (key !== null) {
    if (decided.size >= MAX_DECIDED) decided.delete(decided.keys().next().value!);
    decided.set(key, { decision, summary, counts });
  }
  return { decision, summary, counts };
}

export function overview(service: EvaluationService): DatasetOverview[] {
  const summaries = store.listExperiments(), names = new Map(summaries.map(item => [item.id, item.name]));
  return store.listDatasets().map(({ id: datasetId }) => {
    const versions = new Map<number, boolean>(), outdatedAt = (item: ExperimentSummary) => {
      if (!versions.has(item.datasetVersion)) versions.set(item.datasetVersion, isOutdated(item));
      return versions.get(item.datasetVersion)!;
    };
    const run = fullRuns(datasetId, summaries)[0], baseline = currentBaseline(datasetId);
    // A regrade of the approved baseline stands for the baseline, never for a newer version of the agent.
    const latest = run && run.id !== baseline?.experimentId ? currentResult(run, summaries, outdatedAt) : run;
    const counts = latest ? verdictCounts(latest, summaries) : null, outdated = !!latest && outdatedAt(latest);
    const row: DatasetOverview = { datasetId, latestExperimentId: latest?.id ?? null, baselineId: baseline?.experimentId ?? null, gate: null, regressions: 0, inconclusive: counts?.inconclusive ?? 0, summary: null,
      baselineName: baseline && (names.get(baseline.experimentId) ?? null), baselineApprovedAt: baseline?.approvedAt ?? null, waitingFor: null, outdated, latest: counts, trend: datasetHistory(datasetId, TREND, summaries).experiments };
    if (!latest || !baseline || latest.id === baseline.experimentId) return row;
    if (outdated) return { ...row, gate: "noDecision", summary: OUTDATED };
    try {
      const { decision, summary, counts } = decide(service, latest.id, approvedFor(latest.id), summaries);
      return { ...row, gate: decision, summary, regressions: counts.regressions + counts.newFailures, inconclusive: counts.notChecked };
    } catch (cause) {
      if (!(cause instanceof EvaluationError)) throw cause;
      return { ...row, gate: "noDecision", summary: cause.message, waitingFor: cause instanceof EvaluationRefusal ? cause.code : null };
    }
  });
}
