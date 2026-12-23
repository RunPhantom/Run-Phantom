import { expect, test } from "bun:test";
import { largestText, measuredText } from "../app/src/components/evaluations/measured-text";
import type { MeasuredChange } from "../src/evaluations/measured-change";

const change = (extra: Partial<MeasuredChange>): MeasuredChange => ({ metric: "durationMs", cases: 8, measured: 8, before: 1500, after: 5200, higher: 8, lower: 0, same: 0, verdict: "unlikelyChance", probability: 0.0078125, notPassed: 0, largest: null, ...extra });

test("the text states the size, the direction and how sure it is", () => {
  expect(measuredText(change({}))).toEqual({ name: "Time", value: "1.5 s → 5.2 s (+247%)", detail: "Higher in all 8 cases. Unlikely to be chance (0.8%).", gap: "" });
  expect(measuredText(change({ metric: "totalTokens", before: 1234.4, after: 1100, higher: 1, lower: 4, same: 2, measured: 7, verdict: "tooFew", probability: 0.375 })))
    .toEqual({ name: "Tokens", value: "1,234 → 1,100 (−11%)", detail: "Higher in 1, lower in 4, the same in 2 of 7 cases. With so few changes this could be chance.", gap: "1 case not measured on both sides." });
  expect(measuredText(change({ metric: "costUsd", before: 0.00123, after: 0.0015, verdict: "couldBeChance" }))).toMatchObject({ value: "$0.00123 → $0.0015 (+22%)", detail: "Higher in all 8 cases. This could still be chance." });
});
test("nothing measured, nothing changed and a start at zero are said plainly", () => {
  expect(measuredText(change({ metric: "costUsd", before: null, after: null, measured: 0, higher: 0, verdict: "notMeasured", probability: null }))).toMatchObject({ value: null, detail: "No case has a number on both sides." });
  expect(measuredText(change({ before: 0, after: 12, measured: 1, cases: 1, higher: 1, verdict: "tooFew" }))).toMatchObject({ value: "0 ms → 12 ms", detail: "Higher in the only measured case. With so few changes this could be chance." });
  expect(measuredText(change({ before: 900, after: 900, higher: 0, same: 8, verdict: "noChange", probability: null }))).toMatchObject({ value: "900 ms → 900 ms", detail: "The same in all 8 cases." });
  expect(measuredText(change({ before: 100_000, after: 100_010 })).value).toBe("100 s → 100.01 s (under 0.1% higher)");
  expect(largestText(change({ largest: { caseId: "a", caseName: "A", increase: 7700 } }))).toBe("+7.7 s");
});
