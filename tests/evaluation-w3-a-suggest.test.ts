import { describe, expect, test } from "bun:test";
import { callsFromSnapshot, changingPaths } from "../src/evaluations/calls-from-snapshot";
import type { Rule, Snapshot } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { suggestChecks } from "../src/evaluations/suggest-checks";
import { parseRule } from "../src/evaluations/validation";
import { lostArguments, runWith, toolCall } from "./helpers/evaluation-w3-a";

const lookup = toolCall("lookup_order", { orderId: "4471" }), policy = toolCall("check_policy", { orderId: "4471" }), refund = (more: object = {}) => toolCall("issue_refund", { orderId: "4471", amountUsd: 129, ...more });
const good = runWith([lookup, policy, refund()]);
const twice = runWith([lookup, policy, refund(), refund()]);

describe("a tool path from a good run", () => {
  test("passes on that run, and fails on one that refunds twice, naming the extra call", () => {
    for (const order of ["same", "any"] as const) for (const args of ["exact", "partial", "none"] as const) {
      const draft = callsFromSnapshot(good, { order, args });
      if (!draft.ok) throw new Error(draft.reason);
      expect(evaluateRule(draft.rule, good).status).toBe("pass");
      expect(evaluateRule(draft.rule, twice)).toMatchObject({ status: "fail", reason: "issue_refund was called 2 times. Expected 1.", spanIds: ["span-4"] });
      expect(parseRule(JSON.parse(JSON.stringify(draft.rule)))).toEqual(draft.rule);
    }
  });
  test("says why a run cannot give one", () => {
    const reason = (snapshot: Snapshot, order: "same" | "any" = "same", args: "exact" | "none" = "exact") => { const draft = callsFromSnapshot(snapshot, { order, args }); return draft.ok ? "ok" : draft.reason; };
    const { toolInventory: _inventory, ...older } = good, hidden = runWith([toolCall("issue_refund", {}, { arguments: lostArguments("redacted") })]), together = runWith([toolCall("a", {}, { startedAt: 1, endedAt: 9 }), toolCall("b", {}, { startedAt: 2, endedAt: 5 })]);
    expect(reason(runWith())).toBe("This run called no tools.");
    expect(reason({ ...good, toolsComplete: false })).toContain("does not show whether every tool");
    expect(reason(older)).toContain("looked for missing tool steps");
    expect(reason(runWith(Array.from({ length: 21 }, () => refund())))).toBe("This run made 21 tool calls. A tool path holds at most 20.");
    expect(reason(hidden)).toBe("The arguments of issue_refund were redacted. Compare names only instead.");
    expect([reason(hidden, "same", "none"), reason(together, "any")]).toEqual(["ok", "ok"]);
    expect(reason(together)).toContain("a and b overlap");
    expect(reason(runWith([toolCall("a", { text: "x".repeat(5000) })]))).toContain("Compare names only instead.");
  });
  test("ignores what changes between two runs with the same input", () => {
    const one = runWith([lookup, refund({ requestId: "r1", at: { ms: 1 } })]), two = runWith([lookup, refund({ requestId: "r2", at: { ms: 2 }, trace: "t" })]);
    const ignore = changingPaths(one, two);
    expect(ignore).toEqual([[], ["requestId", "at.ms", "trace"]]);
    const draft = callsFromSnapshot(one, { order: "same", args: "exact", ignore });
    if (!draft.ok) throw new Error(draft.reason);
    expect([evaluateRule(draft.rule, one).status, evaluateRule(draft.rule, two).status]).toEqual(["pass", "pass"]);
    expect(evaluateRule(draft.rule, runWith([lookup, refund({ amountUsd: 1 })])).status).toBe("fail");
    expect(changingPaths(one, good)).toEqual([]);
  });
});

