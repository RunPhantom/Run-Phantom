import { plural, shown } from "./checks/parsing";
import { typeWord } from "./checks/json-source";
import type { BudgetMetric, Rule, Snapshot } from "./protocol";

/** Reasons name tools, paths, counts and limits only, because reports copy them into CI files. Captured text stays in `actual`. */
const UNITS: Record<BudgetMetric, { used: (amount: string) => string; missing: string }> = {
  inputTokens: { used: amount => `Used ${amount} input tokens`, missing: "Input token use was not reported." },
  outputTokens: { used: amount => `Used ${amount} output tokens`, missing: "Output token use was not reported." },
  totalTokens: { used: amount => `Used ${amount} tokens`, missing: "Token use was not reported." },
  durationMs: { used: amount => `The run took ${amount} ms`, missing: "The duration of this run is not known." },
  costUsd: { used: amount => `The run cost ${amount} USD`, missing: "The cost of this run is not known. Each model call needs one clear cost in USD or a list price for its model, and no step around it may be missing." },
  toolCalls: { used: amount => `Tools were called ${amount} times`, missing: "Some tool steps are missing or unreadable in this trace, so calls cannot be counted." },
};
const written = (value: number) => value.toLocaleString("en-US", { maximumSignificantDigits: 15 });

export function explainBudget({ metric, max }: Extract<Rule, { kind: "budget" }>, actual: number | null, estimated = false): string {
  if (actual === null || !Number.isFinite(actual)) return UNITS[metric].missing;
  if (metric === "costUsd" && estimated) return `The run cost about ${written(actual)} USD at list prices. The limit is ${written(max)}.`;
  const used = metric === "toolCalls" ? `Tools were called ${plural(actual, "time")}` : UNITS[metric].used(written(actual));
  return `${used}. The limit is ${written(max)}.`;
}

export function explainErrors(max: number, count: number, { tools, failedRoots = 0 }: Snapshot): string {
  if (!count) return "No step failed.";
  const failed = [...new Set(tools.filter(tool => tool.error).map(tool => tool.name))], named = failed.slice(0, 3).map(shown).join(", ");
  const rest = count > max ? ` The limit is ${max}.` : "";
  // The Runs table and the page of the run show the steps only, so the difference is named.
  const whole = failedRoots ? ` The run itself failed too, so this check counts ${count}.` : "";
  return `${plural(count - failedRoots, "step")} failed${named ? `: ${named}${failed.length > 3 ? ` and ${failed.length - 3} more` : ""}` : ""}.${whole}${rest}`;
}

export function explainMismatch(where: string, path: string, selected: { found: boolean; value: unknown }, expected: unknown): string {
  const at = path === "" ? where : `${where}, ${shown(path)}`;
  if (!selected.found) return `${at} is absent.`;
  const [got, want] = [typeWord(selected.value), typeWord(expected)];
  return got === want ? `${at} is not the expected value.` : `${at} is ${got}, not ${want}.`;
}
