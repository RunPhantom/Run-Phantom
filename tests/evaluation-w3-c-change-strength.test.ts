import { describe, expect, test } from "bun:test";
import { changeDetails, changeStrength } from "../src/evaluations/change-strength";

const strength = (regressions: number, improvements: number, inconclusive = 0, unchanged = 0) =>
  changeStrength({ regressions, improvements, unchanged, inconclusive });

/** Independent oracle: enumerate the binomial tail with exact integers. */
function exactTail(worse: number, better: number): number {
  const changed = worse + better, small = Math.min(worse, better);
  let tail = 0n;
  for (let i = 0; i <= small; i++) {
    let ways = 1n;
    for (let j = 0; j < i; j++) ways = ways * BigInt(changed - j) / BigInt(j + 1);
    tail += ways;
  }
  const all = 1n << BigInt(changed), doubled = 2n * tail;
  return doubled >= all ? 1 : Number(doubled) / Number(all);
}

describe("change strength", () => {
  test("the probability equals exact integer arithmetic for every split up to 50 cases", () => {
    let splits = 0;
    for (let worse = 0; worse <= 50; worse++) for (let better = 0; worse + better <= 50; better++) {
      if (!worse && !better) continue;
      const result = strength(worse, better);
      expect(result.probability).toBe(exactTail(worse, better));
      expect(result.probability).toBe(strength(better, worse).probability);
      expect(result.verdict).toBe(worse + better < 6 ? "tooFew" : exactTail(worse, better) <= 0.05 ? "unlikelyChance" : "couldBeChance");
      splits++;
    }
    expect(splits).toBe(1325);
  });
  test("five changes one way can never reach 5% and six can", () => {
    expect(strength(5, 0)).toMatchObject({ verdict: "tooFew", probability: 0.0625, changed: 5 });
    expect(strength(6, 0)).toMatchObject({ verdict: "unlikelyChance", probability: 0.03125, changed: 6 });
    expect(strength(7, 0)).toMatchObject({ verdict: "unlikelyChance", probability: 0.015625 });
    expect(strength(6, 1)).toMatchObject({ verdict: "couldBeChance", probability: 0.125 });
  });
  test("sentences say what changed in plain words", () => {
    expect(strength(0, 0, 0, 11).sentence).toBe("No case changed result.");
    expect(strength(3, 1).sentence).toBe("3 cases got worse and 1 got better. With so few changes this could be chance.");
    expect(strength(1, 0).sentence).toBe("1 case got worse and none got better. With so few changes this could be chance.");
    expect(strength(0, 2).sentence).toBe("2 cases got better and none got worse. With so few changes this could be chance.");
    expect(strength(7, 4).sentence).toBe("7 got worse and 4 got better. This could still be chance.");
    expect(strength(9, 1).sentence).toBe("9 got worse and 1 got better. This is unlikely to be chance (2.1%).");
    expect(strength(0, 6).sentence).toBe("6 got better and none got worse. This is unlikely to be chance (3.1%).");
    expect(strength(50, 0).sentence).toBe("50 got worse and none got better. This is unlikely to be chance (less than 0.1%).");
  });
  test("cases that could not be compared are always mentioned", () => {
    expect(strength(3, 1, 2).sentence).toEndWith("could be chance. 2 cases could not be compared and are not counted.");
    expect(strength(9, 1, 1).sentence).toEndWith("(2.1%). 1 case could not be compared and is not counted.");
    expect(strength(0, 0, 2, 9).sentence).toBe("No compared case changed result. 2 cases could not be compared and are not counted.");
  });
  test("never says that none got worse when a case without a full comparison did", () => {
    const summary = { regressions: 0, improvements: 1, unchanged: 0, inconclusive: 1 };
    expect(changeStrength(summary, 1).sentence).toBe("1 case got better and none of the compared cases got worse. With so few changes this could be chance. 1 case could not be compared and is not counted.");
    expect(changeStrength(summary).sentence).toStartWith("1 case got better and none got worse.");
    expect(changeStrength({ ...summary, regressions: 1 }, 1).sentence).toStartWith("1 case got worse and 1 got better.");
  });
  test("nothing compared is not reported as no change", () => {
    for (const result of [strength(0, 0, 11), strength(0, 0)]) {
      expect(result).toMatchObject({ verdict: "tooFew", probability: null, changed: 0 });
      expect(result.sentence).toStartWith("No case could be compared.");
    }
  });
  test("a rounded percentage never contradicts the 5% line", () => {
    for (let worse = 0; worse <= 50; worse++) for (let better = 0; worse + better <= 50; better++) {
      const { verdict, sentence } = strength(worse, better);
      const shown = /\((\d+\.\d)%\)/.exec(sentence);
      if (shown) { expect(Number(shown[1])).toBeLessThanOrEqual(5); expect(Number(shown[1])).toBeGreaterThan(0); }
      if (verdict === "unlikelyChance") expect(sentence).toMatch(/\((?:\d\.\d%|less than 0\.1%)\)/);
      else expect(sentence).not.toContain("%");
    }
  });
  test("details explain the number and never claim to move the gate", () => {
    expect(changeDetails(strength(3, 1))).toBe("If nothing had really changed, a split this uneven would happen 63% of the time. This does not change the release gate.");
    expect(changeDetails(strength(4, 4))).toBe("If nothing had really changed, a split this uneven would happen every time. This does not change the release gate.");
    expect(changeDetails(strength(9, 1))).toContain("2.1% of the time");
    expect(changeDetails(strength(0, 0, 0, 5))).toBe("This does not change the release gate.");
    // 28 against 15 is 6.6%, and 49 against 1 is far below 0.1%.
    expect(changeDetails(strength(28, 15))).toContain("6.6% of the time");
    expect(changeDetails(strength(22, 10))).toContain("just over 5% of the time");
    expect(changeDetails(strength(49, 1))).toContain("less than 0.1% of the time");
  });
  test("counts are accepted up to 50 cases and refused above it or when malformed", () => {
    expect(strength(24, 25).changed).toBe(49);
    expect(strength(25, 25).probability).toBe(1);
    expect(strength(20, 10, 10, 10).changed).toBe(30);
    expect(() => strength(26, 25)).toThrow(RangeError);
    expect(() => strength(20, 10, 10, 11)).toThrow(RangeError);
    for (const bad of [-1, 1.5, NaN, Infinity]) expect(() => strength(bad, 0)).toThrow(RangeError);
  });
});
