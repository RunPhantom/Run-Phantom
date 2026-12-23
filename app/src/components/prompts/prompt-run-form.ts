import { EVALUATION_LIMITS } from "../../../../src/evaluations/protocol";
import { COMPARISON_MODELS, COMPARISON_OUTPUT_TOKEN_LIMIT, comparisonModelSettings, type ComparisonTarget } from "../../../../src/prompts/comparison-types";
import type { Rule } from "../../api/evaluations";
import { judgeTargets, listed, PROVIDER_NAMES, tooManyCalls } from "../evaluations/judge-text";
import { PROMPT_RUN_LIMITS, type PromptRunPreviewView, type PromptRunRequest, type PromptRunView, type PromptVariable } from "../../api/evaluations-g";

export interface RunForm { datasetId: string; model: string; maxOutputTokens: string; temperature: string; variables: Record<string, PromptVariable | null> }
export const modelKey = ({ provider, model }: ComparisonTarget) => `${provider}/${model}`;
export const targetOf = (key: string): ComparisonTarget => COMPARISON_MODELS.find(item => modelKey(item) === key) ?? COMPARISON_MODELS[1];
export const usesTemperature = (key: string) => comparisonModelSettings(targetOf(key)).temperature === "requested";
export const usd = (value: number) => value === 0 ? "$0" : value < 0.0001 ? "under $0.0001" : `$${value.toFixed(value < 1 ? 4 : 2)}`;

const LIKELY_INPUT = /^(?:input|question|message|query|request|text|user_?(?:input|message)|prompt)$/i;
/** The last run of this prompt is the best guess, so that a new revision is tried in the same way as the old one. */
export function initialForm(names: readonly string[], previous: PromptRunView | undefined): RunForm {
  const saved = previous?.request, likely = names.length === 1 ? names[0] : names.find(name => LIKELY_INPUT.test(name));
  return { datasetId: saved?.datasetId ?? "", model: saved ? modelKey(saved.target) : modelKey(COMPARISON_MODELS[1]), maxOutputTokens: String(saved?.options.maxOutputTokens ?? 512), temperature: String(saved?.options.temperature ?? 0),
    variables: Object.fromEntries(names.map(name => [name, saved?.variables[name] ?? (name === likely ? { from: "input" } : null)])) };
}
export function formProblem(form: RunForm): string | null {
  const open = Object.entries(form.variables).filter(([, variable]) => !variable || variable.from === "inputJson" && !variable.path.trim()).map(([name]) => name);
  const tokens = Number(form.maxOutputTokens), temperature = Number(form.temperature);
  if (open.length) return `Choose what fills ${open.join(", ")}.`;
  if (!/^\d+$/.test(form.maxOutputTokens) || tokens < 1 || tokens > COMPARISON_OUTPUT_TOKEN_LIMIT) return `Enter an answer length from 1 to ${COMPARISON_OUTPUT_TOKEN_LIMIT} tokens.`;
  if (usesTemperature(form.model) && (!form.temperature.trim() || !(temperature >= 0 && temperature <= 1))) return "Enter a temperature from 0 to 1.";
  return null;
}
/** As much of a name as fits, without cutting a character in half. */
export function shortName(name: string, limit = 90): string {
  let short = "";
  for (const character of name) { if (short.length + character.length > limit) break; short += character; }
  return short;
}
const storageKey = (promptId: string) => `runphantom:prompt-run:${promptId}`;
/** A request without a reply survives a reload, because sending it again under a new key could pay twice. */
export function rememberRequest(promptId: string, request: PromptRunRequest | null): void {
  try { sessionStorage.setItem(storageKey(promptId), JSON.stringify(request)); } catch { /* Kept in memory only. */ }
}
export function rememberedRequest(promptId: string): PromptRunRequest | null {
  try { const saved = JSON.parse(sessionStorage.getItem(storageKey(promptId)) ?? "null") as PromptRunRequest | null; return saved?.promptId === promptId && saved.operationKey ? saved : null; } catch { return null; }
}
/** Amounts are whole cents, rounded up, so that the suggested limit always covers every call. */
export const suggestedLimit = (reservedCostUsd: number) => Math.min(PROMPT_RUN_LIMITS.maxCostUsd, Math.ceil(Number((reservedCostUsd * 100).toFixed(6))) / 100);
/** A local judge has no price, so it needs a permission but no limit. */
export const paysJudges = ({ judges }: PromptRunPreviewView) => judges.some(judge => judge.provider !== "local");
export function startProblem(preview: PromptRunPreviewView | undefined, limit: string, consent: { given: boolean; limit: string }): string | null {
  if (!preview) return "Wait for the preview.";
  if (preview.blocked) return preview.blocked;
  const amount = Number(limit);
  if (!/^\d+(?:\.\d+)?$/.test(limit.trim()) || amount > PROMPT_RUN_LIMITS.maxCostUsd) return `Enter a cost limit from 0 to ${PROMPT_RUN_LIMITS.maxCostUsd} USD.`;
  if (amount === 0) return "Set a cost limit above zero to allow this.";
  if (amount < preview.lowestCallUsd) return `One call can cost up to ${usd(preview.lowestCallUsd)}, so this limit sends nothing.`;
  if (!preview.judgeCalls) return null;
  if (preview.judgeCalls > EVALUATION_LIMITS.MAX_JUDGE_CALLS) return tooManyCalls(preview.judgeCalls);
  if (paysJudges(preview) && (!/^\d+(?:\.\d+)?$/.test(consent.limit.trim()) || !(Number(consent.limit) > 0 && Number(consent.limit) <= 5))) return "Enter a judge limit above 0 and up to 5 USD.";
  return consent.given ? null : "Allow the model judge to continue.";
}
export function costText(run: PromptRunView): string {
  if (run.costUsd !== null) return usd(run.costUsd);
  return `up to ${usd(run.chargedUsd)}. ${run.costUnknownCalls === 1 ? "1 call" : `${run.costUnknownCalls} calls`} did not report a cost.`;
}
/** A prompt run has no agent, so the judge gets this prompt where it would get a system prompt, and there are no tool steps to send. */
export function judgeText(rules: readonly Rule[]): string {
  return judgeTargets(rules).map(({ provider, sends }) => {
    const parts = listed(["the case input", ...(sends.includes("systemPrompt") ? ["this prompt"] : []), "the answer", ...(sends.includes("expectedAnswer") ? ["the expected answer"] : []), "your written requirements"]);
    return provider === "local" ? `Let the local model read ${parts}. That stays on this machine.` : `Send ${parts} to ${PROVIDER_NAMES[provider]}.`;
  }).join(" ");
}
export const isRunning = (run: PromptRunView | undefined) => run?.status === "queued" || run?.status === "running";
