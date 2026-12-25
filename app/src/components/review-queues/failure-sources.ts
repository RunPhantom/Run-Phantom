import type { CaseResult, Comparison, Experiment, ExperimentSummary, StandingCheck } from "../../../../src/evaluations/protocol";
import type { StandingTrendDetail } from "../../../../src/evaluations/standing-protocol";
import { evaluationsApi } from "../../api/evaluations";
import { ApiError, apiJson, apiJsonOrNull } from "../../api/request";
import { plural, uniqueRunIdPrefixes } from "../../utils/helpers";
import { checkSentence, explainCheck } from "../evaluations/check-text";
import { previousComparable } from "../evaluations/overview-model";

export interface FailureCandidate { runId: string; outputSpanId?: string; title: string; reason: string }
export interface FailureSource { id: string; label: string; load: (signal: AbortSignal) => Promise<FailureCandidate[]> }

/** The comparison route takes this many pairs at once. */
const PAIRS_AT_ONCE = 8;
const MAX_COMPARISONS = 20, MAX_LIVE_CHECKS = 10, LIVE_DAYS = 7;

export interface Pair { baseline: ExperimentSummary; candidate: ExperimentSummary; /** A newer experiment exists that has nothing to be compared with. */ older: boolean; /** Finished experiments between the two that were passed over. */ passedOver: number }

/**
 * For each dataset, the newest finished experiment that has an earlier one to be compared with. An experiment that lacks results for some
 * cases cannot be the earlier one. The passes of a batch are one experiment, and any of them stands for all. `without` counts datasets with several finished experiments and no such pair, `unfinished` those whose newest experiment has not completed.
 */
export function latestPairs(experiments: readonly ExperimentSummary[]): { pairs: Pair[]; without: number; unfinished: number } {
  const byDataset = new Map<string, ExperimentSummary[]>();
  for (const item of experiments) if (item.status === "completed") byDataset.set(item.datasetId, [...byDataset.get(item.datasetId) ?? [], item]);
  let without = 0;
  const newest = new Map<string, ExperimentSummary>();
  for (const item of experiments) if (item.createdAt > (newest.get(item.datasetId)?.createdAt ?? -1)) newest.set(item.datasetId, item);
  const unfinished = [...byDataset.keys()].filter(id => newest.get(id)!.status !== "completed").length;
  const pairs = [...byDataset.values()].flatMap((own): Pair[] => {
    own.sort((left, right) => right.createdAt - left.createdAt);
    const seen = new Set<string>(), separate = own.filter(({ id, batch }) => { const key = batch ? `batch:${batch.id}` : id; return !seen.has(key) && seen.add(key); }), whole = separate.filter(item => !item.partial);
    for (const [index, candidate] of separate.entries()) {
      const baseline = previousComparable(candidate, whole);
      if (baseline) return [{ baseline, candidate, older: index > 0, passedOver: separate.slice(index + 1, separate.findIndex(item => item.id === baseline.id)).length }];
    }
    if (separate.length > 1) without++;
    return [];
  });
  return { pairs: pairs.sort((left, right) => right.candidate.createdAt - left.candidate.createdAt), without, unfinished };
}

/** Results saved before checks explained themselves only name the method, so the check that was not met says more. */
function failureReason({ checks, case: { rules } }: Pick<CaseResult, "checks" | "case">): string {
  const at = checks.findIndex(check => check.status === "fail"), failed = checks[at], rule = rules[at];
  if (!failed) return "Passed before, fails now.";
  if (!rule) return failed.reason;
  return /^(Compared|Applied) /.test(failed.reason) ? `Not met: ${checkSentence(rule)}.` : explainCheck(rule, failed);
}

const isStillFailing = (item: Comparison["cases"][number]) => item.candidate === "fail" && item.change !== "regression";

/** The candidate's failed runs of every case that got worse, over all of its passes. A case that could not be compared is not a regression. */
export function regressedRuns(comparison: Comparison, passes: readonly Pick<Experiment, "results">[], which: "regression" | "stillFailing" = "regression"): FailureCandidate[] {
  const worse = new Set(comparison.cases.filter(item => which === "regression" ? item.change === "regression" : isStillFailing(item)).map(item => item.caseId)), rows = new Map<string, { run: Pick<FailureCandidate, "runId" | "outputSpanId">; cases: Set<string>; reasons: Set<string> }>();
  for (const result of passes.flatMap(pass => pass.results)) {
    const { caseId, caseName, runId, status, snapshot } = result;
    if (status !== "fail" || !worse.has(caseId)) continue;
    const outputSpanId = snapshot.output.source === "selected" && snapshot.output.spanId ? snapshot.output.spanId : undefined, key = JSON.stringify([runId, outputSpanId]);
    const row = rows.get(key) ?? { run: { runId, ...(outputSpanId ? { outputSpanId } : {}) }, cases: new Set<string>(), reasons: new Set<string>() };
    row.cases.add(caseName); row.reasons.add(failureReason(result));
    rows.set(key, row);
  }
  // One run can stand for several cases. It is reviewed once and names them all.
  return [...rows.values()].map(({ run, cases, reasons }) => ({ ...run, title: [...cases].join(", "), reason: [...reasons].join(" ") }));
}

