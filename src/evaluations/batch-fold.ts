import { EVALUATION_LIMITS as L, EVALUATION_VERSION, SNAPSHOT_VERSION, type CaseResult, type CaseRuns, type Experiment, type Status } from "./protocol";
import { isSavedVersionKnown } from "./evaluator-versions";
import { gatePolicyProblem } from "./gate-policy";
import { isMustPass } from "./tag-results";

export const MAX_PASSES = 10;

export interface FoldedCase extends CaseRuns {
  caseName: string; status: Status; mustPass: boolean;
  /** `null` when no pass has a result, because only a result records the tags. */
  tags: string[] | null;
  noRun: boolean;
  /** One entry per different captured run, in the order of `runIds`. Fewer than `passes` when a pass has no result. */
  runs: RunRecord[];
  runIds: string[];
}
/** `inconsistent`: these experiments are not the passes of one batch. `unfinished`: a pass is queued, running or cancelled. */
export type PassProblem = "unknownVersion" | "invalidGate" | "inconsistent" | "passMissing" | "unfinished";
export interface FoldedPasses {
  passes: number; minPassing: number;
  /** False when these experiments cannot be counted together at all, so every case is unknown. */
  usable: boolean;
  /** When set, the case verdicts show progress only and must not decide anything. */
  problem: PassProblem | null;
  promptRun: boolean;
  cases: FoldedCase[];
  /** Cases every pass left out on purpose. */
  omitted: Array<{ caseId: string; caseName: string }>;
}

/** An experiment without any of these was made before batches, regrades and gates, and is reported exactly as it was then. */
export const hasAdditions = ({ partial, batch, derivedFrom, origin, gate, results }: Experiment): boolean =>
  !!(partial || batch || derivedFrom || origin || gate) || results.some(({ snapshot }) => snapshot.origin !== undefined);

const complete = ({ inputMatch, snapshot, checks, case: { rules } }: CaseResult) =>
  inputMatch === "match" && snapshot.complete && checks.length > 0 && checks.length === rules.length;

/** One status for several that must all pass. An empty list passes, so callers must rule that out first. */
const allOf = (statuses: readonly Status[]): Status =>
  statuses.includes("fail") ? "fail" : statuses.every(status => status === "pass") ? "pass" : "inconclusive";

/** The stored verdict counts as a pass only when the evidence and every check behind it are still there. */
export function caseVerdict(result: CaseResult): Status {
  const { status, checks } = result;
  if (status === "fail" || checks.some(check => check.status === "fail")) return "fail";
  return complete(result) && status === "pass" && checks.every(check => check.status === "pass") ? "pass" : "inconclusive";
}

/**
 * One run of one case: the status of each check, in rule order. A run without complete, matching evidence keeps
 * only a word, because its checks prove nothing. It can never be a pass, so there is no word for that.
 */
export type RunRecord = Status[] | "fail" | "inconclusive";
export function recordRun(result: CaseResult): RunRecord {
  const checks = result.checks.map(({ status }): Status => status === "pass" || status === "fail" ? status : "inconclusive");
  return complete(result) && allOf(checks) === result.status ? checks : caseVerdict(result) === "fail" ? "fail" : "inconclusive";
}

/** Reads one status from a run: its verdict, one check, or the checks that are left when some are set aside. */
export type ReadRun = (run: RunRecord) => Status;
export const runVerdict: ReadRun = run => typeof run === "string" ? run : allOf(run);
/** For excusing a failure or proving a check, where a run in doubt must count as unknown. */
export const provenVerdict: ReadRun = run => typeof run === "string" ? "inconclusive" : allOf(run);
export const provenCheck = (index: number): ReadRun => run => typeof run === "string" ? "inconclusive" : run[index] ?? "inconclusive";
export const provenWithout = (skipped: readonly number[]): ReadRun => run =>
  typeof run === "string" ? "inconclusive" : allOf(run.filter((_, index) => !skipped.includes(index)));

export function countRuns(runs: readonly RunRecord[], passes: number, read: ReadRun = runVerdict): Omit<CaseRuns, "caseId" | "needed"> {
  const counts = { pass: 0, fail: 0, inconclusive: 0 };
  for (const run of runs) counts[read(run)]++;
  counts.inconclusive += Math.max(0, passes - runs.length);
  return counts;
}

