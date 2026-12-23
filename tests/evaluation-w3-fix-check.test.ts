import { describe, expect, test } from "bun:test";
import type { CaseResult, Rule, RuleResult, Status } from "../src/evaluations/protocol";
import type { CodeVersion } from "../src/evaluations/code-change";
import { failureSignature, type Failure } from "../src/evaluations/failure-signature";
import { comparisonProblem, fixCheck, LATE_STEPS, RATE_UNKNOWN, withLateRuns, withoutProof, type FixCheckInput, type Repeat } from "../src/evaluations/fix-check";
import { caseResult } from "./helpers/evaluation-w3-c";

const RULES: Rule[] = [{ kind: "output", operation: "contains", value: "Shall I" }, { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "lookup" }] }, { kind: "errors", max: 0 }];
interface Shape { rules?: Rule[]; spanIds?: string[][]; tools?: string[] }
/** One letter per check: p pass, f fail, i inconclusive. */
function graded(runId: string, letters: string, { rules = RULES, spanIds = [], tools = ["lookup", "refund"] }: Shape = {}): CaseResult {
  const statuses = [...letters].map((letter): Status => letter === "p" ? "pass" : letter === "f" ? "fail" : "inconclusive");
  const base = caseResult("c1", statuses.includes("fail") ? "fail" : statuses.includes("inconclusive") ? "inconclusive" : "pass", { runId });
  const checks: RuleResult[] = statuses.map((status, index) => ({ ...base.checks[0], status, spanIds: spanIds[index] ?? [] }));
  return { ...base, checks, case: { ...base.case, rules: rules.slice(0, checks.length) }, snapshot: { ...base.snapshot, tools: tools.map((name, index) => ({ spanId: `t${index + 1}`, name, startedAt: index, endedAt: index + 1, error: false })) } };
}
const error = (changes: Partial<Failure> = {}) => failureSignature({ source: "error", agent: "support", step: "refund", errorClass: "LedgerError", errorCode: null, httpStatus: 500, message: "Ledger is closed", ...changes }, text => text);
const repeat = (result: CaseResult | null, extra: Partial<Repeat> = {}): Repeat => ({ result, signature: null, code: null, ...extra });
const check = (original: CaseResult, letters: string[], extra: Partial<FixCheckInput> = {}) =>
  fixCheck({ original: repeat(original), planned: letters.length, repeats: letters.map((item, index) => repeat(graded(`r${index}`, item))), before: null, ...extra });
const code = (letter: string): CodeVersion => ({ commit: "a".repeat(40), dirty: true, complete: true, files: [{ path: "agent.ts", fingerprint: letter.repeat(64) }] });

