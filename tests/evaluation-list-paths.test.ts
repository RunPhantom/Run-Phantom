import { describe, expect, test } from "bun:test";
import { fieldsOf, isInside } from "../app/src/components/evaluations/run-facts";
import { callsFromSnapshot, changingPaths } from "../src/evaluations/calls-from-snapshot";
import { evaluatorVersion, isSavedVersionKnown } from "../src/evaluations/evaluator-versions";
import type { Rule } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { parseRule } from "../src/evaluations/validation";
import { runWith, toolCall } from "./helpers/evaluation-w3-a";

const order = (items: unknown, more: object = {}) => runWith([toolCall("create_order", { items, ...more })]);
const line = (sku: string, quantity: number, lineId: string) => ({ sku, quantity, lineId });
const path = (value: unknown, ignore: string[], match: "exact" | "partial" = "exact"): Rule => parseRule({ kind: "calls", order: "same", extra: "forbid", calls: [{ name: "create_order", args: { match, value, ignore } }] });
const expected = { items: [line("A", 1, "l1"), line("B", 2, "l2")] };

describe("ignoring a field in every entry of a list", () => {
  const rule = path(expected, ["items.*.lineId"]);
  test("leaves the rest of each entry compared", () => {
    expect(evaluateRule(rule, order([line("A", 1, "x"), line("B", 2, "y")])).status).toBe("pass");
    expect(evaluateRule(rule, order([line("A", 1, "x"), line("B", 3, "y")]))).toMatchObject({ status: "fail", reason: "create_order call 1: argument items.1.quantity is different." });
    expect(evaluateRule(rule, order([line("A", 1, "x")])).reason).toBe("create_order call 1: argument items has a different number of entries.");
    expect(evaluateRule(rule, order([line("A", 1, "x"), { ...line("B", 2, "y"), gift: true }])).status).toBe("fail");
    expect(evaluateRule(rule, order([line("A", 1, "x"), { sku: "B", quantity: 2 }])).status).toBe("pass");
  });
  test("works below other lists, at the top level, and beside a path to one entry", () => {
    const boxes = { boxes: [{ items: [{ id: "1", sku: "A" }] }, { items: [{ id: "2", sku: "B" }] }] };
    expect(evaluateRule(path(boxes, ["boxes.*.items.*.id"]), runWith([toolCall("create_order", { boxes: [{ items: [{ id: "8", sku: "A" }] }, { items: [{ id: "9", sku: "B" }] }] })])).status).toBe("pass");
    expect(evaluateRule(path([{ id: 1, a: 1 }], ["*.id"]), runWith([toolCall("create_order", [{ id: 2, a: 1 }])])).status).toBe("pass");
    const both = path(expected, ["items.*.lineId", "items.0.quantity"]);
    expect(evaluateRule(both, order([line("A", 9, "x"), line("B", 2, "y")])).status).toBe("pass");
    expect(evaluateRule(both, order([line("A", 1, "x"), line("B", 9, "y")])).status).toBe("fail");
    expect(evaluateRule(path(expected, ["items.0", "items.*.lineId"]), order([line("Z", 9, "x"), line("B", 2, "y")])).status).toBe("pass");
  });
  test("ignoring the entries still compares how many there are", () => {
    const tags = path({ items: ["t1", "t2"] }, ["items.*"]);
    expect(evaluateRule(tags, order(["x", "y"])).status).toBe("pass");
    expect(evaluateRule(tags, order(["x"])).status).toBe("fail");
    expect(evaluateRule(path({ items: ["t1", "t2"] }, ["items"]), order(["x"])).status).toBe("pass");
  });
  test("a mask in an ignored field does not matter, and one beside it does", () => {
    expect(evaluateRule(rule, order([line("A", 1, "****"), line("B", 2, "y")])).status).toBe("pass");
    expect(evaluateRule(rule, order([line("****", 1, "x"), line("B", 2, "y")])).status).toBe("inconclusive");
  });
  test("in an object a star is an ordinary name", () => {
    const named = path({ map: { "*": 1, a: 1 } }, ["map.*"]), run = (map: object) => runWith([toolCall("create_order", { map })]);
    expect(evaluateRule(named, run({ "*": 2, a: 1 })).status).toBe("pass");
    expect(evaluateRule(named, run({ "*": 1, a: 2 })).status).toBe("fail");
  });
  test("only such a rule gets a new version, so other results stay comparable", () => {
    expect(evaluatorVersion(rule)).toBe("calls:3");
    expect(evaluatorVersion(path(expected, ["items.0.lineId"]))).toBe("calls:2");
    expect(evaluatorVersion(path({ rate: 1 }, ["a*b"]))).toBe("calls:2");
    expect(evaluateRule(rule, order(expected.items)).evaluatorVersion).toBe("calls:3");
    for (const calls of [null, [null], [{ args: null }]]) expect(evaluatorVersion({ kind: "calls", order: "same", extra: "forbid", calls } as unknown as Rule)).toBe("calls:2");
    expect(isSavedVersionKnown({ evaluatorVersion: "calls:3" })).toBe(true);
  });
});

