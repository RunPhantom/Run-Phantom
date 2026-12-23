import { EVALUATION_LIMITS as L, type ChangeStrength, type Comparison } from "./protocol";

/** Below this, even changes that all go one way have a probability above 5%. */
const ENOUGH_CHANGES = 6;
const UNLIKELY = 0.05;

/** Exact two-sided sign test. Up to 50 changes, every step is a whole number a double holds without rounding. */
function signTest(worse: number, better: number): number {
  const changed = worse + better;
  let ways = 1, tail = 0;
  for (let i = 0; i <= Math.min(worse, better); i++) {
    tail += ways;
    ways = ways * (changed - i) / (i + 1);
  }
  return Math.min(1, 2 * tail / 2 ** changed);
}

/** For any count of cases that moved one way or the other. */
export function directionStrength(one: number, other: number): { probability: number; verdict: "tooFew" | "couldBeChance" | "unlikelyChance" } {
  const probability = signTest(one, other);
  return { probability, verdict: one + other < ENOUGH_CHANGES ? "tooFew" : probability <= UNLIKELY ? "unlikelyChance" : "couldBeChance" };
}

export function percent(probability: number): string {
  const value = probability * 100;
  // 22 against 10 is 5.01%. Shown as "5.0%" it would seem to contradict its own verdict.
  if (probability > UNLIKELY && value.toFixed(1) === "5.0") return "just over 5%";
  return value < 0.1 ? "less than 0.1%" : value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

/**
 * Counts each case once, so a batch must be folded to one verdict per case first. Never changes the gate.
 * `alsoWorse`: cases that could not be compared as a whole, but fail a check that passed before.
 */
export function changeStrength({ regressions: worse, improvements: better, unchanged, inconclusive }: Comparison["summary"], alsoWorse = 0): ChangeStrength {
  const counts = [worse, better, unchanged, inconclusive];
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0) || counts.reduce((sum, value) => sum + value) > L.MAX_CASES) {
    throw new RangeError("A comparison counts at most 50 cases, in whole numbers.");
  }
  const changed = worse + better;
  const left = inconclusive === 0 ? "" : inconclusive === 1 ? " 1 case could not be compared and is not counted." : ` ${inconclusive} cases could not be compared and are not counted.`;
  const none = alsoWorse && !worse ? "none of the compared cases" : "none";
  if (!changed) {
    // "No change" would read as good news when there was nothing to compare.
    if (!unchanged) return { worse, better, changed, verdict: "tooFew", probability: null, sentence: `No case could be compared.${left}` };
    return { worse, better, changed, verdict: "noChange", probability: null, sentence: `No ${left ? "compared " : ""}case changed result.${left}` };
  }
  const { probability, verdict } = directionStrength(worse, better), few = verdict === "tooFew";
  const [most, direction, rest, other] = worse ? [worse, "worse", better, "better"] : [better, "better", worse, "worse"];
  const split = `${most}${few ? most === 1 ? " case" : " cases" : ""} got ${direction} and ${rest || none} got ${other}.`;
  const reading = verdict === "tooFew" ? "With so few changes this could be chance."
    : verdict === "couldBeChance" ? "This could still be chance." : `This is unlikely to be chance (${percent(probability)}).`;
  return { worse, better, changed, verdict, probability, sentence: `${split} ${reading}${left}` };
}

/** The text behind "Details". */
export function changeDetails({ probability }: ChangeStrength): string {
  const note = "This does not change the release gate.";
  if (probability === null) return note;
  return `If nothing had really changed, a split this uneven would happen ${probability === 1 ? "every time" : `${percent(probability)} of the time`}. ${note}`;
}
