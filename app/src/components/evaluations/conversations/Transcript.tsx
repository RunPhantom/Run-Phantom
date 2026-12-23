import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { Button } from "../../ui/button";
import type { ConversationRecord } from "../../../api/evaluations-e";
import { checkSentence, explainCheck } from "../check-text";
import { isPlaying, Mark, outcomeSentence, playMark, type MarkName } from "./outcome";

type Turn = ConversationRecord["turns"][number];

function turnMark(turn: Turn, current: boolean, playing: boolean): { name: MarkName; label?: string } {
  if (current) return { name: "running", label: turn.sideEffects === "may_have_occurred" ? "Agent is working" : "Next" };
  if (turn.status === "notPlayed") return { name: playing ? "waiting" : "notSent" };
  return { name: turn.status };
}
function Checks({ turn }: { turn: Turn }) {
  if (!turn.checks.length) return null;
  const order = { fail: 0, inconclusive: 1, pass: 2 };
  const items = turn.checks.map((check, index) => ({ check, rule: turn.rules[index] })).sort((a, b) => order[a.check.status] - order[b.check.status]);
  return <ul className="conversation-checks" aria-label={`Checks of turn ${turn.index + 1}`}>
    {items.map(({ check, rule }, index) => <li key={index}>
      <Mark name={check.status} /><div><p>{checkSentence(rule)}</p>
        {check.status !== "pass" && <p className="evaluation-meta">{rule.kind === "output" ? check.reason : explainCheck(rule, check)}</p>}
      </div></li>)}
  </ul>;
}

/** What was really said, turn by turn. Nothing here comes from the script except messages that were not sent. */
export function Transcript({ run, onStop, stopping }: { run: ConversationRecord; onStop: () => void; stopping: boolean }) {
  const playing = isPlaying(run), current = playing ? Math.max(0, run.turns.findIndex(turn => turn.status === "notPlayed")) : -1;
  const heading = useRef<HTMLHeadingElement>(null), wasPlaying = useRef(playing);
  // The Stop button that had focus disappears when the conversation ends.
  useEffect(() => { if (wasPlaying.current && !playing && (document.activeElement === document.body || !document.activeElement)) heading.current?.focus({ preventScroll: true }); wasPlaying.current = playing; }, [playing]);
  return <div className="conversation-transcript">
    <div className="conversation-outcome" data-mark={playMark(run)}>
      <div className="min-w-0">
        <h3 ref={heading} tabIndex={-1}><Mark name={playMark(run)} /></h3>
        <p role="status">{outcomeSentence(run)}</p>
        {run.detail && <p className="evaluation-meta">{run.detail}</p>}
      </div>
      {playing && <Button variant="outline" size="sm" loading={stopping} onClick={onStop}>Stop</Button>}
    </div>
    <ol className="conversation-turns" aria-label="Conversation">
      {run.turns.map((turn, index) => {
        const mark = turnMark(turn, index === current, playing);
        return <li key={turn.turnId} data-mark={mark.name} aria-current={index === current ? "step" : undefined}>
          <div className="conversation-turn-head"><h4>Turn {index + 1}</h4><Mark {...mark} />
            {turn.runId && <Link to={`/runs/${encodeURIComponent(turn.runId)}`} aria-label={`Open the run of turn ${index + 1}`}>Open run</Link>}</div>
          <div className="conversation-message" data-from="user"><span>User</span><p>{turn.user}</p></div>
          {turn.reply !== null && <div className="conversation-message" data-from="agent"><span>Agent</span><p>{turn.reply || "The agent sent an empty reply."}</p></div>}
          {turn.reason && (turn.status === "inconclusive" || turn.status === "notPlayed" && !turn.reason.startsWith("Not sent")) && !turn.checks.some(check => check.reason === turn.reason) && <p className="conversation-reason">{turn.reason}</p>}
          {turn.status === "notChecked" && <p className="evaluation-meta">This turn has no checks.</p>}
          <Checks turn={turn} />
        </li>;
      })}
    </ol>
    {run.kind === "played" && <p className="evaluation-meta">{run.playerCostUsd === null ? "The cost of the player was not reported. The full reserved amount counts towards your limit." : `The player cost $${run.playerCostUsd.toFixed(4)}.`}</p>}
  </div>;
}
