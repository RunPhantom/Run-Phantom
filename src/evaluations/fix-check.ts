/**
 * Turns repeats of one failed input into one answer. Only the checks decide: a run that ended without an error is not proof.
 * Every repeat that cannot be judged is counted, and one is enough to prevent "Fixed".
 *
 * A failure of the original check is the original failure unless something shows otherwise. Two failure signatures can differ only
 * because a message holds an amount or a duration, so a different message alone is "unclear", not "different".
 */
import type { CaseResult, Rule, Status } from "./protocol";
import { caseVerdict, MAX_PASSES } from "./batch-fold";
import { onlyCountsAgainst } from "./judge-request";
import { compareCode, type CodeVersion } from "./code-change";
import { HIDDEN, type FailureSignature } from "./failure-signature";
import type { FixCheck, SameFailure } from "./fix-loop-protocol";

export const NOT_FAILED = "The original run did not fail a check, so there is no failure to compare with.";
export const INPUT_UNAVAILABLE = "The input of the original run is too long, was redacted or was not recorded, so a new run cannot be compared with it.";
export const RATE_UNKNOWN = "We do not know how often this failed before.";
export const PENDING = "Pending evaluation";
/** A failure this likely to stay away by chance is worth a warning. The same 5% as in change-strength.ts. */
const UNLIKELY = 0.05;

export interface Repeat {
  /** Null when no finished run was captured. */
  result: CaseResult | null;
  /** From `runFailureSignature` with source "error". Null when no step failed. */
  signature: FailureSignature | null;
  code: CodeVersion | null;
  /** Why a pass of this run would prove nothing, for example because the agent said that it failed. Its failures still count. */
  unproven?: string | null;
}
export interface FixCheckInput {
  original: Repeat;
  /** How many repeats were asked for, 1 to 10. A repeat that is not given counts as unknown. */
  planned: number;
  /** Only runs that this check started. An older run of the same input would pass or fail on older code. */
  repeats: readonly Repeat[];
  /** Runs of this input on the original code, including the original run. Null when nobody counted. */
  before: { runs: number; failed: number } | null;
  /** The code after the last repeat. It may have changed while that repeat ran. */
  codeAfter?: CodeVersion | null;
  /** True when a file was written while a repeat ran, also when its contents are the same again. */
  rewritten?: boolean;
}
/** Property order does not matter, because rules may come from storage or from a request. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
}
const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`;

/** True when a check that names one step means that this step is wrong. Others, such as "tools", list every step they looked at. */
function blamesItsStep(rule: Rule): boolean {
  return rule.kind === "calls" || rule.kind === "value" || rule.kind === "shape" || rule.kind === "toolArgument" || rule.kind === "toolInput" || rule.kind === "limit" && rule.measure === "toolTimeSlowestMs";
}
/** The one tool step that a failed check blames, or null. */
export function blamedStep(result: CaseResult, index: number): CaseResult["snapshot"]["tools"][number] | null {
  const rule = result.case.rules[index], check = result.checks[index];
  if (!rule || check?.status !== "fail") return null;
  const requirement = rule.kind === "rubric" ? check.requirements?.find(item => item.met === "no" && item.spanId)?.spanId : undefined;
  const id = requirement ?? (blamesItsStep(rule) && check.spanIds.length === 1 ? check.spanIds[0] : undefined);
  return result.snapshot.tools.find(tool => tool.spanId === id) ?? null;
}

function compareSignatures(before: FailureSignature | null, after: FailureSignature | null): SameFailure {
  if (!before?.grouped || !after?.grouped) return "unclear";
  if (before.key === after.key) return "same";
  // Hidden parts look alike on purpose, and "{…}RateLimitError" hides a module name, so only what is shown can prove a difference.
  const differs = (a: string | number | null, b: string | number | null) => a !== b && !String(a).includes(HIDDEN) && !String(b).includes(HIDDEN);
  return differs(before.step, after.step) || differs(before.errorClass, after.errorClass) || differs(before.errorCode, after.errorCode) || differs(before.httpStatus, after.httpStatus)
    ? "different" : "unclear";
}
function compareFailures(original: Repeat & { result: CaseResult }, next: Repeat & { result: CaseResult }): SameFailure {
  const readings = original.result.checks.flatMap((check, index): SameFailure[] => {
    if (check.status !== "fail") return [];
    const now = next.result.checks[index].status;
    if (now === "pass") return ["different"];
    if (now !== "fail") return ["unclear"];
    if (original.result.case.rules[index].kind === "errors") return [compareSignatures(original.signature, next.signature)];
    // One check can hold several requirements, so it can fail for another reason than before.
    const wanted = original.result.checks[index].requirements, answered = next.result.checks[index].requirements;
    if (wanted && answered) {
      const met = new Map(answered.map(item => [item.id, item.met])), broken = wanted.filter(item => item.met === "no").map(item => met.get(item.id));
      const { case: item, snapshot } = next.result, rule = item.rules[index];
      return [broken.includes("no") ? "same" : broken.every(item => item === "yes") && !(rule.kind === "rubric" && onlyCountsAgainst(rule, snapshot, item.input, item.expectedAnswer)) ? "different" : "unclear"];
    }
    const before = blamedStep(original.result, index), after = blamedStep(next.result, index);
    if (!before && !after) return ["same"];
    return [!before || !after ? "unclear" : before.name === after.name ? "same" : "different"];
  });
  return readings.includes("same") ? "same" : readings.includes("unclear") || !next.result.checks.some(check => check.status === "fail") ? "unclear" : "different";
}