describe("suggested checks", () => {
  /** Keeps an agent from passing the check on the mistake by never calling the tool. */
  const called: Rule = { kind: "tools", operation: "required", names: ["issue_refund"] };
  const chosen = (...given: Parameters<typeof suggestChecks>) => suggestChecks(...given).filter(item => item.selected).map(item => item.rule);
  const offered = (...given: Parameters<typeof suggestChecks>) => suggestChecks(...given).filter(item => !item.selected).map(item => item.rule);
  test("a double refund suggests the repeated call, with or without a good run", () => {
    const repeat: Rule = { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 };
    expect(chosen(twice)).toEqual([repeat, called]);
    expect(chosen(twice, good)).toEqual([repeat, called]);
    expect([evaluateRule(repeat, twice).status, evaluateRule(repeat, good).status]).toEqual(["fail", "pass"]);
  });
  test("an order number is an ID as well", () => {
    const order = toolCall("issue_refund", { orderId: 4471, amountUsd: 129 }), repeat: Rule = { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 };
    expect(chosen(runWith([order, order]))).toEqual([repeat, called]);
    expect(evaluateRule(repeat, runWith([order, order])).status).toBe("fail");
  });
  test("a second call with other values is found by comparing with the good run", () => {
    expect(chosen(runWith([lookup, policy, refund(), refund({ amountUsd: 5 })]), good)).toEqual([{ kind: "toolCount", name: "issue_refund", groupBy: "", max: 1 }, called]);
    expect(chosen(twice, twice)).toEqual([]);
  });
  test("a failed step, a skipped tool and another order each get their check", () => {
    const failed = runWith([lookup, policy, { ...refund(), error: true }], {}); failed.metrics.errorSpans = 1;
    expect(chosen(failed, good)).toEqual([{ kind: "errors", max: 0 }, called]);
    const recovered = runWith([lookup, policy, { ...refund(), error: true }, refund({ retry: 1 })]); recovered.metrics.errorSpans = 1;
    expect(offered(recovered)).toEqual([{ kind: "errors", max: 1 }]);
    expect(chosen(runWith([lookup, refund()]), good)).toEqual([{ kind: "tools", operation: "required", names: ["check_policy"] }]);
    expect(chosen(runWith([lookup, refund(), policy]), good)).toEqual([{ kind: "tools", operation: "sequence", names: ["check_policy", "issue_refund"] }]);
  });
  test("figures and higher use are offered, not chosen", () => {
    const reply = (value: string, totalTokens: number) => ({ ...good, output: { ...good.output, value }, metrics: { ...good.metrics, totalTokens } });
    expect(suggestChecks(reply("Refund done.", 500), reply("I refunded $1,129.50 for order 4471.", 100)).map(item => [item.selected, item.rule])).toEqual([
      [false, { kind: "output", operation: "contains", value: "$1,129.50" }], [false, { kind: "output", operation: "contains", value: "4471" }], [false, { kind: "budget", metric: "totalTokens", max: 120 }]]);
    expect(suggestChecks(reply("a", 119), reply("a", 100)).some(item => item.rule.kind === "budget")).toBe(false);
  });
  test("a linked tool is chosen only when nothing else explains the failure", () => {
    const required: Rule = { kind: "tools", operation: "required", names: ["issue_refund"] };
    expect(chosen(good, null, "issue_refund")).toEqual([required]);
    const lookedUpTwice = runWith([lookup, lookup, refund()]);
    expect(chosen(lookedUpTwice, null, "issue_refund")).not.toContainEqual(required);
    expect(offered(lookedUpTwice, null, "issue_refund")).toContainEqual(required);
  });
  test("a clean run still offers something, and nothing that cannot be saved", () => {
    expect(suggestChecks(good).map(item => item.selected)).toEqual([false, false, false, false]);
    expect(suggestChecks({ ...good, complete: false, tools: [], metrics: { ...good.metrics, errorSpans: null } }).map(item => item.rule)).toEqual([{ kind: "errors", max: 0 }]);
    const secret = runWith([toolCall("send", { api_key: "abc" }), toolCall("send", { api_key: "abc" })]);
    for (const { rule } of suggestChecks(secret)) expect(parseRule(rule)).toEqual(rule);
  });
});
