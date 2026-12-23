import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { conversationFromScenario } from "../../../../../src/evaluations/conversation-protocol";
import { conversationsApi } from "../../../api/evaluations-e";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { useEvaluationWorkspace, useIsCurrent } from "../../../pages/evaluations/workspace";
import { Button } from "../../ui/button";
import { ScenarioWorkspace } from "../ScenarioWorkspace";
import { readScenario } from "../scenario-draft";
import { conversationPath } from "./ConversationList";

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** Rehearsing a file with mock tools stays as it was. This adds a way to turn the same file into a conversation that plays. */
export function ScenarioFile() {
  const input = useRef<HTMLInputElement>(null), navigate = useNavigate(), isCurrent = useIsCurrent(), { notify } = useEvaluationWorkspace();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function convert(file: File) {
    setBusy(true); setError("");
    try {
      const { scenario, leftOut } = conversationFromScenario(await readScenario(file)), { scenarioId } = await conversationsApi.create(scenario);
      if (!isCurrent()) return;
      notify(`Saved as a conversation.${leftOut.length ? ` Left out: ${names.format(leftOut)}, because your real agent now answers.` : ""}`, conversationPath(scenarioId));
      void navigate(conversationPath(scenarioId));
    } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : "This file could not be saved as a conversation."); }
    finally { if (isCurrent()) setBusy(false); }
  }
  return <>
    <div className="conversation-file-bar">
      <p><Link to={CONVERSATIONS_PATH}>Conversations</Link> <span>Rehearse a scenario file with mock tools, or compare it with a captured conversation. To play one with your real agent, save it as a conversation.</span></p>
      <input ref={input} hidden type="file" accept=".json,application/json" aria-label="Scenario file to save as a conversation" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void convert(file); }} />
      <Button variant="outline" size="sm" loading={busy} onClick={() => input.current?.click()}>Save a file as a conversation</Button>
      {error && <p role="alert" className="conversation-problem">{error}</p>}
    </div>
    <ScenarioWorkspace />
  </>;
}
