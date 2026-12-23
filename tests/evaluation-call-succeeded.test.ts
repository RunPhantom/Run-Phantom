import { describe, expect, test } from "bun:test";
import { checkSentence, caseNameFor, readCheck } from "../app/src/components/evaluations/check-text";
import { callsCheck } from "../src/evaluations/checks/calls";
import type { CallExpectation, CallsRule, Rule, Snapshot, ToolResultEvidence } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { fitSnapshotExtras } from "../src/evaluations/snapshot-extras";
import { suggestChecks } from "../src/evaluations/suggest-checks";
import { parseRule } from "../src/evaluations/validation";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { jsonResult, lostArguments, lostResult, runWith, textResult, toolCall } from "./helpers/evaluation-w3-a";

const args = { orderId: "4471", amountUsd: 129 };
const refund = (result?: ToolResultEvidence, changes: object = {}) => toolCall("issue_refund", args, { ...(result ? { result } : {}), ...changes });
const worked = refund(jsonResult({ status: "ok", refundId: "rf_1" })), broke = refund(jsonResult({ error: "Ledger timeout" }), { error: true });
const run = (...calls: Parameters<typeof runWith>[0] & object) => { const snapshot = runWith(calls); snapshot.metrics.errorSpans = calls.filter(call => call.error).length; return snapshot; };
const mustWork: CallExpectation = { name: "issue_refund", succeeded: true };
const rule = (calls: CallExpectation[] = [mustWork], options: Partial<CallsRule> = {}): CallsRule => ({ kind: "calls", order: "any", extra: "allow", calls, ...options });
const check = (snapshot: Snapshot, given: Rule = rule()) => { const { status, reason, spanIds } = evaluateRule(given, snapshot); return { status, reason, spanIds }; };

describe("a call that has to work", () => {
  test("a refund that ended in an error does not count, although it was called", () => {
    expect(evaluateRule({ kind: "tools", operation: "required", names: ["issue_refund"] }, run(broke)).status).toBe("pass");
    expect(evaluateRule(rule([{ name: "issue_refund" }]), run(broke)).status).toBe("pass");
    expect(check(run(broke))).toEqual({ status: "fail", reason: "issue_refund call 1 ended in an error.", spanIds: ["span-1"] });
  });
  test("a result that reports a failure does not count, although the step looks healthy", () => {
    for (const result of [jsonResult({ success: false, error: "Ledger timeout" }), jsonResult({ isError: true, content: [{ type: "text", text: "Ledger timeout" }] }), jsonResult([{ type: "text", text: "Error: ledger timeout" }]), textResult("Error: ledger timeout")]) {
      expect(evaluateRule({ kind: "errors", max: 0 }, run(refund(result))).status).toBe("pass");
      expect(check(run(refund(result)))).toEqual({ status: "fail", reason: "issue_refund call 1 returned an error.", spanIds: ["span-1"] });
    }
  });
  test("a retry that worked is enough, and a path without other calls still counts both", () => {
    expect(check(run(broke, worked))).toEqual({ status: "pass", reason: "The run used the expected tool path of 1 call. No failure was recorded for the call that must work.", spanIds: ["span-2"] });
    expect(check(run(broke, worked), rule(undefined, { order: "same" })).status).toBe("pass");
    expect(check(run(broke, worked), rule(undefined, { extra: "forbid" }))).toMatchObject({ status: "fail", reason: "issue_refund was called 2 times. Expected 1." });
    expect(check(run(broke, broke, broke)).reason).toBe("issue_refund was called 3 times, and no call worked.");
  });
  test("the reason never repeats what the tool returned", () => {
    expect(JSON.stringify(evaluateRule(rule(), run(refund(jsonResult({ success: false, error: "Card of Ada Lovelace declined" })))))).not.toContain("Ada");
  });
  test("a tool that was never called is still named as such", () => {
    expect(check(run(toolCall("lookup_order"))).reason).toBe("issue_refund was never called.");
  });
});

