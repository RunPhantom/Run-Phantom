import { getEffectiveSecret } from "../../secret-store";
import { callCeiling, callCounter, consentedJudge, type Judge } from "../judge-consent";
import { judgeEvidence, requirementsRequest } from "../judge-request";
import type { AgentContext, Snapshot } from "../protocol";
import type { ExtensionContext } from "../extensions/types";
import type { JudgeView, ReviewJudge } from "./judge";

const MAX_DESCRIPTION = 300, MAX_TOOLS = 60;
/** The judge reads what each tool is for beside the agent's instructions, because the names alone can mislead. */
function withTools({ snapshot, tools }: JudgeView): Snapshot {
  if (!tools.length) return snapshot;
  const { context } = snapshot, prompt = context?.systemPrompt;
  if (prompt && prompt.status !== "available" && prompt.status !== "missing") return snapshot;
  const list = ["Tools the agent could use:", ...tools.slice(0, MAX_TOOLS).map(({ name, description }) => `- ${name}${description ? `: ${description.replace(/\s+/g, " ").slice(0, MAX_DESCRIPTION)}` : ""}`)].join("\n");
  const messages: AgentContext["messages"] = context?.messages ?? { status: "available", earlier: [], later: [] };
  const values = prompt?.values.length ? [...prompt.values.slice(0, -1), `${prompt.values.at(-1)}\n\n${list}`] : [list];
  return { ...snapshot, context: { systemPrompt: { status: "available", values }, messages } };
}
const seesInstructions = ({ snapshot: { context } }: JudgeView) => context?.systemPrompt.status === "available" && context.systemPrompt.values.length > 0;

export const connectJudge = ({ spend, database }: Pick<ExtensionContext, "spend" | "database">, ask?: Judge): ReviewJudge => ({
  unavailable: () => getEffectiveSecret("openai") ? null : "Add an OpenAI key in Settings to use the AI review.",
  plan(rule, view) {
    const snapshot = withTools(view), evidence = judgeEvidence(rule, snapshot, snapshot.input);
    if (evidence.gap !== null) return evidence;
    // A review counts every "yes" as something that is in order, so it needs the whole run.
    if (evidence.missing) return { gap: evidence.missing.reason };
    const { promptBytes, maxOutputTokens, system, userData } = requirementsRequest(rule, evidence), ceiling = callCeiling(rule, promptBytes, maxOutputTokens);
    return { gap: null, ceilingUsd: ceiling === null ? null : ceiling / 1_000_000, seesInstructions: seesInstructions(view), text: `${system}\n\n${JSON.stringify(JSON.parse(userData), null, 2)}` };
  },
  open(operationId, consent, calls = callCounter(database)) {
    const judge = consentedJudge({ spend, consent, operationId, purpose: "judge", calls, ...(ask ? { judge: ask } : {}) });
    return (rule, view, signal) => { const snapshot = withTools(view); return judge(rule, snapshot, snapshot.input, { signal, isMasked: true }); };
  },
  spent(operationId) {
    const { chargedMicrousd, heldMicrousd, unknownCostCalls } = spend.operation(operationId);
    const { calls } = database.query("SELECT count(*) calls FROM provider_spend WHERE operation_id=?").get(operationId) as { calls: number };
    return { costUsd: (chargedMicrousd + heldMicrousd) / 1_000_000, unknownCostCalls, calls };
  },
});
