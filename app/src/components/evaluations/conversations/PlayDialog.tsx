import { useId, useRef, useState } from "react";
import { Play } from "lucide-react";
import { conversationsApi, type ConversationRecord, type ScenarioRevision } from "../../../api/evaluations-e";
import { plural } from "../../../utils/helpers";
import { Button } from "../../ui/button";
import { useReturnFocus } from "../../ui/confirm-dialog";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../../ui/dialog";
import { DisabledReason } from "../field";
import { AgentFields, chosenAgent, hasConsent, NO_AGENT, readyAgents, useAgents } from "./AgentFields";
import { useStart, type Unanswered } from "./use-start";

export function PlayDialog({ revision, onClose, onStarted, returnFocus, resultFocus, unanswered, find }: {
  revision: ScenarioRevision; onClose: () => void; onStarted: (run: ConversationRecord) => void;
  /** Where focus goes when nothing was sent, and when a conversation started. */
  returnFocus: () => HTMLElement | null; resultFocus: () => HTMLElement | null;
  unanswered: Unanswered; find: () => Promise<ConversationRecord | null>;
}) {
  const id = useId(), agents = useAgents(), [choice, setChoice] = useState(NO_AGENT), focus = useReturnFocus(returnFocus), started = useRef(false);
  const { start, busy, error } = useStart({ send: conversationsApi.play, onStarted: run => { started.current = true; onStarted(run); }, onRefused: () => void agents.refetch(), unanswered, find }), agent = chosenAgent(agents.data, choice.name);
  const { scenario, version } = revision, turns = plural(scenario.turns.length, "message"), ready = readyAgents(agents.data).length > 0;
  const reason = !agent ? "Choose an agent." : !hasConsent(agent, choice) ? "Accept that the agent may change real data." : null;
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent title={`Play “${scenario.name}”`} className="conversation-dialog evaluation-dialog-body max-w-[560px]" onOpenAutoFocus={focus.capture} onCloseAutoFocus={event => { if (!started.current) focus.restore(event); else { event.preventDefault(); resultFocus()?.focus(); } }}
      description={`Sends up to ${turns} from revision ${version} to your agent, one at a time. It stops at the first turn that fails or cannot be checked. No model judge is used.`}>
      <div className="mt-5 grid gap-4">
        <AgentFields agents={agents} value={choice} onChange={setChoice} disabled={busy} />
        {error && <p role="alert" className="evaluation-alert">{error}</p>}
      </div>
      <DialogFooter>
        <DialogClose asChild><Button variant="secondary" disabled={busy}>Cancel</Button></DialogClose>
        {ready && <Button loading={busy} disabled={!!reason} aria-describedby={reason ? id : undefined} onClick={() => {
          if (agent) void start({ scenarioId: revision.scenarioId, version, hash: revision.hash, endpointName: agent.name, policyDigest: agent.policyDigest, turnTimeoutMs: choice.turnTimeoutMs, traceWaitMs: choice.traceWaitMs, allowSideEffects: true });
        }}>{!busy && <Play aria-hidden="true" />}Send {scenario.turns.length === 1 ? "1 message" : `up to ${turns}`}</Button>}
      </DialogFooter>
      {ready && <DisabledReason id={id} reason={reason} />}
    </DialogContent>
  </Dialog>;
}
