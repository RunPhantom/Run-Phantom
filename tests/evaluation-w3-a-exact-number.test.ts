import { describe, expect, test } from "bun:test";
import { compareExact, exactNumber, sumExact, toNumber } from "../src/evaluations/checks/exact-number";
import { maximumPairing } from "../src/evaluations/checks/pairing";
import { firstDifference, ignoreTree } from "../src/evaluations/checks/json-difference";
import { randomFrom } from "./helpers/evaluation-w3-a";

describe("exact numbers", () => {
  const compare = (a: number, b: number) => compareExact(exactNumber(a), exactNumber(b));
  test("comparison agrees with the recorded decimals", () => {
    for (const [a, b, order] of [[0.1, 0.2, -1], [0.3, 0.3, 0], [-0, 0, 0], [1e21, 1e21, 0], [1e21, 999999999999999900000, 1], [-5, -4.99, -1], [5e-324, 0, 1], [1.7976931348623157e308, 1e308, 1], [100, 1e2, 0], [0.1 + 0.2, 0.3, 1]] as const) {
      expect(compare(a, b)).toBe(order);
      expect(compare(b, a)).toBe(order === 0 ? 0 : order === 1 ? -1 : 1);
    }
  });
  test("a sum is not rounded, so it can be above a limit that the rounded sum would meet", () => {
    expect(0.1 + 0.2 > 0.3).toBe(true);
    expect(compareExact(sumExact([0.1, 0.2].map(exactNumber)), exactNumber(0.3))).toBe(0);
    const above = sumExact([100, 1e-17].map(exactNumber));
    expect(toNumber(above)).toBe(100);
    expect(compareExact(above, exactNumber(100))).toBe(1);
    expect(compareExact(sumExact([]), exactNumber(0))).toBe(0);
  });
  test("a sum does not depend on the order of its parts", () => {
    const values = [1766361600000.125, -1766361599999.9, 0.1, 1e-7, -0.3, 1e21];
    const forward = sumExact(values.map(exactNumber)), backward = sumExact([...values].reverse().map(exactNumber));
    expect(compareExact(forward, backward)).toBe(0);
  });
  test("a value that is not finite is refused instead of being compared", () => {
    for (const value of [NaN, Infinity, -Infinity]) expect(() => exactNumber(value)).toThrow(RangeError);
  });
});

describe("maximum pairing", () => {
  function bestByTrying(edges: boolean[][], row = 0, used = 0): number {
    if (row === edges.length) return 0;
    let best = bestByTrying(edges, row + 1, used);
    edges[row].forEach((edge, column) => { if (edge && !(used >> column & 1)) best = Math.max(best, 1 + bestByTrying(edges, row + 1, used | 1 << column)); });
    return best;
  }
  test("moves an earlier choice when a later item needs it", () => {
    const edges = [[true, true], [true, false]];
    expect(maximumPairing(2, 2, (left, right) => edges[left][right])).toEqual([1, 0]);
  });
  test("is valid and as large as an exhaustive search on random graphs", () => {
    const pick = randomFrom(7);
    for (let round = 0; round < 1500; round++) {
      const left = pick(6), right = pick(7), density = 1 + pick(4);
      const edges = Array.from({ length: left }, () => Array.from({ length: right }, () => pick(5) < density));
      const pairs = maximumPairing(left, right, (a, b) => edges[a][b]);
      const chosen = pairs.filter(item => item >= 0);
      expect(pairs).toHaveLength(left);
      expect(new Set(chosen).size).toBe(chosen.length);
      expect(pairs.every((item, index) => item < 0 || edges[index][item])).toBe(true);
      expect(chosen.length).toBe(bestByTrying(edges));
    }
  });
  test("handles 20 expected calls against 200 captured ones in bounded lookups", () => {
    let lookups = 0;
    const pairs = maximumPairing(20, 200, (left, right) => { lookups++; return right >= 180 && right - 180 <= left; });
    expect(pairs.every(item => item >= 180)).toBe(true);
    expect(lookups).toBeLessThanOrEqual(20 * 20 * 200);
  });
});