describe("a tool path from two good runs", () => {
  const learn = (one: ReturnType<typeof order>, two: ReturnType<typeof order>) => {
    const ignore = changingPaths(one, two), draft = callsFromSnapshot(one, { order: "same", args: "exact", ignore });
    if (!draft.ok) throw new Error(draft.reason);
    return { ignore, rule: draft.rule };
  };
  test("ignores only what changed inside a list, so a wrong amount fails", () => {
    const { ignore, rule } = learn(order([line("A", 1, "l1"), line("B", 2, "l2")]), order([line("A", 1, "m1"), line("B", 2, "m2")]));
    expect(ignore).toEqual([["items.*.lineId"]]);
    expect(evaluateRule(rule, order([line("A", 1, "n1"), line("B", 2, "n2")])).status).toBe("pass");
    expect(evaluateRule(rule, order([line("A", 100, "n1"), line("B", 2, "n2")])).status).toBe("fail");
  });
  test("ignores the whole list when a change in it cannot be named, or not in full", () => {
    const wide = (value: string) => [Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`f${index}`, value]))];
    for (const [one, two] of [[order([{ "user.id": "1", n: 1 }]), order([{ "user.id": "2", n: 1 }])], [order(wide("a")), order(wide("b"))]]) {
      const { ignore, rule } = learn(one, two);
      expect(ignore).toEqual([["items"]]);
      expect(evaluateRule(rule, two).status).toBe("pass");
    }
    expect(learn(order([{ "user.id": "1", id: 1 }]), order([{ "user.id": "1", id: 2 }])).ignore).toEqual([["items.*.id"]]);
  });
  test("ignores the whole list when its length changed", () => {
    expect(learn(order([1]), order([1, 2])).ignore).toEqual([["items"]]);
    expect(learn(order(["a", "b"]), order(["c", "d"])).ignore).toEqual([["items.*"]]);
    expect(learn(order([[1], [2]]), order([[1], [3]])).ignore).toEqual([["items.*.*"]]);
  });
});

test("the editor offers one field for all entries of a list", () => {
  expect(fieldsOf(expected, "together")).toEqual([{ path: "items.*.sku", value: "A" }, { path: "items.*.quantity", value: 1 }, { path: "items.*.lineId", value: "l1" }]);
  expect(fieldsOf({ items: [{ a: 1 }, { b: 2 }] }, "together").map(field => field.path)).toEqual(["items.*.a", "items.*.b"]);
  expect(fieldsOf(expected).map(field => field.path)).toContain("items.1.sku");
  expect([isInside("items.*.sku", "items"), isInside("items.*.sku", "items.*"), isInside("items", "items"), isInside("itemsets.a", "items")]).toEqual([true, true, false, false]);
});
