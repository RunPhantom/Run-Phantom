/**
 * What the release gate guarantees. Each rule holds because of how the code is built, and
 * tests/evaluation-w3-c-invariants.suite.ts checks each one over every small matrix.
 *
 * 1. Same standard. `sideProblems` judges the candidate and the baseline. A problem on either side leaves no decision.
 * 2. Same rule. Evidence holds the status of every check in every run and no verdict. `judgePair` folds both sides by
 *    the final policy, so nothing is left over from an older or looser rule.
 * 3. Nothing that passed may fail. A failed case is allowed only when the baseline provably failed the same checks and
 *    the case passes without them. The case's own old verdict never excuses anything.
 * 4. Doubt blocks. A run without complete, matching evidence can never pass, prove an old failure or be excused.
 * 5. Failing more never helps. Turning any passing check of the candidate into a failed or unknown one, losing a run,
 *    adding a problem to either side or tightening the policy never turns another decision into "passes". Settling an
 *    unknown check as failed can, because unknowns block at any rate but allows some failures: one the
 *    baseline already had, or one within the number of failed runs the batch allows.
 * 6. One decision. The page, the report and the command call `decideGate` with the same JSON.
 */
import { EVALUATION_LIMITS as L, type Comparison, type GatePolicy, type Status } from "./protocol";
import { countRuns, foldPasses, MAX_PASSES, runsNeeded, runsVerdict, sideProblems, type RunRecord, type SideProblem } from "./batch-fold";
import { COMPARISON_PROBLEMS, judgePair, pairCases, removedNames, type ComparisonProblem, type ComparisonSide, type MeasureCase, type PairVerdict } from "./compare-new-cases";
import { DEFAULT_GATE, gatePolicyProblem, isListOf, isRecord, isTextList } from "./gate-policy";
import { isMustPass, tagResults } from "./tag-results";

export { DEFAULT_GATE, gatePolicyProblem, MAX_MUST_PASS_TAGS, tightenGate } from "./gate-policy";
/** The command refuses a report with more. */
const MAX_REASONS = 16;

type Deltas = Comparison["cases"][number]["deltas"];
export const ESTIMATED_SIDES = ["baseline", "candidate", "both"] as const;
type Metric = Exclude<keyof Deltas, "costEstimated">;
export type GateLimits = Partial<Record<Metric, number>>;
const METRICS: ReadonlyArray<{ key: Metric; reportName: string; name: string; rises: string; unmeasured: string; unit: string }> = [
  { key: "durationMs", reportName: "Duration (ms)", name: "Duration", rises: "rises", unmeasured: "was", unit: " ms" },
  { key: "totalTokens", reportName: "Tokens", name: "Tokens", rises: "rise", unmeasured: "were", unit: "" },
  { key: "costUsd", reportName: "Cost (USD)", name: "Cost", rises: "rises", unmeasured: "was", unit: " USD" },
];

export type GateProblem = SideProblem | "outdated";
/** The same words in the page, the report and the command. */
export const OUTDATED = "The dataset has changed since this experiment, so it does not show whether the current checks pass. Regrade it on the latest revision, or run the dataset again.";
/** Facts about one whole side that leave no decision. */
const PROBLEMS: Readonly<Record<GateProblem, { reason: string; text: string; baseline: string }>> = {
  unknownVersion: { reason: "Experiment was saved with an unknown version.", text: "This copy of Run Phantom does not know the version this experiment was saved with.", baseline: "This copy of Run Phantom does not know the version the baseline was saved with." },
  invalidGate: { reason: "The saved gate is not valid.", text: "The saved gate is not valid.", baseline: "The gate saved with the baseline is not valid." },
  unfinished: { reason: "Experiment has not completed.", text: "This experiment has not finished.", baseline: "The baseline has not finished." },
  outdated: { reason: OUTDATED, text: OUTDATED, baseline: "The baseline is out of date." },
  proof: { reason: "The proof of a fix cannot decide a release.", text: "The proof of a fix cannot decide a release, because it only repeats one failed case.", baseline: "The baseline is the proof of a fix, which only repeats one failed case." },
  promptRun: { reason: "A prompt run cannot decide a release.", text: "A prompt run cannot decide a release, because it never ran your agent.", baseline: "The baseline is a prompt run, which never ran your agent." },
  passMissing: { reason: COMPARISON_PROBLEMS.passMissing, text: COMPARISON_PROBLEMS.passMissing, baseline: "Some passes of the baseline are missing." },
  inconsistent: { reason: "The evidence for this decision is not consistent.", text: "The evidence for this decision is not consistent.", baseline: "The saved evidence of the baseline is not consistent." },
  countMismatch: { reason: "Stored case count does not match the frozen results.", text: "The stored case count does not match the saved results.", baseline: "The baseline's stored case count does not match its saved results." },
  interrupted: { reason: "Experiment records an execution error; inspect it in the local workspace.", text: "This experiment was interrupted before every check finished.", baseline: "The baseline was interrupted before every check finished." },
  verdictMismatch: { reason: "Experiment does not have a passing machine verdict.", text: "The stored verdict does not match the saved results.", baseline: "The baseline's stored verdict does not match its saved results." },
};
const PROBLEM_ORDER = Object.keys(PROBLEMS) as GateProblem[];
/** Reports list these after the case counts, and every other problem before them. */
const AFTER_CASES: readonly GateProblem[] = ["countMismatch", "interrupted", "verdictMismatch"];