describe("verdicts", () => {
  test("Fixed needs every repeat to pass", () => {
    const result = check(graded("old", "fp"), ["pp", "pp", "pp", "pp", "pp"]);
    expect(result).toMatchObject({ verdict: "fixed", headline: "Fixed 5 of 5", counts: { planned: 5, pass: 5, fail: 0, unknown: 0 } });
  });
  test("Still failing counts the failures, even when most repeats pass", () => {
    expect(check(graded("old", "fp"), ["pp", "fp", "pp", "fp", "pp"])).toMatchObject({ verdict: "stillFailing", headline: "Still failing 2 of 5", counts: { pass: 3, fail: 2, sameFailure: 2 } });
  });
  test("Fails differently when the first check now passes and another fails", () => {
    expect(check(graded("old", "fp"), ["pf", "pp", "pf"])).toMatchObject({ verdict: "failsDifferently", headline: "Fails differently 2 of 3", counts: { differentFailure: 2, sameFailure: 0 } });
  });
  test("a judge check that fails on another requirement is another failure", () => {
    const rules: Rule[] = [{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Manners", threshold: 1, requirements: [{ id: "asks", text: "Asks first" }, { id: "polite", text: "Stays polite" }] }];
    const judged = (runId: string, asks: "yes" | "no" | "unknown", polite: "yes" | "no") => { const result = graded(runId, "f", { rules }); result.checks[0].requirements = [{ id: "asks", met: asks }, { id: "polite", met: polite }]; return result; };
    const failure = (asks: "yes" | "no" | "unknown", polite: "yes" | "no") => fixCheck({ original: repeat(judged("old", "no", "yes")), planned: 1, repeats: [repeat(judged("r1", asks, polite))], before: null }).repeats[0].failure;
    expect([failure("no", "no"), failure("yes", "no"), failure("unknown", "no")]).toEqual(["same", "different", "unclear"]);
  });
  test("one return of the old failure outweighs new ones", () => {
    expect(check(graded("old", "fp"), ["pf", "fp"])).toMatchObject({ verdict: "stillFailing", headline: "Still failing 2 of 2", counts: { sameFailure: 1, differentFailure: 1 } });
  });
  test("Could not check when nothing failed but something is unknown", () => {
    expect(check(graded("old", "fp"), ["pp", "ip", "pp"])).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check 1 of 3", counts: { pass: 2, unknown: 1 } });
  });
  test("a failure still counts beside unknown repeats, and they are named", () => {
    const result = check(graded("old", "fp"), ["fp", "ip"]);
    expect(result).toMatchObject({ verdict: "stillFailing", counts: { fail: 1, unknown: 1 } });
    expect(result.notes).toContain("1 repeat could not be checked.");
  });
  test("it never replaces the gate", () => expect(check(graded("old", "fp"), ["pp"]).notes).toContain("This does not change the release gate."));
});

describe("missing evidence is never fixed", () => {
  const good = () => graded("r1", "pp"), original = graded("old", "fp");
  const verdict = (result: CaseResult | null, extra: Partial<FixCheckInput> = {}) => fixCheck({ original: repeat(original), planned: 1, repeats: [repeat(result)], before: null, ...extra }).verdict;
  test("a sound repeat is fixed, so the cases below fail for their own reason", () => expect(verdict(good())).toBe("fixed"));
  test("no trace, an incomplete trace, another input or a prompt run", () => {
    expect(verdict(null)).toBe("couldNotCheck");
    expect(verdict({ ...good(), snapshot: { ...good().snapshot, complete: false } })).toBe("couldNotCheck");
    for (const inputMatch of ["mismatch", "unavailable"] as const) expect(verdict({ ...good(), inputMatch })).toBe("couldNotCheck");
    expect(verdict({ ...good(), case: { ...good().case, input: "other" } })).toBe("couldNotCheck");
    expect(verdict({ ...good(), snapshot: { ...good().snapshot, origin: "promptRun" } })).toBe("couldNotCheck");
  });
  test("no checks, fewer checks, other checks or another checker version", () => {
    expect(verdict({ ...good(), checks: [] })).toBe("couldNotCheck");
    expect(verdict({ ...good(), status: "fail", checks: [] })).toBe("couldNotCheck");
    expect(verdict(graded("r1", "p"))).toBe("couldNotCheck");
    expect(verdict(graded("r1", "pp", { rules: [{ kind: "json" }, RULES[1]] }))).toBe("couldNotCheck");
    expect(verdict({ ...good(), checks: good().checks.map(item => ({ ...item, evaluatorVersion: "code:3" })) })).toBe("couldNotCheck");
  });
  test("another expected answer, when a check uses it", () => {
    const rules: Rule[] = [{ kind: "rubric", provider: "openai", model: "m", rubric: "Matches the expected answer", threshold: 1, evidence: { expectedAnswer: true } }];
    const answered = (runId: string, letters: string, expectedAnswer?: string, used = rules) => { const run = graded(runId, letters, { rules: used }); return { ...run, case: { ...run.case, ...(expectedAnswer === undefined ? {} : { expectedAnswer }) } }; };
    const compare = (after?: string, used = rules) => fixCheck({ original: repeat(answered("old", "f", "Refuse the refund", used)), planned: 1, repeats: [repeat(answered("r1", "p", after, used))], before: null });
    expect(compare("Refuse the refund").verdict).toBe("fixed");
    for (const other of ["Refund it", undefined]) {
      expect(compare(other)).toMatchObject({ verdict: "couldNotCheck", repeats: [{ status: "inconclusive", problem: "The run was graded with another expected answer." }] });
    }
    // No check reads it here, so it cannot have changed the result.
    expect(compare("Refund it", [{ kind: "json" }]).verdict).toBe("fixed");
  });
  test("an original that ran on another input, or did not run the agent", () => {
    for (const inputMatch of ["mismatch", "unavailable"] as const) expect(verdict(good(), { original: repeat({ ...original, inputMatch }) })).toBe("couldNotCheck");
    expect(verdict(good(), { original: repeat({ ...original, snapshot: { ...original.snapshot, origin: "promptRun" } }) })).toBe("couldNotCheck");
  });
  test("a failure on another input is not a failure of this one", () => expect(verdict({ ...graded("r1", "fp"), inputMatch: "mismatch" })).toBe("couldNotCheck"));
  test("a repeat that never came back, a run used twice, or the original run itself", () => {
    expect(verdict(good(), { planned: 5 })).toBe("couldNotCheck");
    expect(fixCheck({ original: repeat(original), planned: 2, repeats: [repeat(good()), repeat(good())], before: null })).toMatchObject({ verdict: "couldNotCheck", counts: { pass: 1, unknown: 1 } });
    expect(verdict(graded("old", "pp"))).toBe("couldNotCheck");
  });
  test("an original that has no checks or did not fail", () => {
    for (const other of [graded("old", ""), graded("old", "pp"), graded("old", "ip")]) {
      const result = check(other, ["pp"]);
      expect(result).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check" });
      expect(result.notes[0]).toContain(other.checks.length ? "did not fail" : "at least one check");
    }
  });
  test("the code changed while the repeats ran", () => {
    const repeats = ["2", "3"].map((letter, index) => repeat(graded(`r${index}`, "pp"), { code: code(letter) }));
    const result = fixCheck({ original: repeat(original), planned: 2, repeats, before: null });
    expect(result).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check" });
    expect(result.notes[0]).toBe("The code changed while the repeats ran, so they do not test one version.");
  });
  test("any two repeats on different code block the answer, in every order", () => {
    const vague: CodeVersion = { commit: "b".repeat(40), dirty: false, complete: false, files: [] }, version = (letter: string): CodeVersion => ({ ...code(letter), commit: letter.repeat(40), dirty: false });
    const codes = [vague, version("b"), version("c")];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const repeats = order.map((at, index) => repeat(graded(`r${index}`, "pp"), { code: codes[at] }));
      expect(fixCheck({ original: repeat(original), planned: 3, repeats, before: null }).verdict).toBe("couldNotCheck");
    }
  });
  test("says when it cannot tell whether the repeats ran the same code", () => {
    const note = "We cannot tell whether the code changed while the repeats ran.";
    const vague = (letter: string): CodeVersion => ({ commit: letter.repeat(40), dirty: false, complete: false, files: [] });
    const run = (codes: Array<CodeVersion | null>) => fixCheck({ original: repeat(original), planned: codes.length, repeats: codes.map((item, index) => repeat(graded(`r${index}`, "pp"), { code: item })), before: null });
    for (const codes of [[vague("b"), vague("c")], [code("1"), null], [null, null]]) {
      expect(run(codes).verdict).toBe("fixed");
      expect(run(codes).notes).toContain(note);
    }
    for (const codes of [[code("1"), code("1")], [null], [vague("b")]]) expect(run(codes).notes).not.toContain(note);
  });
  test("a run that the agent did not finish can prove a failure, never a pass", () => {
    const run = (letters: string) => fixCheck({ original: repeat(original), planned: 1, repeats: [repeat(graded("r1", letters), { unproven: "The agent did not finish this run." })], before: null });
    expect(run("pp")).toMatchObject({ verdict: "couldNotCheck", repeats: [{ status: "inconclusive", problem: "The agent did not finish this run." }] });
    expect(run("fp")).toMatchObject({ verdict: "stillFailing", repeats: [{ status: "fail", problem: null }] });
  });
  test("a file that was written while a repeat ran blocks the answer", () => {
    expect(fixCheck({ original: repeat(original), planned: 1, repeats: [repeat(good(), { code: code("1") })], before: null, codeAfter: code("1"), rewritten: true })).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check" });
  });
  test("a check that was stopped proves nothing, but keeps a failure that it saw", () => {
    expect(withoutProof(check(original, ["pp"]))).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check" });
    expect(withoutProof(check(original, ["fp"]))).toMatchObject({ verdict: "stillFailing", headline: "Still failing 1 of 1" });
  });
  test("an unfinished trace is not called another input", () => {
    const run = (inputMatch: "unavailable" | "mismatch") => fixCheck({ original: repeat(original), planned: 1, repeats: [repeat({ ...good(), inputMatch })], before: null }).repeats[0].problem;
    expect(run("unavailable")).toContain("not finished"); expect(run("mismatch")).toContain("same input");
  });
  test("the code after the last repeat counts too", () => {
    const run = (after: CodeVersion | null) => fixCheck({ original: repeat(original), planned: 1, repeats: [repeat(good(), { code: code("1") })], before: null, codeAfter: after });
    expect(run(code("2"))).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check" });
    for (const after of [code("1"), null]) expect(run(after).verdict).toBe("fixed");
  });
  test("steps that arrive after grading take the answer back", () => {
    const fixed = check(original, ["pp", "pp"]), late = withLateRuns(fixed, new Set(["r1"]));
    expect(late).toMatchObject({ verdict: "couldNotCheck", headline: "Could not check 1 of 2", counts: { pass: 1, unknown: 1 }, repeats: [{ status: "pass" }, { status: "inconclusive", problem: LATE_STEPS }] });
    expect(late.notes[0]).toContain(LATE_STEPS);
    expect(withLateRuns(fixed, new Set(["other"]))).toBe(fixed);
    expect(withLateRuns(check(original, ["fp", "pp"]), new Set(["r0"]))).toMatchObject({ verdict: "couldNotCheck", counts: { fail: 0, sameFailure: 0 } });
    // An answer that was blocked for all repeats stays blocked.
    const moved = fixCheck({ original: repeat(original), planned: 1, repeats: [repeat(good(), { code: code("1") })], before: null, codeAfter: code("2") });
    expect(withLateRuns(moved, new Set(["r1"])).headline).toBe("Could not check");
  });
  test("what can never be compared is known before the agent runs", () => {
    expect(comparisonProblem(original)).toBeNull();
    for (const other of [null, graded("old", ""), graded("old", "pp"), graded("old", "ip"), { ...original, inputMatch: "mismatch" as const }]) expect(comparisonProblem(other)).toBeString();
  });
  test("the number of repeats must make sense", () => {
    for (const planned of [0, 11, 1.5, NaN]) expect(() => check(original, ["pp"], { planned })).toThrow(RangeError);
    expect(() => check(original, ["pp", "pp"], { planned: 1 })).toThrow(RangeError);
  });
});

describe("is it the same failure", () => {
  const likeness = (original: Repeat, next: Repeat) => fixCheck({ original, planned: 1, repeats: [next], before: null }).repeats[0].failure;
  test("the same check at another tool step is different", () => {
    const path = (runId: string, step: string) => repeat(graded(runId, "pf", { spanIds: [[], [step]] }));
    expect(likeness(path("old", "t2"), path("r", "t2"))).toBe("same");
    expect(likeness(path("old", "t2"), path("r", "t1"))).toBe("different");
    expect(likeness(path("old", "t2"), repeat(graded("r", "pf")))).toBe("unclear");
    // Several named steps do not single one out, so there is no step to compare.
    expect(likeness(path("old", "t2"), repeat(graded("r", "pf", { spanIds: [[], ["t1", "t2"]] })))).toBe("unclear");
  });
  test("recorded errors are compared by signature", () => {
    const failed = (runId: string, changes?: Partial<Failure>) => repeat(graded(runId, "ppf"), { signature: changes ? error(changes) : null });
    expect(likeness(failed("old", {}), failed("r", {}))).toBe("same");
    for (const changes of [{ step: "lookup" }, { httpStatus: 401 }, { errorClass: "TypeError" }]) expect(likeness(failed("old", {}), failed("r", changes))).toBe("different");
    // Only the text differs, and it may be nothing more than an amount or a duration.
    expect(likeness(failed("old", {}), failed("r", { message: "Ledger is closed now" }))).toBe("unclear");
    expect(likeness(failed("old", {}), failed("r"))).toBe("unclear");
  });
  test("two hidden step names are not proof of a different step", () => {
    const failed = (runId: string, step: string) => repeat(graded(runId, "ppf"), { signature: error({ step }) });
    expect(likeness(failed("old", "password swordfish"), failed("r", "password tuna"))).toBe("unclear");
    const typed = (runId: string, errorClass: string) => repeat(graded(runId, "ppf"), { signature: error({ errorClass }) });
    expect(likeness(typed("old", "openai.RateLimitError"), typed("r", "RateLimitError"))).toBe("unclear");
  });
  test("an unclear failure is still a failure, and says so", () => {
    const result = check(graded("old", "fp"), ["if"]);
    expect(result).toMatchObject({ verdict: "stillFailing", counts: { fail: 1, unclearFailure: 1 } });
    expect(result.notes).toContain("For 1 failure we could not tell whether it is the original one.");
  });
});

describe("how often it failed before", () => {
  test("one sighting is not a rate", () => {
    for (const before of [null, { runs: 1, failed: 1 }, { runs: 3, failed: 0 }, { runs: 2, failed: 3 }, { runs: 2.5, failed: 1 }]) {
      const result = check(graded("old", "fp"), ["pp"], { before });
      expect(result.before).toBeNull();
      expect(result.notes).toContain(RATE_UNKNOWN);
    }
    expect(RATE_UNKNOWN).toBe("We do not know how often this failed before.");
  });
  test("a known rate is stated, and a rare failure may just not have shown up", () => {
    const rare = check(graded("old", "fp"), ["pp", "pp", "pp"], { before: { runs: 5, failed: 1 } });
    expect(rare).toMatchObject({ verdict: "fixed", before: { runs: 5, failed: 1 } });
    expect(rare.notes).toContain("Before, it failed 1 of 5 times. A failure that rare could stay away for 3 repeats by chance.");
    expect(check(graded("old", "fp"), ["pp", "pp", "pp"], { before: { runs: 5, failed: 5 } }).notes).toContain("Before, it failed 5 of 5 times.");
  });
  test("a pass on unchanged code is pointed out", () => {
    const run = (letter: string) => fixCheck({ original: repeat(graded("old", "fp"), { code: code("1") }), planned: 1, repeats: [repeat(graded("r", "pp"), { code: code(letter) })], before: null }).notes;
    expect(run("1")).toContain("No recorded file changed since the original run, so something else made it pass.");
    expect(run("2").join(" ")).not.toContain("No recorded file");
  });
});
