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

/** Null unless every graded run reported it. A part of a cost would read as the whole. */
export function reportedCost(repeats: readonly FixCheckRepeat[]): number | null {
  const graded = repeats.filter(item => item.runId);
  return graded.length && graded.length === repeats.length && graded.every(item => item.costUsd !== null) ? graded.reduce((sum, item) => sum + item.costUsd!, 0) : null;
}
/** Short values only. A long one is read in the run. */
export function shownValue(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : Array.isArray(value) && value.every(item => typeof item === "string") ? value.join(", ") : "";
  return text ? text.length > 160 ? `${text.slice(0, 159)}…` : text : null;
}