const CASE_STATES = ["ran", "noRun", "notSelected"] as const;
export interface GateCase {
  caseId: string; caseName: string;
  /** `null` when the case never ran, so its tags are unknown. */
  tags: string[] | null;
  state: typeof CASE_STATES[number];
  /** At most `passes`. A run that is not here is unknown. */
  runs: RunRecord[];
  /** `null` when there is no baseline, or none that can be compared. */
  baseline: RunRecord[] | "newCase" | null;
  /** The same captured run is on both sides, so the case proves no change. */
  sameRun: boolean;
  deltas: Deltas | null;
}
/** Plain JSON, so the app, the report and the command can all decide from the same facts. Holds no verdict. */
export interface GateEvidence {
  baselineId: string | null;
  /** Frozen with the experiment. Replace it only with what `tightenGate` returns. */
  policy: GatePolicy;
  passes: number; minPassing: number; baselinePasses: number | null;
  problems: GateProblem[]; baselineProblems: GateProblem[];
  /** Why two sides that are both sound still cannot be compared. */
  comparisonProblem: ComparisonProblem | null;
  cases: GateCase[]; removedCases: string[];
}
export interface GateRequirement {
  id: "casesPass" | "casesChecked" | "noRegressions" | "casesCompared" | "newCasesPass" | "mustPass" | Metric;
  label: string; state: "met" | "notMet" | "unknown"; caseIds: string[];
}
export interface GateResult {
  decision: "passes" | "blocked" | "noDecision"; exitCode: 0 | 1 | 2;
  /** One line for the page. Names no case. */
  summary: string;
  /** For reports. Empty exactly when the gate passes. */
  reasons: string[];
  requirements: GateRequirement[];
  /** With a baseline, every case is in exactly one of the first seven groups. `notChecked` overlaps them. `newFailures`: failed before, and now also fails something that passed. */
  counts: { regressions: number; newFailures: number; stillFailing: number; fixed: number; stillPassing: number; notCompared: number; newCases: number; notChecked: number };
  newCases: Array<{ caseId: string; caseName: string; candidate: Status }>;
  removedCases: string[];
}