describe("evidence that is not enough", () => {
  test("a result that cannot be read never passes", () => {
    for (const status of ["missing", "withheld", "redacted", "truncated", "invalid", "incomplete", "shed"] as const) {
      const outcome = check(run(refund(lostResult(status))));
      expect(outcome.status).toBe("inconclusive");
      expect(outcome.reason).toMatch(/^The results of issue_refund call 1 .+, so it is not known whether it worked\.$/);
    }
    expect(check(run(refund())).status).toBe("inconclusive");
  });
  test("a masked answer and an answer that only reads like an error are left open", () => {
    expect(check(run(refund(jsonResult({ status: "[REDACTED]" })))).status).toBe("inconclusive");
    expect(check(run(refund(jsonResult({ status: "***** " })))).status).toBe("inconclusive");
    const read = toolCall("search_docs", {}, { result: textResult("Failed: what this message means") });
    expect(check(run(read), rule([{ name: "search_docs", succeeded: true }]))).toEqual({ status: "inconclusive", reason: "The result of search_docs call 1 may report a failure, so it is not known whether it worked.", spanIds: ["span-1"] });
  });
  test("a tool that did only part of its work is left open", () => {
    expect(check(run(refund(jsonResult({ failed: 2, succeeded: 3 })))).status).toBe("inconclusive");
  });
  test("an unclear step status is no success", () => {
    const unclear = runWith([worked]); unclear.metrics.errorSpans = null;
    expect(check(unclear)).toMatchObject({ status: "inconclusive", reason: "The trace does not say clearly which steps failed, so it is not known whether issue_refund call 1 worked." });
    const failed = runWith([broke]); failed.metrics.errorSpans = null;
    expect(check(failed).status).toBe("fail");
  });
  test("a readable success decides beside a call whose result was lost", () => {
    for (const order of ["any", "same"] as const) expect(check(run(refund(lostResult("missing")), worked), rule(undefined, { order }))).toMatchObject({ status: "pass", spanIds: ["span-2"] });
    expect(check(run(broke, refund(lostResult("missing")))).status).toBe("inconclusive");
  });
  test("lost arguments cannot save a call that failed", () => {
    const strict = rule([{ ...mustWork, args: { match: "exact", value: args } }]);
    expect(check(run({ ...broke, arguments: lostArguments("redacted") }), strict)).toMatchObject({ status: "fail", reason: "issue_refund call 1 ended in an error." });
    expect(check(run({ ...worked, arguments: lostArguments("redacted") }), strict).status).toBe("inconclusive");
    expect(check(run(worked), strict).status).toBe("pass");
  });
});

describe("in order", () => {
  const lookup = toolCall("lookup_order", {}, { result: jsonResult({ status: "delivered" }) });
  test("only the calls that must work are asked for their result", () => {
    const path = rule([{ name: "lookup_order" }, mustWork], { order: "same", extra: "forbid" });
    expect(check(run({ ...lookup, error: true }, worked), path).status).toBe("pass");
    expect(check(run(lookup, broke), path)).toEqual({ status: "fail", reason: "issue_refund call 1 ended in an error.", spanIds: ["span-2"] });
  });
  test("a success that came too early does not count", () => {
    expect(check(run(worked, lookup, broke), rule([{ name: "lookup_order" }, mustWork], { order: "same" }))).toMatchObject({ status: "fail", reason: "No call to issue_refund worked after lookup_order." });
  });
});

describe("saving and showing it", () => {
  test("only true is accepted, and a path without it is saved as before", () => {
    expect(callsCheck.parse({ ...rule() })).toEqual(rule());
    expect(callsCheck.parse({ ...rule([{ name: "issue_refund" }]) }).calls).toEqual([{ name: "issue_refund" }]);
    for (const succeeded of [false, null, "yes", 1]) expect(() => parseRule({ ...rule(), calls: [{ name: "issue_refund", succeeded }] })).toThrow(EvaluationError);
  });
  test("the sentence, the label and the case name say it", () => {
    expect(checkSentence(rule())).toBe("Calls issue_refund without an error");
    expect(checkSentence(rule([{ name: "lookup_order" }, mustWork], { order: "same" }))).toBe("Calls lookup_order, then issue_refund without an error");
    expect(callsCheck.label(rule())).toContain("issue_refund (must work)");
    expect(caseNameFor(rule())).toBe("issue_refund does not work");
    expect(readCheck(rule())).toEqual({ ok: true, rule: rule() });
  });
  test("a run whose tool failed suggests it, chosen only when no other check would see the failure", () => {
    const suggestion = (snapshot: Snapshot) => suggestChecks(snapshot).find(item => item.rule.kind === "calls");
    expect(suggestion(run(broke))).toEqual({ rule: rule(), selected: false, why: "issue_refund failed. This allows a retry that works." });
    expect(suggestion(run(refund(jsonResult({ success: false }))))).toEqual({ rule: rule(), selected: true, why: "issue_refund returned an error, although its step did not fail." });
    expect(suggestion(run(worked))).toBeUndefined();
  });
  test("an experiment that has to give up evidence keeps the results that this check reads", () => {
    const item = (given: Rule) => ({ case: { id: "a", name: "a", input: "x", sourceRunId: null, rules: [given] }, snapshot: run(refund(jsonResult({ status: "ok", note: "x".repeat(500) }))) });
    const reads = item(rule()), other = item(rule([{ name: "issue_refund" }])), size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    fitSnapshotExtras([reads, other] as never, size([reads, other]) - 300);
    expect([reads.snapshot.tools[0].result?.status, other.snapshot.tools[0].result?.status]).toEqual(["available", "shed"]);
  });
});
