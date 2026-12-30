import { expect, test } from "bun:test";
import { largestText, measuredNotes, measuredText } from "../app/src/components/evaluations/measured-text";
import type { MeasuredChange, MeasuredChanges } from "../src/evaluations/measured-change";

const change = (extra: Partial<MeasuredChange>): MeasuredChange => ({ metric: "durationMs", measured: 8, unmeasured: 0, before: 1500, after: 5200, higher: 8, lower: 0, same: 0, verdict: "unlikelyChance", probability: 0.0078125, largest: null, ...extra });
const notes = (extra: Partial<MeasuredChanges>) => measuredNotes({ metrics: [change({})], sameRun: 0, newCases: 0, notPassed: 0, runs: 1, ...extra });

test("the text states the size, the direction and how sure it is", () => {
  expect(measuredText(change({}))).toEqual({ name: "Time", value: "1.5 s → 5.2 s (+247%)", detail: "Higher in all 8 measured cases. For the 8 cases that changed, a split this uneven is unlikely to be chance (0.8%)." });
  expect(measuredText(change({ metric: "totalTokens", before: 1234.4, after: 1100, higher: 1, lower: 4, same: 2, measured: 7, unmeasured: 1, verdict: "tooFew", probability: 0.375 })))
    .toEqual({ name: "Tokens", value: "1,234 → 1,100 (−11%)", detail: "Higher in 1, lower in 4, the same in 2 of 7 measured cases. With so few changes this could be chance. 1 case lacks a number on one side or for one of the runs." });
  expect(measuredText(change({ metric: "costUsd", before: 0.00123, after: 0.2, verdict: "couldBeChance", higher: 5, lower: 3 })))
    .toMatchObject({ value: "$0.00123 → $0.20 (+16,160%)", detail: "Higher in 5, lower in 3 of 8 measured cases. That split could still be chance." });
});
test("a cost measured in two ways is said next to the number", () => {
  const cost = (twoWays: number, unmeasured = 0) => measuredText(change({ metric: "costUsd", measured: 2, higher: 0, same: 2, verdict: "noChange", probability: null, twoWays, unmeasured })).detail;
  expect(cost(1)).toBe("The same in both measured cases. 1 case has a reported cost on one side and list prices on the other, so the cost can change although the agent did the same.");
  expect(cost(2, 1)).toEndWith("2 cases have a reported cost on one side and list prices on the other, so the cost can change although the agent did the same. 1 case lacks a number on one side or for one of the runs.");
});
test("chance is about the cases that changed, and an average that points the other way is explained", () => {
  expect(measuredText(change({ measured: 20, before: 100, after: 103, higher: 6, same: 14, probability: 0.03125 })).detail)
    .toBe("Higher in 6, the same in 14 of 20 measured cases. For the 6 cases that changed, a split this uneven is unlikely to be chance (3.1%).");
  expect(measuredText(change({ measured: 50, before: 1000, after: 1036, higher: 17, lower: 33, probability: 0.0328 })).detail)
    .toBe("Higher in 17, lower in 33 of 50 measured cases. For the 50 cases that changed, a split this uneven is unlikely to be chance (3.3%). The average still went up, because the rises are larger than the falls.");
  expect(measuredText(change({ measured: 9, after: 200, higher: 8, lower: 1, probability: 0.0390625 })).detail).toEndWith("The average still went down, because the falls are larger than the rises.");
});
test("nothing measured, nothing changed and a start at zero are said plainly", () => {
  const none = { before: null, after: null, measured: 0, higher: 0, verdict: "notMeasured", probability: null } as const;
  expect(measuredText(change({ ...none, unmeasured: 2 }))).toMatchObject({ value: null, detail: "2 cases lack a number on one side or for one of the runs." });
  expect(measuredText(change(none))).toMatchObject({ value: null, detail: "No case has different runs to compare." });
  expect(measuredText(change({ before: 0, after: 12, measured: 1, higher: 1, verdict: "tooFew" }))).toMatchObject({ value: "0 ms → 12 ms", detail: "Higher in the only measured case. With so few changes this could be chance." });
  expect(measuredText(change({ before: 900, after: 900, measured: 2, higher: 0, same: 2, verdict: "noChange", probability: null }))).toMatchObject({ value: "900 ms → 900 ms", detail: "The same in both measured cases." });
  expect(measuredText(change({ metric: "costUsd", before: 0.2, after: 0.20000000000000004 })).value).toBe("$0.20 → $0.20");
});
test("small changes keep their direction, and small costs and long times stay readable", () => {
  expect(measuredText(change({ before: 100_000, after: 100_050 })).value).toBe("100 s → 100.1 s (under 0.1% higher)");
  expect(measuredText(change({ before: 1000, after: 1003 })).value).toBe("1 s → 1 s (+0.3%)");
  expect(measuredText(change({ before: 999.6, after: 59_000 })).value).toStartWith("1 s → 59 s");
  expect(measuredText(change({ before: 1_800_000, after: 1_860_000 })).value).toBe("30 min → 31 min (+3.3%)");
  expect(measuredText(change({ metric: "costUsd", before: 0.0000001, after: 0.0000004 })).value).toBe("$0.0000001 → $0.0000004 (+300%)");
  expect(largestText(change({ largest: { caseId: "a", caseName: "A", increase: 7700 } }))).toBe("+7.7 s");
});
test("the notes say what is left out and never deny a limit that someone set", () => {
  expect(notes({})).toEqual(["Time also depends on how busy this machine and the model provider were. These numbers change the gate only through a limit you set under Details."]);
  expect(notes({ sameRun: 1, newCases: 2, notPassed: 1, runs: 3 }).slice(0, 4)).toEqual([
    "1 case uses the same run on both sides, so nothing can be measured there.", "2 new cases are not included, because the baseline never had them.",
    "1 measured case did not pass in every run. A run that fails can stop early, which also makes it faster and cheaper.",
    "A case that ran several times counts once, with the average of its runs. Limits of the gate need one run on each side."]);
  expect(notes({ metrics: [change({ measured: 0 })], sameRun: 2, runs: 3 })).toEqual(["2 cases use the same run on both sides, so nothing can be measured there."]);
});