/** Each side needs every pass of its batch, whichever one was asked about. Uses the policy frozen in the experiment, never the dataset's. */
export function gateEvidence(candidate: ComparisonSide, baseline: ComparisonSide | null, measure: MeasureCase): GateEvidence {
  const fold = foldPasses(candidate.passes), problems = new Set<GateProblem>(sideProblems(candidate.passes, fold));
  if (!candidate.passes.some(({ id }) => id === candidate.id)) problems.add("inconsistent");
  if (candidate.outdated) problems.add("outdated");
  const before = baseline && foldPasses(baseline.passes), paired = baseline && before && pairCases(baseline, candidate, before, fold, measure);
  const baselineProblems = baseline && before ? sideProblems(baseline.passes, before) : [];
  const pairs = new Map(paired?.problem === null ? paired.pairs.map(pair => [pair.next.caseId, pair]) : []);
  // Runs that cannot be counted together are given as one unknown run, so nobody can read a verdict from them.
  const rule = fold.usable ? { passes: fold.passes, minPassing: fold.minPassing } : { passes: 1, minPassing: 1 };
  const item = (caseId: string, caseName: string, state: GateCase["state"], tags: string[] | null, runs: RunRecord[]): GateCase => {
    const pair = pairs.get(caseId);
    return structuredClone({ caseId, caseName, tags, state, runs, baseline: pair?.baseline ?? null, sameRun: pair?.sameRun ?? false, deltas: pair?.deltas ?? null });
  };
  return { baselineId: baseline?.id ?? null, policy: structuredClone(candidate.passes[0].gate ?? DEFAULT_GATE), ...rule,
    baselinePasses: before && (before.usable ? before.passes : 1), problems: [...problems], baselineProblems,
    comparisonProblem: !paired || paired.problem === before?.problem || paired.problem === fold.problem ? null : paired.problem,
    cases: [...fold.cases.map(({ caseId, caseName, noRun, tags, runs }) => item(caseId, caseName, noRun ? "noRun" : "ran", tags, noRun || fold.usable ? runs : ["inconclusive"])),
      ...fold.omitted.map(({ caseId, caseName }) => item(caseId, caseName, "notSelected", null, []))],
    removedCases: removedNames([...baseline?.passes ?? [], ...candidate.passes]) };
}

/** `pair` is `null` for a new case and when nothing was compared. */
type JudgedCase = GateCase & { status: Status | "noRun" | "notSelected"; pair: PairVerdict | null };
const countOf = (value: number, one: string, many = `${one}s`) => `${value} ${value === 1 ? one : many}`;
/** Decimal text for a rate, without the tail that binary multiplication adds. */
const percent = (rate: number) => `${Number((rate * 100).toPrecision(12))}%`;
const EXIT_CODES = { passes: 0, blocked: 1, noDecision: 2 } as const;

/** Removing a case can be right, so it never blocks, but nobody should have to discover it. */
export const removedSentence = (count: number) => `${countOf(count, "case was", "cases were")} removed since the baseline`;

/** Goes wherever a change in cost is shown or limited. */
export function costNote(rows: ReadonlyArray<{ deltas: Deltas | null }>): string | null {
  const count = rows.filter(({ deltas }) => deltas?.costEstimated === "baseline" || deltas?.costEstimated === "candidate").length;
  return count ? `The cost of ${countOf(count, "case")} is measured in two ways: one side reports it, and the other needs list prices. Such a cost can change although the agent did the same.` : null;
}

/** For a gate that has no evidence to look at, such as a missing baseline or a refused comparison. */
export function noDecision(reason: string): GateResult {
  return { decision: "noDecision", exitCode: EXIT_CODES.noDecision, summary: reason, reasons: [reason.slice(0, L.MAX_REASON)], requirements: [],
    counts: { regressions: 0, newFailures: 0, stillFailing: 0, fixed: 0, stillPassing: 0, notCompared: 0, newCases: 0, notChecked: 0 }, newCases: [], removedCases: [] };
}

const oneOf = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value);
const whole = (value: unknown, min: number, max: number) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const isRun = (value: unknown) => value === "fail" || value === "inconclusive" ||
  isListOf(value, status => status === "pass" || status === "fail" || status === "inconclusive") && value.length >= 1 && value.length <= L.MAX_RULES;
