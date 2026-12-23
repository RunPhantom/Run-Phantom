import { describe, expect, test } from "bun:test";
import type { Status } from "../src/evaluations/protocol";
import { isMustPass, tagKey, tagResults, UNTAGGED } from "../src/evaluations/tag-results";

const item = (status: Status, ...tags: string[]) => ({ status, tags });

describe("results by tag", () => {
  test("a case counts once under each of its tags and untagged cases stay visible", () => {
    const rows = tagResults([item("pass", "refund", "safety"), item("fail", "refund"), item("inconclusive", "billing"), item("pass")], []);
    expect(rows).toEqual([
      { tag: "billing", total: 1, pass: 0, fail: 0, inconclusive: 1, mustPass: false },
      { tag: "refund", total: 2, pass: 1, fail: 1, inconclusive: 0, mustPass: false },
      { tag: "safety", total: 1, pass: 1, fail: 0, inconclusive: 0, mustPass: false },
      { tag: UNTAGGED, total: 1, pass: 1, fail: 0, inconclusive: 0, mustPass: false },
    ]);
  });
  test("a repeated tag on one case is counted once", () => {
    expect(tagResults([item("fail", "refund", "refund", " refund ")], [])).toEqual([{ tag: "refund", total: 1, pass: 0, fail: 1, inconclusive: 0, mustPass: false }]);
  });
  test("must-pass tags come first in policy order", () => {
    const rows = tagResults([item("pass", "a"), item("pass", "z"), item("pass", "m")], ["z", "m"]);
    expect(rows.map(row => [row.tag, row.mustPass])).toEqual([["z", true], ["m", true], ["a", false]]);
  });
  test("a must-pass tag with no case is reported with a total of zero, never dropped", () => {
    expect(tagResults([item("pass", "refund")], ["refnd"])[0]).toEqual({ tag: "refnd", total: 0, pass: 0, fail: 0, inconclusive: 0, mustPass: true });
    expect(tagResults([], ["safety"])).toHaveLength(1);
  });
  test("tags that look the same are the same tag, and case still matters", () => {
    const composed = "caf\u00e9", decomposed = "cafe\u0301";
    expect(tagResults([item("pass", composed), item("fail", decomposed)], [decomposed])).toEqual([
      { tag: composed, total: 2, pass: 1, fail: 1, inconclusive: 0, mustPass: true },
    ]);
    expect(isMustPass([decomposed], [composed])).toBe(true);
    expect(isMustPass(["Safety"], ["safety"])).toBe(false);
    expect(isMustPass([], ["safety"])).toBe(false);
  });
  test("a difference nobody can see does not make another tag", () => {
    const hidden = ["must  pass", "must\u00a0pass", "must\tpass", " must pass ", "mu\u00adst pass", "must\u200b pass", "must \u200b pass", "\ufeffmust pass", "\u202amust pass\u202c", "must\u0001 pass", "must\u0085pass", "must\u3164 pass",
      "must pass\u2800", "must\u2800pass", "mu\ufff9st pass", "must pass\u{1d159}", "must pass\u{13441}"];
    for (const tag of hidden) {
      expect({ tag, key: tagKey(tag) }).toEqual({ tag, key: "must pass" });
      expect(isMustPass([tag], ["must pass"])).toBe(true);
      expect(isMustPass(["must pass"], [tag])).toBe(true);
      expect(tagResults([item("pass", "must pass"), item("fail", tag)], ["must pass"])).toEqual([{ tag: "must pass", total: 2, pass: 1, fail: 1, inconclusive: 0, mustPass: true }]);
    }
    expect(tagKey("cafe\u200b\u0301")).toBe("caf\u00e9");
    // A visible difference still makes another tag.
    for (const other of ["must-pass", "mustpass", "Must pass", "must pass 2"]) expect(isMustPass([other], ["must pass"])).toBe(false);
  });
  test("a tag keeps the spelling people chose, and one with nothing to see counts as untagged", () => {
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    expect(tagResults([item("pass", family)], []).map(row => row.tag)).toEqual([family]);
    expect(tagResults([item("fail", family)], [family])).toMatchObject([{ tag: family, total: 1, fail: 1, mustPass: true }]);
    expect(tagResults([item("pass", "\u200b", "refund")], []).map(row => [row.tag, row.total])).toEqual([["refund", 1]]);
    expect(tagResults([item("fail", "\u200b")], ["\u200b"])).toEqual([{ tag: UNTAGGED, total: 1, pass: 0, fail: 1, inconclusive: 0, mustPass: false }]);
  });
  test("names from object prototypes are ordinary tags", () => {
    expect(tagResults([item("fail", "__proto__", "constructor")], ["toString"]).map(row => [row.tag, row.total])).toEqual([["toString", 0], ["__proto__", 1], ["constructor", 1]]);
  });
  test("a blank must-pass tag never matches the untagged cases", () => {
    expect(isMustPass([], [""])).toBe(false);
    expect(isMustPass([" "], [" "])).toBe(false);
    expect(tagResults([item("pass")], [" "])).toEqual([{ tag: UNTAGGED, total: 1, pass: 1, fail: 0, inconclusive: 0, mustPass: false }]);
  });
  test("cases whose tags were never captured are not called untagged", () => {
    expect(tagResults([{ status: "inconclusive", tags: null }], [])).toEqual([]);
  });
  test("work is bounded at 50 cases and 8 tags each", () => {
    const tags = Array.from({ length: 8 }, (_, index) => `t${index}`);
    for (const total of [49, 50]) expect(tagResults(Array.from({ length: total }, () => item("pass", ...tags)), [])[0].total).toBe(total);
    expect(() => tagResults(Array.from({ length: 51 }, () => item("pass")), [])).toThrow(RangeError);
    expect(tagResults([item("pass", ...tags.slice(1))], [])).toHaveLength(7);
    expect(() => tagResults([item("pass", ...tags, "ninth")], [])).toThrow(RangeError);
  });
});