describe("JSON differences", () => {
  const same = (actual: unknown, expected: unknown, match: "exact" | "partial" = "exact", ignore: string[] = []) => firstDifference(actual, expected, match, ignoreTree(ignore)) === null;
  test("values are compared by type, never by how they look", () => {
    for (const [actual, expected] of [["129", 129], [129, "129"], [true, 1], [null, 0], [null, ""], [[], {}], [{}, []], [[1], 1], [false, null], ["true", true]]) {
      expect(same(actual, expected)).toBe(false);
      expect(same(actual, expected, "partial")).toBe(false);
    }
    expect(same({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
    expect(same({ b: 1, a: 2 }, { a: 2, b: 1 })).toBe(true);
  });
  test("exact refuses an extra property and partial allows it at any object level", () => {
    const actual = { order: { id: 1, note: "x" }, amount: 5 };
    expect(same(actual, { order: { id: 1 } })).toBe(false);
    expect(same(actual, { order: { id: 1 } }, "partial")).toBe(true);
    expect(same(actual, { order: { id: 2 } }, "partial")).toBe(false);
    expect(same(actual, { order: { id: 1 }, missing: null }, "partial")).toBe(false);
  });
  test("partial still compares arrays in full, including the objects inside them", () => {
    expect(same({ ids: [1, 2, 3] }, { ids: [1, 2] }, "partial")).toBe(false);
    expect(same({ ids: [2, 1] }, { ids: [1, 2] }, "partial")).toBe(false);
    expect(same({ items: [{ id: 1, qty: 2 }] }, { items: [{ id: 1 }] }, "partial")).toBe(false);
    expect(same({ items: [{ id: 1 }], more: 1 }, { items: [{ id: 1 }] }, "partial")).toBe(true);
  });
  test("an ignored path is removed from both sides and nothing beside it is", () => {
    expect(same({ id: 1, requestId: "a" }, { id: 1, requestId: "b" }, "exact", ["requestId"])).toBe(true);
    expect(same({ id: 1 }, { id: 1, requestId: "b" }, "partial", ["requestId"])).toBe(true);
    expect(same({ id: 1, requestId: "a" }, { id: 1 }, "exact", ["requestId"])).toBe(true);
    expect(same({ id: 2, requestId: "a" }, { id: 1, requestId: "b" }, "exact", ["requestId"])).toBe(false);
    expect(same({ meta: { at: 1, by: "x" } }, { meta: { at: 2, by: "y" } }, "exact", ["meta.at"])).toBe(false);
    expect(same({ meta: { at: 1, by: "x" } }, { meta: { at: 2, by: "y" } }, "exact", ["meta.at", "meta"])).toBe(true);
    expect(same({ meta: { at: 1, by: "x" } }, { meta: { at: 2, by: "y" } }, "exact", ["meta", "meta.at"])).toBe(true);
    expect(same({ meta: 1 }, { other: 1 }, "exact", ["meta.at"])).toBe(false);
    const nested = (at: number, id: number) => ({ order: { audit: { at }, at: 1, id } });
    expect(same(nested(1, 1), nested(2, 1), "exact", ["order.audit.at"])).toBe(true);
    expect(same(nested(1, 1), nested(2, 2), "exact", ["order.audit.at"])).toBe(false);
    expect(same({ order: { audit: {}, at: 1 } }, { order: { audit: {}, at: 2 } }, "exact", ["order.audit.at"])).toBe(false);
  });
  test("ignoring list items keeps the remaining items in step", () => {
    expect(same([1, 2, 3], [9, 2, 3], "exact", ["0"])).toBe(true);
    expect(same([1, 2, 3], [9, 2, 8], "exact", ["0", "2"])).toBe(true);
    expect(same([1, 2, 3], [9, 3, 2], "exact", ["0"])).toBe(false);
    expect(same([1, 2], [1], "exact", ["1"])).toBe(true);
    expect(same([{ id: 1, at: 1 }, { id: 2, at: 1 }], [{ id: 1, at: 1 }, { id: 2, at: 5 }], "exact", ["1.at"])).toBe(true);
    expect(same([{ id: 1, at: 1 }], [{ id: 1, at: 5 }], "exact", ["00.at"])).toBe(false);
  });
  test("the reported path never contains a property name that only the captured value has", () => {
    expect(firstDifference({ order: { id: 1, "secret-name": 2 } }, { order: { id: 1 } }, "exact")).toMatchObject({ path: "order", problem: "unexpected" });
    expect(firstDifference({ order: { id: 1 } }, { order: { id: 1, qty: 1 } }, "exact")).toMatchObject({ path: "order.qty", problem: "missing" });
    expect(firstDifference({ ids: [1] }, { ids: [1, 2] }, "exact")).toMatchObject({ path: "ids", problem: "length" });
    expect(firstDifference({ ids: [1, 3] }, { ids: [1, 2] }, "exact")).toMatchObject({ path: "ids.1", problem: "different", actual: 3, expected: 2 });
    expect(firstDifference(5, 6, "exact")).toMatchObject({ path: "", problem: "different" });
  });
  test("a property inherited from Object is not a match", () => {
    expect(firstDifference({}, { toString: "x" }, "partial")).toMatchObject({ path: "toString", problem: "missing" });
    expect(same(Object.assign(Object.create(null) as object, { a: 1 }), { a: 1 })).toBe(true);
  });
});
