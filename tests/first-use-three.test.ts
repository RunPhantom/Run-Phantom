import { describe, expect, test } from "bun:test";
import { repeatLine } from "../src/evaluations/cli-prove";
import type { FixCheckRepeat } from "../src/evaluations/fix-loop-protocol";
import { fixBrief } from "../src/evaluations/fix-brief";
import type { CaseResult, Rule, Snapshot } from "../src/evaluations/protocol";
import { calledOnce, checkThatFails } from "../src/evaluations/run-review/checks";
import { evaluateRule } from "../src/evaluations/rules";
import { suggestChecks } from "../src/evaluations/suggest-checks";
import { jsonResult, runWith, textResult, toolCall } from "./helpers/evaluation-w3-a";
import { caseResult } from "./helpers/evaluation-w3-c";

const RUN = "0af7651916cd43dd8448eb211c80319c", CASE = "0b0f6a34-9d0e-4c5b-8a51-7a52f1f0c001", EXPERIMENT = "5f6c1f0e-2d6b-4f0e-9a43-1c5e7b9d2002";
const lookup = toolCall("lookup_order", { orderId: "4471" }, { result: jsonResult({ total: 129 }) });
const refund = (changes: Partial<Snapshot["tools"][number]> = {}) => toolCall("issue_refund", { orderId: "4471", amount: 129 }, { result: jsonResult({ ok: true }), ...changes });
const chosen = (run: Snapshot, good: Snapshot | null = null) => suggestChecks(run, good).filter(item => item.selected).map(item => item.rule);
const passes = (rules: Rule[], run: Snapshot) => rules.every(rule => evaluateRule(rule, run).status === "pass");
const works: Rule = { kind: "calls", order: "any", extra: "allow", calls: [{ name: "issue_refund", succeeded: true }] };

describe("the checks that are chosen for a bad run", () => {
  const good = runWith([lookup, refund()]), lazy = runWith([lookup]);
  const failing = (...calls: Parameters<typeof runWith>[0] & object) => { const run = runWith(calls); run.metrics.errorSpans = 1; return run; };
  const bad: Array<[string, Snapshot, Snapshot | null]> = [
    ["called twice with the same input", runWith([lookup, refund(), refund()]), null],
    ["called more often than in the good run", runWith([lookup, refund(), refund({ arguments: { status: "available", source: "inputPayload", value: { orderId: "4471", amount: 5 } } })]), good],
    ["failed", failing(lookup, refund({ error: true, result: undefined })), null],
    ["failed and then worked", failing(lookup, refund({ error: true, result: undefined }), refund()), null],
  ];
  test.each(bad)("a tool that %s: a good run passes, and one that never calls the tool does not", (_name, run, compared) => {
    const rules = chosen(run, compared);
    expect(passes(rules, run)).toBe(false);
    expect(passes(rules, good)).toBe(true);
    expect(passes(rules, lazy)).toBe(false);
  });
  test("a result that says nothing asks only for the call, so that a good run is not left undecided", () => {
    const vague = refund({ result: textResult("Refund could not be confirmed yet") }), rules = chosen(runWith([lookup, vague, vague]));
    expect(rules).toContainEqual({ kind: "tools", operation: "required", names: ["issue_refund"] });
    expect(passes(rules, runWith([lookup, vague]))).toBe(true);
  });
  test.each([
    ["a number as ID", (order: number) => ({ orderId: order, currency: "EUR" })], ["two IDs", (order: number) => ({ shopId: "s1", orderId: `${order}` })], ["the ID of a person", (order: number) => ({ customer_id: "c1", note: `${order}` })],
    ["a text ID beside a number", (order: number) => ({ customerId: "c1", orderId: order })], ["no ID", (order: number) => ({ reason: "damaged", sku: `${order}` })], ["one value", (order: number) => ({ city: `${order}` })], ["one ID", (order: number) => ({ orderId: `${order}` })],
  ])("one call for each of two orders is no repeat: %s", (_name, input) => {
    const call = (order: number) => toolCall("issue_refund", input(order), { result: jsonResult({ ok: true }) }), rules = chosen(runWith([call(1), call(1), call(2)]));
    expect(passes(rules, runWith([call(1), call(2)]))).toBe(true);
    for (const wrong of [[call(1), call(1), call(2)], [call(2), call(2)], []]) expect(passes(rules, runWith(wrong))).toBe(false);
  });
  test("the ID of the work is compared, and not the one of a person or a request, which is new for each repeat", () => {
    const call = (request: string) => refund({ arguments: { status: "available", source: "inputPayload", value: { customerId: "c1", orderId: "4471", requestId: request } } });
    const rules = chosen(runWith([lookup, call("r1"), call("r1")]));
    expect(rules[0]).toEqual({ kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 });
    expect(passes(rules, runWith([lookup, call("r1"), call("r2")]))).toBe(false);
  });
  test("a good run that needed the same second try passes", () => {
    const retried = () => failing(lookup, refund({ error: true, result: undefined }), refund()), rules = chosen(retried(), retried());
    expect(rules).toEqual([works]);
    expect(passes(rules, retried())).toBe(true);
  });
  const call = (name: string, input: unknown, changes: Partial<Snapshot["tools"][number]> = {}) => toolCall(name, input, { result: jsonResult({ ok: true }), ...changes });
  const search = () => call("web_search", { q: "refund" }), status = () => call("get_status", { orderId: "1" }), item = (sku: string) => call("add_item", { cartId: "c1", sku });
  const failedStatus = () => call("get_status", { orderId: "1" }, { error: true, result: undefined });
  const errors = (snapshot: Snapshot) => ({ ...snapshot, metrics: { ...snapshot.metrics, errorSpans: snapshot.tools.filter(tool => tool.error).length } });
  test.each([
    ["never called the tool that failed", errors(runWith([lookup, call("delete_account", { id: "1" }, { error: true, result: undefined }), refund()])), good],
    ["never called the tool that was repeated", runWith([lookup, search(), search(), refund()]), good],
    ["called another item under the same ID", runWith([item("A"), item("A"), item("B")]), runWith([item("A"), item("B")])],
    ["repeated the call less often", runWith([status(), status(), status()]), runWith([status(), status()])],
    ["never called the tool that returned an error", runWith([lookup, call("notify", { id: "1" }, { result: jsonResult({ success: false }) }), refund(), refund()]), good],
    ["called the tool with a result that says nothing", runWith([lookup, refund(), refund()]), runWith([lookup, refund({ result: textResult("Refund could not be confirmed yet") })])],
    ["needed fewer second tries", errors(runWith([failedStatus(), failedStatus(), status()])), errors(runWith([failedStatus(), status()]))],
  ])("no chosen check fails a good run that %s", (_name, run, compared) => {
    const rules = chosen(run, compared);
    expect(passes(rules, compared)).toBe(true);
    expect(passes(rules, run)).toBe(false);
    expect(passes(rules, runWith())).toBe(false);
  });
  test("an ID that holds two different calls is a place, also without a good run", () => {
    const post = (text: string) => call("post", { spaceId: "s1", text });
    expect(chosen(runWith([post("a"), post("a"), post("b")]))[0]).toEqual({ kind: "limit", measure: "sameCalls", tool: "post", max: 1 });
    const inputs = ["a", "a", "b"].map(text => ({ spaceId: "s1", text }));
    expect(calledOnce("post", inputs[0], 2, inputs)[0].rule).toEqual({ kind: "limit", measure: "sameCalls", tool: "post", max: 1 });
  });
  test("a name with a dot cannot be a path, so the whole input is compared", () => {
    const dotted = call("issue_refund", { "order.id": "1" }), rules = chosen(runWith([dotted, dotted]));
    expect(passes(rules, runWith([dotted]))).toBe(true);
    expect(passes(rules, runWith([dotted, dotted]))).toBe(false);
  });
  test("a run review offers the same limits", () => {
    const pay = (order: number) => call("issue_refund", { orderId: order, currency: "EUR" }), found = checkThatFails(calledOnce("issue_refund", { orderId: 1, currency: "EUR" }, 2), runWith([pay(1), pay(1)])).check!;
    expect(passes(found.rules, runWith([pay(1), pay(2)]))).toBe(true);
    for (const wrong of [[pay(2), pay(2)], [lookup]]) expect(passes(found.rules, runWith(wrong))).toBe(false);
  });
  test("the check on the mistake comes first, because it names the case", () => {
    expect(chosen(runWith([lookup, refund(), refund()]))).toEqual([{ kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 }, works]);
  });
});

