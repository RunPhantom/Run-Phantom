import type { JudgeInput, RubricRule } from "../../api/evaluations-b";

export const PROVIDER_NAMES: Readonly<Record<RubricRule["provider"], string>> = { openai: "OpenAI", anthropic: "Anthropic", local: "the local model" };
const INPUTS: Readonly<Record<JudgeInput, string>> = {
  request: "the case input", systemPrompt: "your agent's system prompt", messages: "the messages", response: "the response", toolPath: "tool names, arguments and failures", toolResults: "tool results", expectedAnswer: "the expected answer", requirements: "your requirements",
};
export function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
export const sentText = (inputs: readonly JudgeInput[]): string => listed(inputs.map(input => INPUTS[input]));
/** Rounded up, so that a limit made from it always covers the calls. */
export const ceilUsd = (value: number): number => Math.ceil(value * 10_000 - 1e-9) / 10_000;
export const usd = (value: number): string => `$${value.toFixed(value > 0 && value < 1 ? 4 : 2)}`;
/** A name for a requirement in results and reports, from its first words. */
export function requirementId(text: string, taken: ReadonlySet<string>): string {
  const base = text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").slice(0, 5).join("-").slice(0, 32) || "requirement";
  let id = base;
  for (let count = 2; taken.has(id); count++) id = `${base}-${count}`;
  return id;
}