/** Unknown runs decide nothing: a verdict is given only when they could not change it. */
export function runsVerdict({ pass, fail, inconclusive, needed }: Omit<CaseRuns, "caseId">): Status {
  if (![pass, fail, inconclusive, needed].every(value => Number.isSafeInteger(value) && value >= 0)) return "inconclusive";
  if (needed < 1 || needed > pass + fail + inconclusive) return "inconclusive";
  return pass >= needed ? "pass" : pass + inconclusive < needed ? "fail" : "inconclusive";
}

/** How many runs of a case must pass. The fold and the gate share it, because a flag may add a must-pass tag after the fold. */
export function runsNeeded(tags: readonly string[] | null, mustPassTags: readonly string[], { passes, minPassing }: { passes: number; minPassing: number }): number {
  return tags && isMustPass(tags, mustPassTags) ? passes : minPassing;
}

const missingCases = (experiment: Experiment) => experiment.partial?.missing ?? [];

/** Everything that must be equal before two passes may be counted together. */
function identity({ datasetId, datasetVersion, datasetHash, origin, batch, gate, derivedFrom }: Experiment): string {
  return JSON.stringify([datasetId, datasetVersion, datasetHash, origin ?? null,
    // Each pass is regraded from its own source, so only what was done to it has to agree.
    derivedFrom ? [derivedFrom.mode, [...derivedFrom.removedCases].sort()] : null,
    batch ? [batch.id, batch.passes, batch.minPassing] : null, gate ? [gate.minPassRate, [...gate.mustPassTags].sort()] : [1, []]]);
}

/** Which cases an experiment accounts for, and which of those it left out on purpose. */
function selection({ results, partial }: Experiment): string {
  return JSON.stringify([...results.map(item => [item.caseId, true]), ...(partial?.missing ?? []).map(item => [item.caseId, item.reason !== "notSelected"])].sort());
}

function consistent(experiments: readonly Experiment[], passes: number, minPassing: number): boolean {
  const whole = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max;
  if (!whole(passes, MAX_PASSES) || !whole(minPassing, passes)) return false;
  const numbers = new Set<number>(), versions = new Map<string, string>(), expected = identity(experiments[0]), selected = selection(experiments[0]);
  for (const experiment of experiments) {
    const pass = experiment.batch?.pass ?? 1;
    if (identity(experiment) !== expected || selection(experiment) !== selected || !whole(pass, passes) || numbers.has(pass)) return false;
    numbers.add(pass);
    const ids = [...experiment.results, ...missingCases(experiment)].map(item => item.caseId);
    if (ids.length > L.MAX_CASES || new Set(ids).size !== ids.length) return false;
    for (const { caseId, checks, case: { tags } } of experiment.results) {
      const checked = JSON.stringify([tags, checks.map(check => check.evaluatorVersion)]);
      if ((versions.get(caseId) ?? checked) !== checked) return false;
      versions.set(caseId, checked);
    }
  }
  return true;
}

const knownVersion = ({ evaluationVersion, snapshotVersion, results }: Experiment) => evaluationVersion === EVALUATION_VERSION && snapshotVersion === SNAPSHOT_VERSION &&
  results.every(({ snapshot, checks }) => snapshot.version === SNAPSHOT_VERSION && checks.every(isSavedVersionKnown));

function unusable(experiments: readonly Experiment[], passes: number, minPassing: number): PassProblem | null {
  if (!experiments.every(knownVersion)) return "unknownVersion";
  if (experiments.some(({ gate }) => gate && gatePolicyProblem(gate) !== null)) return "invalidGate";
  return consistent(experiments, passes, minPassing) ? null : "inconsistent";
}

/** One captured run is one sample, however many passes point at it. What they disagree on is unknown. */
function sameSample(a: RunRecord, b: RunRecord): RunRecord {
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  return runVerdict(a) === "fail" && runVerdict(b) === "fail" ? "fail" : "inconclusive";
}

/**
 * Turns the passes of one batch, or one ordinary experiment, into one verdict per case. Pass every
 * experiment of the batch: a pass that is not given counts as an unknown run of each case.
 */
