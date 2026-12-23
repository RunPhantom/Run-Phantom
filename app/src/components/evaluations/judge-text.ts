import { listed, PROVIDER_NAMES, sentText } from "../../../../src/evaluations/judge-text";
import { evaluatorVersion } from "../../../../src/evaluations/evaluator-versions";
import { judgeInputs } from "../../../../src/evaluations/judge-request";
import { EVALUATION_LIMITS, type Rule } from "../../../../src/evaluations/protocol";
import type { JudgeInput, RubricRule } from "../../api/evaluations-b";

export { listed, PROVIDER_NAMES, sentText };
type Target = { provider: RubricRule["provider"]; sends: readonly JudgeInput[] };
export function judgeTargets(rules: readonly Rule[]): Target[] {
  const targets = new Map<string, Set<JudgeInput>>();
  for (const rule of rules) if (rule.kind === "rubric") targets.set(rule.provider, new Set([...targets.get(rule.provider) ?? [], ...judgeInputs(rule, evaluatorVersion(rule))]));
  return [...targets].map(([provider, sends]) => ({ provider: provider as RubricRule["provider"], sends: [...sends] }));
}
/** What leaves this machine and what does not, by who receives it. */
export function judgeConsentText(targets: readonly Target[]): string {
  const hosted = targets.filter(target => target.provider !== "local"), local = targets.filter(target => target.provider === "local");
  return [...hosted.map(({ provider, sends }) => `Send ${sentText(sends)} of these runs to ${PROVIDER_NAMES[provider]}.`),
    ...local.map(({ sends }) => `Let the local model read ${sentText(sends)} of these runs. That stays on this machine.`)].join(" ");
}
/** A prompt run has no agent, so the judge gets the prompt where it would get a system prompt, and there are no tool steps to send. */
export function promptJudgeText(targets: readonly Target[]): string {
  return targets.map(({ provider, sends }) => {
    const parts = listed(["the case input", ...(sends.includes("systemPrompt") ? ["this prompt"] : []), "the answer", ...(sends.includes("expectedAnswer") ? ["the expected answer"] : []), "your written requirements"]);
    return provider === "local" ? `Let the local model read ${parts}. That stays on this machine.` : `Send ${parts} to ${PROVIDER_NAMES[provider]}.`;
  }).join(" ");
}
export const tooManyCalls = (calls: number) => `This needs ${calls} judge calls, and at most ${EVALUATION_LIMITS.MAX_JUDGE_CALLS} can be allowed at once. Choose fewer cases or runs.`;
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
