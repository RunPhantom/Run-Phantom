import type { JudgeInput, PromptRun, PromptRunPreview, RubricRule } from "./protocol";

/** What the page needs besides the contract, so that it can name a prompt or a case without loading either. */
export interface PromptRunPreviewView extends PromptRunPreview {
  calls: number; judgeCalls: number;
  /** Where the answers go to be judged, and what each judge receives. */
  judges: Array<{ provider: RubricRule["provider"]; model: string; calls: number; sends: JudgeInput[] }>;
  /** The highest price of the cheapest call. A lower limit sends nothing. */
  lowestCallUsd: number;
  /** The first filled prompts, exactly as they would be sent. */
  samples: Array<{ caseId: string; caseName: string; text: string }>;
  /** Why nothing can be sent now, or null. */
  blocked: string | null;
}
export interface PromptRunView extends PromptRun {
  promptName: string; datasetName: string; maxCostUsd: number;
  cases: Array<PromptRun["cases"][number] & { caseName: string }>;
  /** What was charged, or may have been. A call with unknown usage counts at its highest possible price. */
  chargedUsd: number;
  /** Why a finished run has no experiment, or null. */
  note: string | null;
}
export const PROMPT_RUN_LIMITS = Object.freeze({ maxCostUsd: 5, samples: 3, waiting: 5, concurrency: 3, kept: 100, listed: 50 });