describe("a failed check that counts calls", () => {
  const span = (number: number) => `00f067aa0ba90${String(number).padStart(3, "0")}`;
  const brief = (rule: Rule, truncated = false) => {
    const snapshot = runWith([lookup, refund(), refund()].map((call, index) => ({ ...call, spanId: span(index + 1) }))), base = caseResult(CASE, "fail", { runId: RUN });
    const failed: CaseResult = { ...base, case: { ...base.case, rules: [rule] }, checks: [{ ...evaluateRule(rule, snapshot), truncated }], snapshot };
    return fixBrief({ failed, good: null, experimentId: EXPERIMENT, code: { before: null, after: null } });
  };
  test("the brief names the first call past the limit", () => {
    for (const rule of [{ kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 }, { kind: "limit", measure: "sameCalls", max: 1 }] as Rule[]) {
      const text = brief(rule);
      expect(text).toContain("Tool step 3 is the first call past the limit of 1.\n\nTool step 3: issue_refund.");
      expect(text).toContain(`get_span_payload {"span_id":"${span(3)}","target":"input"}`);
    }
  });
  test("a shortened list of steps cannot name one", () => {
    expect(brief({ kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 }, true)).toContain("No single step could be named.");
  });
});

test("eval prove says why a new run failed", () => {
  const check = (status: "pass" | "fail", reason: string) => ({ status, reason, actual: null, expected: null });
  const repeat = (changes: Partial<FixCheckRepeat>): FixCheckRepeat => ({ runId: "abc", status: "fail", failure: "same", problem: null, checks: [], durationMs: 1, totalTokens: 1, costUsd: null, ...changes });
  const line = (changes: Partial<FixCheckRepeat>) => repeatLine(repeat(changes), 0, 5, "http://127.0.0.1:5947");
  const checks = [check("fail", "issue_refund was never called."), check("pass", "No step failed."), check("fail", "Used 600 tokens. The limit is 450.")];
  expect(line({ checks })).toBe("Run 1 of 5: failed. issue_refund was never called. Used 600 tokens. The limit is 450.  http://127.0.0.1:5947/runs/abc");
  expect(line({ checks, problem: "Another reason." })).toBe("Run 1 of 5: failed. Another reason.  http://127.0.0.1:5947/runs/abc");
  expect(line({ status: "pass", checks: [checks[1]] })).toBe("Run 1 of 5: passed  http://127.0.0.1:5947/runs/abc");
});
