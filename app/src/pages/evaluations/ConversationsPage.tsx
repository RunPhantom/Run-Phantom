import { useSearchParams } from "react-router-dom";
import { ConversationList } from "../../components/evaluations/conversations/ConversationList";
import { ScenarioFile } from "../../components/evaluations/conversations/ScenarioFile";

export { ConversationDetail, NewConversation } from "../../components/evaluations/conversations/ConversationDetail";
export { PlayedForm, PlayedResult } from "../../components/evaluations/conversations/PlayedPage";
export { ScenarioFile } from "../../components/evaluations/conversations/ScenarioFile";

/** Older links name a captured run, which is compared with a scenario file. */
export function ConversationsPage() {
  return useSearchParams()[0].has("runId") ? <ScenarioFile /> : <ConversationList />;
}
