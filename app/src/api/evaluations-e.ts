import type { ConversationHistory, ConversationRecord, ScenarioSummary } from "../../../src/evaluations/conversation-protocol";
import type { ConversationRequest, PlayedConversationRequest, ScenarioRevision, ScenarioV2 } from "../../../src/evaluations/protocol";
import { apiJson, jsonInit } from "./request";

export type { ConversationRecord, ConversationSummary, ScenarioSummary } from "../../../src/evaluations/conversation-protocol";
export type { ConversationRequest, PlayedConversationRequest, ScenarioRevision, ScenarioV2 } from "../../../src/evaluations/protocol";

const scenarios = "/api/evaluations/scenarios", conversations = "/api/evaluations/conversations";
const at = (root: string, id: string) => `${root}/${encodeURIComponent(id)}`;

export const conversationsApi = {
  list: (signal?: AbortSignal) => apiJson<ScenarioSummary[]>(scenarios, { signal }),
  scenario: (id: string, version?: number, signal?: AbortSignal) => apiJson<ScenarioRevision>(at(scenarios, id) + (version === undefined ? "" : `?version=${version}`), { signal }),
  create: (scenario: ScenarioV2) => apiJson<ScenarioRevision>(scenarios, jsonInit("POST", scenario)),
  update: (id: string, expectedVersion: number, scenario: ScenarioV2) => apiJson<ScenarioRevision>(at(scenarios, id), jsonInit("PUT", { expectedVersion, scenario })),
  async remove(id: string): Promise<void> {
    const response = await fetch(at(scenarios, id), { method: "DELETE" });
    if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? "The conversation could not be deleted.");
  },
  history: (scenarioId: string, signal?: AbortSignal) => apiJson<ConversationHistory>(`${conversations}?${new URLSearchParams({ scenarioId })}`, { signal, cache: "no-store" }),
  playedHistory: (signal?: AbortSignal) => apiJson<ConversationHistory>(`${conversations}?kind=played`, { signal, cache: "no-store" }),
  run: (id: string, signal?: AbortSignal) => apiJson<ConversationRecord>(at(conversations, id), { signal, cache: "no-store" }),
  play: (request: ConversationRequest) => apiJson<ConversationRecord>(conversations, jsonInit("POST", request)),
  playModel: (request: PlayedConversationRequest) => apiJson<ConversationRecord>(`${conversations}/played`, jsonInit("POST", request)),
  stop: (id: string) => apiJson<ConversationRecord>(`${at(conversations, id)}/cancel`, jsonInit("POST", {})),
};
