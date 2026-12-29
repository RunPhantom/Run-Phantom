import type { FixCheckRepeat, FixCheckView } from "../../../../src/evaluations/fix-loop-protocol";
import type { Status } from "../../../../src/evaluations/protocol";

export const STATUS_WORD: Record<Status, string> = { pass: "Passed", fail: "Failed", inconclusive: "Could not check" };
export const STATUS_TONE = { pass: "success", fail: "danger", inconclusive: "warning" } as const;
export const VERDICT_STATUS: Record<FixCheckView["result"]["verdict"], Status> = { fixed: "pass", stillFailing: "fail", failsDifferently: "fail", couldNotCheck: "inconclusive" };
const PROVIDERS: Readonly<Record<string, string>> = { openai: "OpenAI", anthropic: "Anthropic", local: "a model on this computer" };
export const providerName = (provider: string) => PROVIDERS[provider] ?? provider;

export const times = (count: number) => count === 1 ? "once" : `${count} times`;
export const plural = (count: number, one: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : `${one}s`}`;
/** Rounded before the unit is chosen, so that nothing reads "60.0 s" or "1 min 60 s". */
export function duration(ms: number): string {
  if (Math.round(ms) < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}
/** Unlike crypto.randomUUID, this also works on a page that another computer opened over plain HTTP. */
export const operationKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("");
export const dollars = (value: number) => value > 0 && value < 0.0001 ? "under $0.0001" : `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
export const when = (time: number) => new Date(time).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Unknown unless the cost of every run is known. A part of a cost would read as the whole. */
export function costOfRuns(repeats: readonly FixCheckRepeat[]): string {
  const costs = repeats.flatMap(item => item.runId && item.costUsd !== null ? [item.costUsd] : []);
  if (!costs.length || costs.length !== repeats.length) return "Cost not known";
  const total = dollars(costs.reduce((sum, cost) => sum + cost, 0));
  return repeats.some(item => item.costEstimated) ? `${total} at list prices` : `${total} reported`;
}