interface Found { sources: FailureSource[]; /** What was not looked at or not found out. */ gaps: string[]; /** Set only when everything was read and nothing failed. */ clean: string | null }

/**
 * `summaries` has one entry per pair, null when the pair was refused. One pass of a batch decides nothing, so `batches` holds how many
 * cases of a repeated experiment failed before and fail again, or null when that could not be read.
 */
export function readComparisons(pairs: readonly Pair[], without: number, summaries: ReadonlyArray<Comparison["summary"] | null>, unfinished = 0, batches: ReadonlyMap<string, number | null> = new Map()): Pick<Found, "gaps" | "clean"> & {
  regressed: Array<{ pair: Pair; count: number }>;
  /** Pairs with cases that failed before and fail again. */
  stillFailing: Array<{ pair: Pair; count: number }>;
} {
  const regressed = pairs.flatMap((pair, index) => { const count = summaries[index]?.regressions ?? 0; return count ? [{ pair, count }] : []; });
  const stillFailing = pairs.flatMap((pair, index) => {
    const summary = summaries[index], { id, batch, summary: own } = pair.candidate, count = !summary ? 0 : batch ? batches.get(id) ?? 0 : own.fail - summary.regressions;
    return count > 0 ? [{ pair, count }] : [];
  });
  const unknown = [...batches.values()].filter(count => count === null).length;
  const refused = without + pairs.filter((_, index) => !summaries[index]).length, older = pairs.filter((pair, index) => pair.older && summaries[index]).length;
  const between = pairs.filter((pair, index) => pair.passedOver && summaries[index]).length;
  const cases = summaries.reduce((sum, summary) => sum + (summary?.inconclusive ?? 0), 0);
  const gaps = [
    ...refused ? [`The experiments of ${plural(refused, "dataset")} could not be compared.`] : [],
    ...older ? [`The newest experiment of ${plural(older, "dataset")} has nothing to be compared with, so an earlier one was used.`] : [],
    ...unfinished ? [`The newest experiment of ${plural(unfinished, "dataset")} did not finish or is still running, so it was not looked at.`] : [],
    ...between ? [`${plural(between, "dataset")} ${between === 1 ? "has" : "have"} an experiment in between that could not be used, for example because it lacks results for some cases.`] : [],
    ...unknown ? [`${plural(unknown, "repeated experiment")} could not be read.`] : [],
    ...cases ? [`${plural(cases, "case")} could not be compared.`] : [],
  ];
  return { regressed, stillFailing, gaps, clean: regressed.length || stillFailing.length || gaps.length ? null : pairs.length ? "No case fails in the latest experiment of any dataset that can be compared." : "No dataset has two finished experiments to compare." };
}

async function regressionSources(signal: AbortSignal): Promise<Found> {
  const experiments = await evaluationsApi.experiments(), { pairs: all, without, unfinished } = latestPairs(experiments), pairs = all.slice(0, MAX_COMPARISONS);
  const summaries: Array<Comparison["summary"] | null> = [];
  for (let at = 0; at < pairs.length; at += PAIRS_AT_ONCE)
    summaries.push(...await evaluationsApi.compareSummaries(pairs.slice(at, at + PAIRS_AT_ONCE).map(({ baseline, candidate }) => ({ baseline: baseline.id, candidate: candidate.id })), signal));
  const passesOf = ({ id, batch }: ExperimentSummary) => experiments.filter(item => batch ? item.batch?.id === batch.id : item.id === id);
  const batches = new Map(await Promise.all(pairs.filter(({ candidate }, index) => candidate.batch && summaries[index] && passesOf(candidate).some(pass => pass.summary.fail))
    .map(async ({ baseline, candidate }): Promise<[string, number | null]> => [candidate.id, await evaluationsApi.compare(baseline.id, candidate.id)
      .then(comparison => comparison.cases.filter(isStillFailing).length, () => null)])));
  const { regressed, stillFailing, gaps, clean } = readComparisons(pairs, without, summaries, unfinished, batches), skipped = all.length - pairs.length;
  const source = ({ baseline, candidate }: Pair, which: "regression" | "stillFailing", what: string): FailureSource => ({
    id: `${which}:${candidate.id}`, label: `${candidate.datasetName}: ${what}`,
    load: async () => {
      const [comparison, ...passes] = await Promise.all([evaluationsApi.compare(baseline.id, candidate.id), ...passesOf(candidate).map(({ id }) => evaluationsApi.experiment(id))]);
      return regressedRuns(comparison, passes, which);
    },
  });
  return {
    gaps: [...gaps, ...skipped ? [`${plural(skipped, "older dataset")} ${skipped === 1 ? "was" : "were"} not looked at.`] : []], clean: skipped ? null : clean,
    sources: [
      ...regressed.map(({ pair, count }) => source(pair, "regression", `${plural(count, "regression")} in ${pair.candidate.name} since ${pair.baseline.name}`)),
      ...stillFailing.map(({ pair, count }) => source(pair, "stillFailing", `${plural(count, "case that fails", "cases that fail")} in ${pair.candidate.name} and did not pass in ${pair.baseline.name}`)),
    ],
  };
}

