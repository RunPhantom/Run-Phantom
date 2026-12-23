import { percent } from "../../../../src/evaluations/change-strength";
import type { MeasuredChange, MeasuredMetric } from "../../../../src/evaluations/measured-change";
import { plural } from "../../utils/helpers";

const NAMES: Readonly<Record<MeasuredMetric, string>> = { durationMs: "Time", totalTokens: "Tokens", costUsd: "Reported cost" };
const digits = (value: number, options: Intl.NumberFormatOptions) => value.toLocaleString("en-US", options);
function amount(metric: MeasuredMetric, value: number): string {
  if (metric === "totalTokens") return digits(value, { maximumFractionDigits: value < 10 ? 1 : 0 });
  if (metric === "durationMs") return value < 1000 ? `${digits(value, { maximumFractionDigits: value < 10 ? 1 : 0 })} ms` : `${digits(value / 1000, { maximumFractionDigits: 2 })} s`;
  return `$${digits(value, value !== 0 && value < 1 ? { maximumSignificantDigits: 3 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
/** A percentage of nothing has no meaning, and a change that rounds to 0% still happened. */
function share(before: number, after: number): string {
  if (!before || before === after) return "";
  const change = (after - before) / before * 100, size = Math.abs(change), sign = change > 0 ? "+" : "−";
  return size < 0.1 ? ` (under 0.1% ${change > 0 ? "higher" : "lower"})` : ` (${sign}${digits(size, { maximumFractionDigits: size < 10 ? 1 : 0 })}%)`;
}
function directions({ higher, lower, same, measured }: MeasuredChange): string {
  const all = [[higher, "Higher"], [lower, "Lower"], [same, "The same"]] as const, only = all.find(([count]) => count === measured);
  if (only) return measured === 1 ? `${only[1]} in the only measured case.` : `${only[1]} in all ${measured} cases.`;
  return `${all.filter(([count]) => count).map(([count, word], index) => `${index ? word.toLowerCase() : word} in ${count}`).join(", ")} of ${measured} cases.`;
}
const chance = ({ verdict, probability }: MeasuredChange): string => verdict === "unlikelyChance" ? ` Unlikely to be chance (${percent(probability!)}).`
  : verdict === "couldBeChance" ? " This could still be chance." : verdict === "tooFew" ? " With so few changes this could be chance." : "";

export interface MeasuredText { name: string; value: string | null; detail: string; gap: string }
export function measuredText(change: MeasuredChange): MeasuredText {
  const { metric, cases, measured, before, after } = change, name = NAMES[metric];
  if (before === null || after === null) return { name, value: null, detail: "No case has a number on both sides.", gap: "" };
  return { name, value: `${amount(metric, before)} → ${amount(metric, after)}${share(before, after)}`, detail: directions(change) + chance(change),
    gap: measured < cases ? `${plural(cases - measured, "case")} not measured on both sides.` : "" };
}
export const largestText = ({ metric, largest }: MeasuredChange): string | null => largest && `+${amount(metric, largest.increase)}`;
