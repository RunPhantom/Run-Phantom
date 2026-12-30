import { percent } from "../../../../src/evaluations/change-strength";
import { sameNumber, type MeasuredChange, type MeasuredChanges, type MeasuredMetric } from "../../../../src/evaluations/measured-change";
import { plural } from "../../utils/helpers";

const NAMES: Readonly<Record<MeasuredMetric, string>> = { durationMs: "Time", totalTokens: "Tokens", costUsd: "Cost" };
const digits = (value: number, options: Intl.NumberFormatOptions) => value.toLocaleString("en-US", options);
function amount(metric: MeasuredMetric, value: number): string {
  if (metric === "costUsd") return `$${digits(value, value !== 0 && value < 0.01 ? { maximumSignificantDigits: 3 } : { minimumFractionDigits: 2, maximumFractionDigits: value < 1 ? 4 : 2 })}`;
  const plain = (number: number) => digits(number, { maximumFractionDigits: number < 10 ? 1 : 0 });
  if (metric === "totalTokens") return plain(value);
  if (value < 999.5) return `${plain(value)} ms`;
  if (value < 600_000) return `${digits(value / 1000, { maximumFractionDigits: value < 60_000 ? 2 : 1 })} s`;
  return `${digits(value / 60_000, { maximumFractionDigits: 1 })} min`;
}
/** A percentage of nothing has no meaning, and a change that rounds to 0% still happened. */
function share(before: number, after: number): string {
  if (!before || sameNumber(before, after)) return "";
  const change = (after - before) / before * 100, size = Math.abs(change), sign = change > 0 ? "+" : "−";
  return size < 0.1 ? ` (under 0.1% ${change > 0 ? "higher" : "lower"})` : ` (${sign}${digits(size, { maximumFractionDigits: size < 10 ? 1 : 0 })}%)`;
}
const all = (count: number) => count === 1 ? "the only measured case" : count === 2 ? "both measured cases" : `all ${count} measured cases`;
function directions({ higher, lower, same, measured }: MeasuredChange): string {
  const groups = [[higher, "Higher"], [lower, "Lower"], [same, "The same"]] as const, only = groups.find(([count]) => count === measured);
  if (only) return `${only[1]} in ${all(measured)}.`;
  return `${groups.filter(([count]) => count).map(([count, word], index) => `${index ? word.toLowerCase() : word} in ${count}`).join(", ")} of ${measured} measured cases.`;
}
/** The test only knows the cases that changed and which way each one went. The average can point the other way. */
function chance({ verdict, probability, higher, lower, before, after }: MeasuredChange): string {
  if (verdict === "tooFew") return " With so few changes this could be chance.";
  if (verdict === "couldBeChance") return " That split could still be chance.";
  if (verdict !== "unlikelyChance") return "";
  const up = higher > lower, against = after !== null && before !== null && !sameNumber(before, after) && up !== after > before;
  return ` For the ${higher + lower} cases that changed, a split this uneven is unlikely to be chance (${percent(probability!)}).${against ? ` The average still went ${up ? "down, because the falls are larger than the rises" : "up, because the rises are larger than the falls"}.` : ""}`;
}

export interface MeasuredText { name: string; value: string | null; detail: string }
export function measuredText(change: MeasuredChange): MeasuredText {
  const { metric, unmeasured, twoWays, before, after } = change, name = NAMES[metric];
  const gap = unmeasured ? `${plural(unmeasured, "case")} ${unmeasured === 1 ? "lacks" : "lack"} a number on one side or for one of the runs.` : "";
  const mixed = twoWays ? ` ${plural(twoWays, "case")} ${twoWays === 1 ? "has" : "have"} a reported cost on one side and list prices on the other, so the cost can change although the agent did the same.` : "";
  if (before === null || after === null) return { name, value: null, detail: gap || "No case has different runs to compare." };
  return { name, value: `${amount(metric, before)} → ${amount(metric, after)}${share(before, after)}`, detail: directions(change) + chance(change) + mixed + (gap && ` ${gap}`) };
}
export const largestText = ({ metric, largest }: MeasuredChange): string | null => largest && `+${amount(metric, largest.increase)}`;

/** What the numbers leave out and how far they can be trusted. */
export function measuredNotes({ metrics, sameRun, newCases, notPassed, runs }: MeasuredChanges): string[] {
  const counted = metrics.some(item => item.measured > 0);
  return [
    ...(sameRun ? [`${plural(sameRun, "case")} ${sameRun === 1 ? "uses" : "use"} the same run on both sides, so nothing can be measured there.`] : []),
    ...(newCases ? [`${plural(newCases, "new case")} ${newCases === 1 ? "is" : "are"} not included, because the baseline never had ${newCases === 1 ? "it" : "them"}.`] : []),
    ...(notPassed ? [`${plural(notPassed, "measured case")} did not pass in every run. A run that fails can stop early, which also makes it faster and cheaper.`] : []),
    ...(counted && runs > 1 ? ["A case that ran several times counts once, with the average of its runs. Limits of the gate need one run on each side."] : []),
    ...(counted ? ["Time also depends on how busy this machine and the model provider were. These numbers change the gate only through a limit you set under Details."] : []),
  ];
}
