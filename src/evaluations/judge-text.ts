import type { JudgeInput, RubricRule } from "./protocol";

export const PROVIDER_NAMES: Readonly<Record<RubricRule["provider"], string>> = { openai: "OpenAI", anthropic: "Anthropic", local: "the local model" };
const INPUTS: Readonly<Record<JudgeInput, string>> = {
  request: "the case input", systemPrompt: "your agent's system prompt", messages: "the messages", response: "the response", toolPath: "tool names, arguments and failures", toolResults: "tool results", expectedAnswer: "the expected answer", requirements: "your requirements",
};
export function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
export const sentText = (inputs: readonly JudgeInput[]): string => listed(inputs.map(input => INPUTS[input]));