/** `trends` holds null for a check that could not be read. `skipped` counts the checks that were not asked for. */
export function readTrends(trends: ReadonlyArray<{ check: Pick<StandingCheck, "id" | "name">; trend: StandingTrendDetail | null }>, skipped = 0, off = 0): Found {
  const gaps: string[] = [], unread = trends.filter(({ trend }) => !trend).length;
  const sources = trends.flatMap(({ check, trend }): FailureSource[] => {
    if (!trend) return [];
    const failed = trend.recentFailures, gone = trend.days.reduce((sum, day) => sum + day.fail, 0) - failed.length;
    const unsure = trend.days.reduce((sum, day) => sum + day.inconclusive, 0), open = (trend.waiting || 0) + (trend.missed || 0);
    if (!trend.recent.length && !trend.days.some(day => day.pass + day.fail + day.inconclusive)) gaps.push(`${check.name}: no run has been checked yet.`);
    if (unsure) gaps.push(`${check.name}: ${plural(unsure, "run")} could not be checked.`);
    if (open) gaps.push(`${check.name}: ${plural(open, "run")} ${open === 1 ? "was" : "were"} not checked.`);
    if (gone > 0) gaps.push(`${check.name}: ${plural(gone, failed.length ? "more failed run" : "failed run")} in the last ${LIVE_DAYS} days ${gone === 1 ? "is" : "are"} not listed here.`);
    const shortIds = uniqueRunIdPrefixes(failed.map(run => run.runId), 8);
    return failed.length ? [{
      id: `check:${check.id}`, label: `${check.name}: ${plural(failed.length, "recent run")} failed this live check`,
      load: async () => failed.map(run => ({ runId: run.runId, title: `${run.runName} ${shortIds.get(run.runId) ?? run.runId}`, reason: run.checks.find(item => item.status === "fail")?.reason ?? "Failed this live check." })),
    }] : [];
  });
  if (unread) gaps.push(`${plural(unread, "live check")} could not be read.`);
  if (skipped) gaps.push(`${plural(skipped, "more live check")} ${skipped === 1 ? "was" : "were"} not looked at.`);
  if (off) gaps.push(`${plural(off, "switched-off live check")} ${off === 1 ? "was" : "were"} not looked at.`);
  return { sources, gaps, clean: trends.length && !sources.length && !gaps.length ? `No live check failed in the last ${LIVE_DAYS} days.` : null };
}

const isTrend = (value: StandingTrendDetail | null): value is StandingTrendDetail => !!value && Array.isArray(value.recent) && Array.isArray(value.recentFailures) && Array.isArray(value.days);

/** A daemon without live checks answers with nothing. Then nothing is said about them. */
async function liveCheckSources(signal: AbortSignal): Promise<Found> {
  const root = "/api/evaluations/standing-checks", options = { signal, cache: "no-store" } as const;
  const checks = await apiJson<StandingCheck[]>(root, options).catch(error => {
    // An unknown route answers with 404 or with the page itself. Anything else is a failure.
    if (error instanceof ApiError ? error.status === 404 : /^Expected JSON/.test(String(error?.message))) return null;
    throw error;
  });
  if (!Array.isArray(checks)) return { sources: [], gaps: [], clean: null };
  const enabled = checks.filter(check => check.enabled), asked = enabled.slice(0, MAX_LIVE_CHECKS);
  return readTrends(await Promise.all(asked.map(async check => {
    const trend = await apiJsonOrNull<StandingTrendDetail>(`${root}/${encodeURIComponent(check.id)}/trend?days=${LIVE_DAYS}`, options);
    return { check, trend: isTrend(trend) ? trend : null };
  })), enabled.length - asked.length, checks.length - enabled.length);
}

export async function failureSources(signal: AbortSignal): Promise<{ sources: FailureSource[]; gaps: string[]; clean: string[] }> {
  // One half that cannot be read must not hide what the other half found.
  const failed = (what: string) => (error: unknown): Found => ({ sources: [], clean: null, gaps: [`${what} could not be looked up${error instanceof Error && error.message ? `: ${error.message.replace(/\.$/, "")}` : ""}.`] });
  const found = await Promise.all([regressionSources(signal).catch(failed("Regressions")), liveCheckSources(signal).catch(failed("Live check failures"))]);
  return { sources: found.flatMap(item => item.sources), gaps: found.flatMap(item => item.gaps), clean: found.flatMap(item => item.clean ?? []) };
}