/** The expected answer belongs to the case, so neither the rule nor its checker version shows that it changed. */
export function sameExpectedAnswer(rules: readonly Rule[], a: CaseResult, b: CaseResult): boolean {
  return a.case.expectedAnswer === b.case.expectedAnswer || !rules.some(rule => rule.kind === "rubric" && rule.evidence?.expectedAnswer);
}
/** Why a repeat says nothing about this input and these checks, even if it failed. */
function mismatch(original: CaseResult, { result }: Repeat, used: ReadonlySet<string>): string | null {
  if (!result) return "No finished run was captured.";
  if (result.runId === original.runId) return "This is the original run, not a repeat.";
  if (used.has(result.runId)) return "This run was already counted.";
  if (result.snapshot.origin === "promptRun") return "A prompt run does not run your agent.";
  if (result.inputMatch === "unavailable") return "The trace is not finished or its input was not recorded, so it cannot be compared.";
  if (result.inputMatch !== "match" || result.case.input !== original.case.input) return "The run did not use the same input.";
  if (stable(result.case.rules) !== stable(original.case.rules) || result.checks.length !== original.checks.length
    || result.checks.some((check, index) => check.evaluatorVersion !== original.checks[index].evaluatorVersion)) return "The run was not graded with the same checks.";
  if (!sameExpectedAnswer(original.case.rules, original, result)) return "The run was graded with another expected answer.";
  return null;
}

/** Why nothing can be compared with this run, or null. Known before the agent runs, so ask before starting anything. */
export function comparisonProblem(first: CaseResult | null): string | null {
  return !first?.checks.length ? "A fix check needs at least one check. A run without an error does not prove a fix."
    : first.inputMatch === "unavailable" ? INPUT_UNAVAILABLE
    : caseVerdict(first) !== "fail" || !first.checks.some(check => check.status === "fail") ? NOT_FAILED
    : first.snapshot.origin === "promptRun" ? "The original was a prompt run, which does not run your agent."
    : first.inputMatch !== "match" ? "The original run is not known to have used this input." : null;
}
function decide(read: FixCheck["repeats"], planned: number, blocked: string | null): Pick<FixCheck, "verdict" | "headline" | "counts"> {
  const count = (status: Status) => read.filter(item => item.status === status).length, alike = (failure: SameFailure) => read.filter(item => item.failure === failure).length;
  const counts = { planned, pass: count("pass"), fail: count("fail"), unknown: planned - count("pass") - count("fail"),
    sameFailure: alike("same"), differentFailure: alike("different"), unclearFailure: alike("unclear") };
  const verdict = blocked ? "couldNotCheck" : counts.fail ? counts.fail === counts.differentFailure ? "failsDifferently" : "stillFailing" : counts.unknown ? "couldNotCheck" : "fixed";
  const headline = blocked ? "Could not check" : verdict === "fixed" ? `Fixed ${counts.pass} of ${planned}` : verdict === "couldNotCheck" ? `Could not check ${counts.unknown} of ${planned}`
    : `${verdict === "stillFailing" ? "Still failing" : "Fails differently"} ${counts.fail} of ${planned}`;
  return { verdict, headline, counts };
}
export const LATE_STEPS = "New steps arrived after this run was graded.";
/** A check that was stopped never looked for late steps, so what it had until then proves no fix. A failure that it saw stays one. */
export function withoutProof(result: FixCheck): FixCheck {
  return result.verdict === "fixed" ? { ...result, verdict: "couldNotCheck", headline: "Could not check" } : result;
}
/** Takes back what a run said once more of its trace has arrived. Its first grades may have missed the step that failed. */
export function withLateRuns(result: FixCheck, late: ReadonlySet<string>): FixCheck {
  if (!result.repeats.some(item => item.runId !== null && late.has(item.runId))) return result;
  const repeats = result.repeats.map(item => item.runId !== null && late.has(item.runId) ? { ...item, status: "inconclusive" as const, failure: null, problem: LATE_STEPS } : item);
  const wasBlocked = result.headline === "Could not check";
  return { ...result, ...decide(repeats, result.counts.planned, wasBlocked ? result.headline : null), repeats, notes: [`${LATE_STEPS} Check again to include them.`, ...result.notes] };
}