const isRuns = (value: unknown, min: number, max: number): value is RunRecord[] => isListOf(value, isRun) && value.length >= min && value.length <= max;
function readableCase(item: unknown, passes: number, baselinePasses: number | null): boolean {
  if (!isRecord(item)) return false;
  const { caseId, caseName, tags, state, runs, baseline, sameRun, deltas } = item, ran = state === "ran";
  if (typeof caseId !== "string" || !caseId || typeof caseName !== "string" || !oneOf(CASE_STATES, state) || typeof sameRun !== "boolean") return false;
  // Tags nobody recorded could hide a must-pass case, so only a case that never ran may lack them.
  if (ran ? !isTextList(tags) || tags.length > L.MAX_TAGS : tags !== null) return false;
  if (!isRuns(runs, ran ? 1 : 0, ran ? passes : 0)) return false;
  const old = baseline === null || baseline === "newCase" ? [] : baseline;
  if (!isRuns(old, 0, baselinePasses ?? 0) || !old.length && (baseline !== null && baseline !== "newCase" || sameRun)) return false;
  // Checks are compared by position, so every run of a case must have the same number of them.
  if (new Set([...runs, ...old].filter(run => typeof run !== "string").map(run => run.length)).size > 1) return false;
  return deltas === null || isRecord(deltas) && (deltas.costEstimated === undefined || oneOf(ESTIMATED_SIDES, deltas.costEstimated)) && METRICS.every(({ key }) => deltas[key] === null || typeof deltas[key] === "number");
}
/** Evidence also arrives as JSON from another process, so its type proves nothing. The policy is checked apart. */
function readable(evidence: unknown): boolean {
  if (!isRecord(evidence)) return false;
  const { baselineId, passes, minPassing, baselinePasses, problems, baselineProblems, comparisonProblem, cases, removedCases } = evidence;
  const isProblems = (value: unknown): value is GateProblem[] => isListOf(value, item => oneOf(PROBLEM_ORDER, item));
  if (!whole(passes, 1, MAX_PASSES) || !whole(minPassing, 1, Number(passes)) || !isProblems(problems) || !isProblems(baselineProblems) || !isTextList(removedCases)) return false;
  if (comparisonProblem !== null && !oneOf(Object.keys(COMPARISON_PROBLEMS), comparisonProblem)) return false;
  if (baselineId === null ? baselinePasses !== null || baselineProblems.length || comparisonProblem !== null
    : typeof baselineId !== "string" || !baselineId || !whole(baselinePasses, 1, MAX_PASSES)) return false;
  if (!Array.isArray(cases) || cases.length > L.MAX_CASES || !isListOf(cases, item => readableCase(item, Number(passes), baselineId === null ? null : Number(baselinePasses)))) return false;
  const items = cases as GateCase[], unpaired = items.filter(item => item.baseline === null).length;
  if (new Set(items.map(item => item.caseId)).size !== items.length) return false;
  // A case without its baseline needs a stated cause, or a lost one would look like a case nobody compared.
  return baselineId === null ? unpaired === items.length : !unpaired || unpaired === items.length && problems.length + baselineProblems.length + Number(comparisonProblem !== null) > 0;
}
const validLimits = (limits: unknown) => isRecord(limits) && Object.entries(limits).every(([key, value]) => METRICS.some(metric => metric.key === key) &&
  (value === undefined || typeof value === "number" && Number.isFinite(value) && value >= 0 && (key !== "totalTokens" || Number.isSafeInteger(value))));

/**
 * The only place that decides a release. When the evidence cannot answer the question at all there is no
 * decision, which outranks every other answer.
 */
