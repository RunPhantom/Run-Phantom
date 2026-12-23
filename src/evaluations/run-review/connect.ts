import { getEffectiveSecret } from "../../secret-store";
import type { ExtensionContext } from "../extensions/types";
import { callCeiling, callCounter, consentedJudge } from "../judge-consent";
import { judgeEvidence, requirementsRequest } from "../judge-request";
import type { ReviewJudge } from "./judge";
import { reviewRule } from "./questions";

/** Lets a review ask the same judge as a check: the same request, key, spending record and limits. */
export function connectReviewJudge({ database, spend }: Pick<ExtensionContext, "database" | "spend">): ReviewJudge {
  const calls = callCounter(database), { provider } = reviewRule("none");
  return {
    unavailable: () => provider === "local" || getEffectiveSecret(provider) ? null : `No ${provider === "openai" ? "OpenAI" : "Anthropic"} key is saved. Add one before you ask a model.`,
    plan(rule, { snapshot, tools }) {
      const evidence = judgeEvidence(rule, snapshot, snapshot.input, undefined, tools);
      if (evidence.gap !== null) return evidence;
      const { system, userData, promptBytes, maxOutputTokens } = requirementsRequest(rule, evidence), ceiling = callCeiling(rule, promptBytes, maxOutputTokens);
      return { gap: null, ceilingUsd: ceiling === null ? null : ceiling / 1_000_000, seesInstructions: evidence.systemPrompt, text: `${system}\n\n${userData}` };
    },
    open(operationId, consent) {
      const judge = consentedJudge({ spend, consent, operationId, purpose: "judge", calls });
      return (rule, { snapshot, tools }, signal) => judge(rule, snapshot, snapshot.input, { signal, offeredTools: tools });
    },
    spent(operationId) {
      const { chargedMicrousd, unknownCostCalls } = spend.operation(operationId);
      return { costUsd: chargedMicrousd / 1_000_000, unknownCostCalls, calls: calls.get(operationId) };
    },
  };
}
