import { approvedFor, currentBaseline } from "./baselines";
import { datasetHistory, fullRuns } from "./case-history";
import { decideGate, type GateResult } from "./gate";
import type { DatasetHistory, OverviewRow } from "./protocol";
import { EvaluationRefusal, type RefusalCode } from "./refusal";
import type { EvaluationService } from "./service";
import * as store from "./store";
import { EvaluationError } from "./validation";

const TREND = 10;
export interface DatasetOverview extends OverviewRow {
  /** The sentence of the gate, or why there is no decision. */
  summary: string | null;
  baselineName: string | null; baselineApprovedAt: number | null;
  /** Set when the baseline has to be prepared before anything can be compared with it. */
  waitingFor: RefusalCode | null;
  trend: DatasetHistory["experiments"];
}

/** Both sides are finished and never change, so their decision never does either. */
const decided = new Map<string, Pick<GateResult, "decision" | "summary" | "counts">>();
const MAX_DECIDED = 200;
export function forgetOverview(): void { decided.clear(); }
function decide(service: EvaluationService, candidateId: string, baselineId: string) {
  const key = `${candidateId} ${baselineId}`, saved = decided.get(key);
  if (saved) return saved;
  const { decision, summary, counts } = decideGate(service.decision(candidateId, baselineId).evidence);
  if (decided.size >= MAX_DECIDED) decided.delete(decided.keys().next().value!);
  decided.set(key, { decision, summary, counts });
  return { decision, summary, counts };
}

export function overview(service: EvaluationService): DatasetOverview[] {
  const summaries = store.listExperiments(), names = new Map(summaries.map(item => [item.id, item.name]));
  return store.listDatasets().map(({ id: datasetId }) => {
    const latest = fullRuns(datasetId, summaries)[0], baseline = currentBaseline(datasetId);
    const row: DatasetOverview = { datasetId, latestExperimentId: latest?.id ?? null, baselineId: baseline?.experimentId ?? null, gate: null, regressions: 0, inconclusive: latest?.summary.inconclusive ?? 0, summary: null,
      baselineName: baseline && (names.get(baseline.experimentId) ?? null), baselineApprovedAt: baseline?.approvedAt ?? null, waitingFor: null, trend: datasetHistory(datasetId, TREND, summaries).experiments };
    if (!latest || !baseline || latest.id === baseline.experimentId) return row;
    try {
      const { decision, summary, counts } = decide(service, latest.id, approvedFor(latest.id));
      return { ...row, gate: decision, summary, regressions: counts.regressions + counts.newFailures, inconclusive: counts.notChecked };
    } catch (cause) {
      if (!(cause instanceof EvaluationError)) throw cause;
      return { ...row, gate: "noDecision", summary: cause.message, waitingFor: cause instanceof EvaluationRefusal ? cause.code : null };
    }
  });
}
