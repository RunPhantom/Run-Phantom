import { postLoopbackJson } from "../loopback-http";
import { readExecutionResponse, registeredExecutionDispatcher } from "./execution-endpoint";
import { EvaluationError } from "./validation";

export interface ChatMessage { role: "user" | "assistant"; content: string }
export interface TurnRequest { conversationId: string; turnId: string; index: number; messages: ChatMessage[] }
export interface ConversationAgent {
  policyDigest: string;
  /** Why the owner no longer permits a request, or null. */
  refusal: () => string | null;
  send: (turn: TurnRequest, signal: AbortSignal) => Promise<"answered" | "failed" | "unreadable">;
}

/** Uses the same owner policy as dataset execution. Only the status of the answer is trusted: the reply comes from the captured trace. */
export function registeredConversationAgent(endpointName: string, runId: string): ConversationAgent {
  let endpoint: ReturnType<typeof registeredExecutionDispatcher>;
  try { endpoint = registeredExecutionDispatcher(endpointName, runId); }
  catch { throw new EvaluationError("This local agent is not available. Check its policy file and address.", 409); }
  const { policy, policyDigest, refusal } = endpoint;
  return { policyDigest, refusal, async send({ conversationId, turnId, index, messages }, signal) {
    const { status } = await postLoopbackJson(policy.url, JSON.stringify({
      replayRunId: turnId, conversationId, userMessage: messages.at(-1)!.content, messages, context: {},
      conversationTurn: { version: 1, index, turnId, maximumOutputTokens: policy.maximumOutputTokens, maximumIterations: policy.maximumIterations, maximumCostMicrousd: 0 },
    }), signal, readExecutionResponse);
    return status === "transport_success" ? "answered" : status === "failed" ? "failed" : "unreadable";
  } };
}