export function decideGate(evidence: GateEvidence, limits: GateLimits = {}): GateResult {
  if (!readable(evidence)) return noDecision(PROBLEMS.inconsistent.text);
  const { policy, problems, baselineProblems, comparisonProblem, baselineId, passes, baselinePasses } = evidence;
  if (gatePolicyProblem(policy) !== null) return noDecision(PROBLEMS.invalidGate.text);
  if (!validLimits(limits)) return noDecision("A limit is not valid.");
  const undecided: string[] = [], blocked: string[] = [], reasons: string[] = [], requirements: GateRequirement[] = [];
  const stop = (reason: string, text = reason) => { undecided.push(text); reasons.push(reason); };
  const block = (reason: string | null, text: string | null) => { if (text) blocked.push(text); if (reason) reasons.push(reason); };
  const need = (id: GateRequirement["id"], label: string, state: GateRequirement["state"], affected: JudgedCase[]) =>
    requirements.push({ id, label, state, caseIds: affected.map(item => item.caseId) });

  const cases = evidence.cases.map((item): JudgedCase => {
    const { runs, baseline, sameRun } = item, needed = runsNeeded(item.tags, policy.mustPassTags, evidence);
    const pair = Array.isArray(baseline) && baselinePasses !== null ? judgePair({ runs, baseline, sameRun }, { passes, needed, baselinePasses }) : null;
    return { ...item, pair, status: item.state !== "ran" ? item.state : pair?.candidate ?? runsVerdict({ ...countRuns(runs, passes), needed }) };
  });
  const total = cases.length, hasBaseline = baselineId !== null;
  const failed = cases.filter(item => item.status === "fail"), passed = cases.filter(item => item.status === "pass");
  const left = cases.filter(item => item.status === "notSelected"), unknown = cases.filter(item => item.status === "inconclusive" || item.status === "noRun");
  const fresh = cases.filter(item => item.baseline === "newCase"), freshFailed = fresh.filter(item => item.status === "fail");
  const regressed = failed.filter(item => item.pair?.change === "regression"), broken = failed.filter(item => item.pair?.failure === "new"), newlyFailing = broken.filter(item => item.pair?.change === "unchanged");
  const stillFailing = failed.filter(item => item.pair?.failure === "known");
  const fixed = passed.filter(item => item.pair?.change === "improvement"), stillPassing = passed.filter(item => item.pair?.change === "unchanged");
  // Whatever no other group claims was not compared, so a case can never fall out of the decision.
  const settled = new Set([...fresh, ...regressed, ...newlyFailing, ...stillFailing, ...fixed, ...stillPassing]);
  const notCompared = hasBaseline ? cases.filter(item => !settled.has(item)) : [];
  const comparedOnly = notCompared.filter(item => failed.includes(item) || passed.includes(item));

  for (const problem of PROBLEM_ORDER) if (problems.includes(problem) && !AFTER_CASES.includes(problem)) stop(PROBLEMS[problem].reason, PROBLEMS[problem].text);
  for (const problem of PROBLEM_ORDER) if (baselineProblems.includes(problem)) stop(PROBLEMS[problem].baseline);
  if (comparisonProblem !== null) stop(COMPARISON_PROBLEMS[comparisonProblem]);
  if (!total) stop("Experiment has no evaluated cases.", "There are no cases to judge.");
  if (left.length) stop(`Only ${total - left.length} of ${total} cases were run.`);
  if (!hasBaseline && Object.values(limits).some(value => value !== undefined)) stop("Limits need a baseline to compare with.");

  // Without a baseline nobody can tell an old failure from a new one, so a lower rate excuses nothing.
  const rate = hasBaseline ? policy.minPassRate : 1;
  const rateMet = passed.length / total >= rate;
  need("casesPass", rate === 1 ? "Every case passes" : `At least ${percent(rate)} of cases pass`,
    rateMet ? "met" : (passed.length + unknown.length + left.length) / total >= rate ? "unknown" : "notMet", failed);
  if (!rateMet && failed.length) reasons.push(`${failed.length} case(s) failed.`);
  need("casesChecked", "Every case could be checked", unknown.length ? "unknown" : "met", unknown);
  if (unknown.length) reasons.push(`${unknown.length} case(s) have inconclusive evidence.`);
  for (const problem of AFTER_CASES) if (problems.includes(problem)) stop(PROBLEMS[problem].reason, PROBLEMS[problem].text);

  if (hasBaseline) {
    need("noRegressions", "No regressions", broken.length ? "notMet" : "met", broken);
    need("casesCompared", "Every case could be compared", notCompared.length ? "unknown" : "met", notCompared);
    if (regressed.length) block(`${regressed.length} regression(s) against the baseline.`, `${countOf(regressed.length, "regression")}.`);
    if (newlyFailing.length) block(`${newlyFailing.length} case(s) that failed in the baseline also fail something that passed there.`,
      `${countOf(newlyFailing.length, "case that already failed now fails something that used to pass", "cases that already failed now fail something that used to pass")}.`);
    if (!rateMet && stillFailing.length) block(null, `${countOf(stillFailing.length, "case still fails", "cases still fail")}.`);
    if (!rateMet && rate < 1) block("The pass rate is below the required minimum.", `${passed.length} of ${total} cases passed, below the required ${percent(rate)}.`);
  } else if (failed.length) {
    block(null, `${countOf(failed.length, "case")} failed.${policy.minPassRate < 1 ? " Without a baseline, every case must pass." : ""}`);
  }
  if (unknown.length) block(null, `${countOf(unknown.length, "case")} could not be checked.`);
  const hidden = broken.length - regressed.length - newlyFailing.length;
  if (hidden) block(`${hidden} case(s) that could not be compared fail something that passed in the baseline.`, `${countOf(hidden, "case that could not be compared fails", "cases that could not be compared fail")} something that passed in the baseline.`);
  if (notCompared.length) block("Baseline comparison contains inconclusive cases.", comparedOnly.length ? `${countOf(comparedOnly.length, "case")} could not be compared.` : null);

  if (fresh.length) {
    const open = fresh.filter(item => item.status !== "pass");
    need("newCasesPass", "New cases pass", freshFailed.length ? "notMet" : open.length ? "unknown" : "met", open);
    if (open.length) block(`${open.length} new case(s) did not pass.`, freshFailed.length ? `${countOf(freshFailed.length, "new case")} failed.` : null);
  }

  if (policy.mustPassTags.length) {
    const required = cases.filter(item => item.tags && isMustPass(item.tags, policy.mustPassTags)), open = required.filter(item => item.status !== "pass");
    const unused = tagResults(cases.map(({ tags }) => ({ tags, status: "inconclusive" })), policy.mustPassTags).filter(row => row.mustPass && !row.total);
    // A case that never ran may have carried the tag, so its absence is not yet a typo.
    const maybe = cases.some(item => item.tags === null);
    // The affected cases name every case without a run, because its missing tags could be the ones that matter.
    const untagged = cases.filter(item => item.status === "noRun" && item.tags === null);
    need("mustPass", "Must-pass cases pass", open.some(item => item.status === "fail") || unused.length && !maybe ? "notMet" : open.length || unused.length || maybe ? "unknown" : "met",
      cases.filter(item => open.includes(item) || untagged.includes(item)));
    if (open.length) block(`${open.length} must-pass case(s) did not pass.`, `${countOf(open.length, "must-pass case")} did not pass.`);
    if (unused.length) {
      const shown = unused.slice(0, 2).map(row => JSON.stringify(row.tag)).join(" or ");
      const text = `No case${maybe ? " that ran" : ""} has the must-pass tag ${shown}${unused.length > 2 ? ` or ${unused.length - 2} more` : ""}.`;
      block(text.slice(0, L.MAX_REASON), text);
    }
  }

  if (hasBaseline) for (const { key, reportName, name, rises, unmeasured, unit } of METRICS) {
    const limit = limits[key];
    if (limit === undefined) continue;
    const old = cases.filter(item => item.baseline !== "newCase"), value = (item: GateCase) => { const change = item.deltas?.[key]; return Number.isFinite(change) ? Number(change) : NaN; };
    const over = old.filter(item => value(item) > limit), unmeasuredCases = old.filter(item => !Number.isFinite(value(item)));
    const incomplete = !old.length || unmeasuredCases.length > 0;
    need(key, `${name} ${rises} by at most ${limit}${unit} per case`, over.length ? "notMet" : incomplete ? "unknown" : "met", [...over, ...unmeasuredCases.filter(item => !over.includes(item))]);
    if (over.length) block(`${reportName} exceeded the per-case increase limit of ${limit}.`, `${name} rose past the limit of ${limit}${unit} in ${countOf(over.length, "case")}.`);
    if (incomplete) block(`${reportName} lacks complete paired measurements.`, `${name} ${unmeasured} not measured for ${old.length ? countOf(unmeasuredCases.length, "case") : "any case"}.`);
  }

  const decision = undecided.length ? "noDecision" : reasons.length ? "blocked" : "passes";
  // An unfinished or empty experiment never has a passing verdict, so that line only adds noise beside the cause.
  const mismatch = PROBLEMS.verdictMismatch.text;
  const whyUndecided = (undecided.length > 1 ? undecided.filter(text => text !== mismatch) : undecided).join(" ");
  const all = total === 1 ? "The only case passed" : `All ${total} cases passed`;
  const excused = failed.length ? `${passed.length} of ${total} cases passed and no result got worse. ${countOf(failed.length, "case")} also failed in the baseline.` : `${all} and no result got worse.`;
  const summary = decision === "noDecision" ? whyUndecided : decision === "blocked" ? blocked.join(" ") : hasBaseline ? excused : `${all}. No baseline was compared.`;
  return { decision, exitCode: EXIT_CODES[decision], summary, reasons: reasons.slice(0, MAX_REASONS), requirements,
    counts: { regressions: regressed.length, newFailures: newlyFailing.length, stillFailing: stillFailing.length, fixed: fixed.length,
      stillPassing: stillPassing.length, notCompared: notCompared.length, newCases: fresh.length, notChecked: unknown.length },
    newCases: fresh.map(({ caseId, caseName, status }) => ({ caseId, caseName, candidate: status === "pass" || status === "fail" ? status : "inconclusive" })),
    removedCases: [...evidence.removedCases] };
}