/** The judge is named when it is the reason, so that nobody looks for missing traces. */
function undecided({ case: { rules }, checks }: CaseResult, unproven: string | null): string {
  const open = checks.flatMap((check, index) => check.status === "inconclusive" ? [{ check, rule: rules[index] }] : []), judged = open.find(item => item.rule?.kind === "rubric" && item.check.source === "llm" && item.check.reason !== PENDING);
  if (!judged) return unproven ?? "The run lacks the evidence that a check needs.";
  return judged.check.requirements ? "The model judge could not tell whether every requirement is met." : `The model judge gave no answer. ${judged.check.reason}${/[.!?]$/.test(judged.check.reason) ? "" : "."}`;
}
export function fixCheck({ original, planned, repeats, before, codeAfter, rewritten }: FixCheckInput): FixCheck {
  if (!Number.isInteger(planned) || planned < 1 || planned > MAX_PASSES || repeats.length > planned) throw new RangeError(`A fix check needs 1 to ${MAX_PASSES} repeats, and no more results than repeats.`);
  const first = original.result;
  const impossible = comparisonProblem(first);

  const used = new Set<string>();
  const read = repeats.map((repeat): FixCheck["repeats"][number] => {
    const { result } = repeat, runId = result?.runId ?? null;
    if (!first || impossible) return { runId, status: "inconclusive", failure: null, problem: impossible };
    const problem = mismatch(first, repeat, used);
    if (!result || problem) return { runId, status: "inconclusive", failure: null, problem };
    used.add(result.runId);
    const graded = caseVerdict(result), unproven = graded === "fail" ? null : repeat.unproven ?? null, status = unproven ? "inconclusive" : graded;
    return { runId, status, failure: status === "fail" ? compareFailures({ ...original, result: first }, { ...repeat, result }) : null,
      problem: unproven ?? (status === "inconclusive" ? undecided(result, repeat.unproven ?? null) : null) };
  });

  const versions = [...new Set([...repeats.map(({ code }) => code), codeAfter])].flatMap(code => code ? [code] : []);
  // Every pair, because an incomplete version can look unchanged beside two versions that differ from each other.
  const pairs = versions.flatMap((version, index) => versions.slice(index + 1).map(other => compareCode(version, other).status));
  const mixed = rewritten || pairs.includes("changed") ? "The code changed while the repeats ran, so they do not test one version." : null;
  const blocked = impossible ?? mixed;
  const { verdict, headline, counts } = decide(read, planned, blocked);

  const notes: string[] = blocked ? [blocked] : [];
  if (!blocked && counts.fail && counts.unknown) notes.push(`${plural(counts.unknown, "repeat")} could not be checked.`);
  if (!blocked && counts.pass + counts.fail && (pairs.includes("unclear") || repeats.length > 1 && repeats.some(({ result, code }) => result && !code))) notes.push("We cannot tell whether the code changed while the repeats ran.");
  if (counts.unclearFailure) notes.push(`For ${plural(counts.unclearFailure, "failure")} we could not tell whether it is the original one.`);
  const valid = before && Number.isSafeInteger(before.runs) && Number.isSafeInteger(before.failed) && before.runs > 1 && before.failed >= 1 && before.failed <= before.runs;
  if (!valid) notes.push(RATE_UNKNOWN);
  else {
    const byChance = (1 - before.failed / before.runs) ** planned > UNLIKELY;
    notes.push(`Before, it failed ${before.failed} of ${before.runs} times.${verdict === "fixed" && byChance ? ` A failure that rare could stay away for ${plural(planned, "repeat")} by chance.` : ""}`);
  }
  if (verdict === "fixed" && repeats.every(({ code }) => code) && versions.every(version => compareCode(original.code, version).status === "same")) notes.push("No recorded file changed since the original run, so something else made it pass.");
  notes.push("This does not change the release gate.");
  return { verdict, headline, counts, before: valid ? { runs: before.runs, failed: before.failed } : null, repeats: read, notes };
}
