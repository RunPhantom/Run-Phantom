import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { conversationFromScenario } from "../../../../../src/evaluations/conversation-protocol";
import type { Scenario } from "../../../../../src/evaluations/scenario";
import { conversationsApi } from "../../../api/evaluations-e";
import { useRunPhantomEvent } from "../../../hooks/use-runphantom-ws";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { useIsCurrent } from "../../../pages/evaluations/workspace";
import { ScenarioWorkspace } from "../ScenarioWorkspace";
import { conversationPath } from "./ConversationList";

const names = new Intl.ListFormat("en", { type: "conjunction" });

export function ScenarioFile() {
  const isCurrent = useIsCurrent(), queryClient = useQueryClient(), [saved, setSaved] = useState<{ id: string; name: string; leftOut: string[] } | null>(null), link = useRef<HTMLAnchorElement>(null);
  // The button is disabled while it saves, which drops its focus.
  useEffect(() => { if (saved) link.current?.focus(); }, [saved]);
  useRunPhantomEvent("clear", () => setSaved(null));
  async function save(script: Scenario) {
    setSaved(null);
    const { scenario, leftOut } = conversationFromScenario(script), { scenarioId } = await conversationsApi.create(scenario);
    if (!isCurrent()) return;
    setSaved({ id: scenarioId, name: scenario.name, leftOut });
    void queryClient.invalidateQueries({ queryKey: ["evaluations", "conversations"] });
  }
  return <>
    <div className="conversation-file-bar">
      <p><Link to={CONVERSATIONS_PATH}>Conversations</Link> <span>Rehearse a scenario file with mock tools, or compare it with a captured conversation. To play it with your real agent, save it as a conversation.</span></p>
      {saved && <p role="status" className="evaluation-notice"><span>“{saved.name}” was saved as a conversation.{saved.leftOut.length ? ` Left out: ${names.format(saved.leftOut)}, because your real agent now answers.` : ""}</span>
        <Link ref={link} to={conversationPath(saved.id)}>Open it</Link></p>}
    </div>
    <ScenarioWorkspace onSaveConversation={save} />
  </>;
}