export function foldPasses(experiments: readonly Experiment[]): FoldedPasses {
  if (!experiments.length) throw new RangeError("Give at least one experiment.");
  const { batch, gate } = experiments[0];
  const passes = batch?.passes ?? 1, minPassing = batch?.minPassing ?? 1;
  const unusableBecause = unusable(experiments, passes, minPassing), usable = unusableBecause === null;
  const problem = unusableBecause ?? (experiments.length < passes ? "passMissing"
    : experiments.some(experiment => experiment.status !== "completed") ? "unfinished" : null);
  const mustPassTags = unusableBecause === "invalidGate" ? [] : gate?.mustPassTags ?? [];
  const ordered = [...experiments].sort((a, b) => (a.batch?.pass ?? 1) - (b.batch?.pass ?? 1));
  const names = new Map<string, string>(), captured = new Map<string, { tags: string[]; runs: Map<string, RunRecord> }>(), asked = new Set<string>();
  for (const experiment of ordered) {
    for (const result of experiment.results) {
      const { caseId, caseName, runId } = result, record = recordRun(result);
      if (!names.has(caseId)) names.set(caseId, caseName);
      asked.add(caseId);
      const item = captured.get(caseId) ?? { tags: [...result.case.tags], runs: new Map<string, RunRecord>() };
      captured.set(caseId, item);
      const earlier = item.runs.get(runId);
      item.runs.set(runId, earlier === undefined ? record : sameSample(earlier, record));
    }
    for (const { caseId, caseName, reason } of missingCases(experiment)) {
      if (!names.has(caseId)) names.set(caseId, caseName);
      if (reason !== "notSelected") asked.add(caseId);
    }
  }
  const cases: FoldedCase[] = [], omitted: FoldedPasses["omitted"] = [];
  for (const [caseId, caseName] of names) {
    if (!asked.has(caseId)) { omitted.push({ caseId, caseName }); continue; }
    const item = captured.get(caseId), runs = item ? [...item.runs.values()] : [], tags = item?.tags ?? null;
    const counts = countRuns(runs, passes), needed = runsNeeded(tags, mustPassTags, { passes, minPassing });
    cases.push({ caseId, caseName, ...counts, needed, status: usable ? runsVerdict({ ...counts, needed }) : "inconclusive",
      mustPass: !!tags && isMustPass(tags, mustPassTags), tags, noRun: !item, runs, runIds: item ? [...item.runs.keys()] : [] });
  }
  return { passes, minPassing, usable, problem, cases, omitted,
    promptRun: experiments.some(experiment => experiment.origin === "promptRun" || experiment.results.some(result => result.snapshot.origin === "promptRun")) };
}

export type SideProblem = PassProblem | "promptRun" | "proof" | "countMismatch" | "interrupted" | "verdictMismatch";
/**
 * Everything that makes one side unfit to decide a release. The gate asks this about the candidate and about the
 * baseline, so neither can be held to a weaker standard.
 */
export function sideProblems(experiments: readonly Experiment[], fold: FoldedPasses): SideProblem[] {
  const problems = new Set<SideProblem>();
  if (fold.problem) problems.add(fold.problem);
  if (fold.promptRun) problems.add("promptRun");
  if (experiments.some(({ batch }) => batch?.proof)) problems.add("proof");
  for (const experiment of experiments) {
    const { status, completedAt, error, verdict, results, summary } = experiment, missing = missingCases(experiment).length;
    if (status !== "completed" || !Number.isFinite(completedAt)) problems.add("unfinished");
    if (error) problems.add("interrupted");
    const stored = (wanted: Status) => results.filter(result => result.status === wanted).length;
    // Counting only the results or also the missing cases describes the same evidence, so both are accepted.
    if (summary.total !== results.length && summary.total !== results.length + missing) problems.add("countMismatch");
    if (!missing && (["pass", "fail", "inconclusive"] as const).some(name => summary[name] !== stored(name))) problems.add("countMismatch");
    // A prompt run never gets a passing verdict, so this one matches results that all pass.
    if (experiment.origin === "promptRun" && verdict === "inconclusive") continue;
    if (verdict === "pass" ? stored("pass") !== results.length
      : !missing && results.every(result => caseVerdict(result) === "pass") || verdict === null && status === "completed") problems.add("verdictMismatch");
  }
  return [...problems];
}
