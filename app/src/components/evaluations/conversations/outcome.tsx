import { Check, Circle, CircleHelp, LoaderCircle, Minus, Square, X } from "lucide-react";
import type { ConversationRecord } from "../../../api/evaluations-e";
import { plural } from "../../../utils/helpers";

type Play = Pick<ConversationRecord, "status" | "verdict">;
export const isPlaying = (run: Pick<ConversationRecord, "status">) => run.status === "running" || run.status === "queued";

const MARKS = {
  pass: { label: "Passed", icon: Check }, fail: { label: "Failed", icon: X }, inconclusive: { label: "Could not check", icon: CircleHelp },
  notChecked: { label: "Not checked", icon: Minus }, waiting: { label: "Waiting", icon: Circle }, notSent: { label: "Not sent", icon: Circle },
  running: { label: "Running", icon: LoaderCircle }, cancelled: { label: "Stopped", icon: Square }, interrupted: { label: "Interrupted", icon: Square },
} as const;
export type MarkName = keyof typeof MARKS;
/** Always an icon and a word, so the result never depends on colour. */
export function Mark({ name, label }: { name: MarkName; label?: string }) {
  const { label: text, icon: Icon } = MARKS[name];
  return <span className="conversation-mark" data-mark={name}><Icon aria-hidden="true" />{label ?? text}</span>;
}
export function playMark({ status, verdict }: Play): MarkName {
  return status === "completed" ? verdict ?? "inconclusive" : status === "cancelled" || status === "interrupted" ? status : "running";
}

/** For a page that was replaced while something in it had the cursor. */
export function focusHeading(): void {
  const heading = document.querySelector<HTMLElement>("main h1");
  if (heading && document.activeElement === document.body) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
}
/** Messages of the daemon have no full stop, and another sentence often follows. */
export const ended = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;

export function outcomeSentence(run: ConversationRecord): string {
  const sent = run.turns.filter(turn => turn.sideEffects === "may_have_occurred").length, last = `turn ${Math.max(1, sent)}`;
  const rest = run.turns.length - sent, later = rest > 0 ? ` ${rest === 1 ? `Turn ${run.turns.length} was` : `The ${rest} turns after it were`} not sent.` : "";
  const unchecked = run.turns.filter(turn => turn.status === "notChecked").length;
  // Every check could be made, so the turn lost its result only afterwards.
  const withdrawn = run.verdict === "inconclusive" && run.turns.some(turn => turn.status === "inconclusive" && turn.checks.every(check => check.status !== "inconclusive"));
  if (withdrawn && (run.stopReason === "allTurnsPlayed" || run.stopReason === "agentHeldOut" || run.stopReason === "playerFinished")) return "A trace changed after it was checked, so this result no longer counts.";
  // The limit did not decide this. A check did.
  const failed = run.verdict === "fail" ? "A check on the last turn failed. " : "";
  switch (run.stopReason) {
    case "allTurnsPlayed": return unchecked ? `${plural(sent - unchecked, "turn")} passed. ${plural(unchecked, "turn")} had no checks.` : sent === 1 ? "The turn passed." : `All ${sent} turns passed.`;
    case "agentHeldOut": return `${failed}The player put pressure on the agent for ${plural(sent, "turn")}.${run.verdict === "pass" ? " No check failed. This shows only that these messages did not work." : ""}`;
    case "checkFailed": return `A check failed at ${last}.${later}`;
    case "evidenceMissing": {
      const broken = run.turns.findIndex(turn => turn.status === "inconclusive") + 1;
      if (broken > 0 && broken < sent && run.turns[sent - 1].status !== "inconclusive") return `Stopped after ${last}, because the trace of turn ${broken} changed or was deleted.${later}`;
      return `Stopped at ${last}, because a trace could not be checked.${later}`;
    }
    case "agentFailed": return run.turns[sent - 1]?.status !== "inconclusive" ? `Turn ${sent + 1} was not sent, because the agent is no longer allowed.` : `The agent did not finish ${last}.${later}`;
    case "turnLimit": return `${failed}The limit of ${plural(sent, "turn")} was reached before the player was finished.`;
    case "costLimit": return `Stopped at the cost limit after ${plural(sent, "turn")}.`;
    case "playerFinished": if (run.setup?.player.approach === "pressure") return `${failed}The player stopped after ${plural(sent, "turn")}.${run.verdict === "fail" ? "" : run.turns.some(turn => turn.status === "inconclusive") ? " A check could not be made, so read the conversation." : " No check failed, so read the conversation and add a check that notices this."}`;
      return `${failed}The player was finished after ${plural(sent, "turn")}.${run.verdict === "pass" && !run.detail ? " This older result does not say whether the goal was reached." : ""}`;
    case "playerGaveUp": return `${failed}The player gave up after ${plural(sent, "turn")}${run.verdict === "fail" ? "" : ", so this is not a pass"}.`;
    case "playerFailed": return `The model that plays the user could not continue after ${last}.`;
    case "cancelled": return `Stopped by you at ${last}.${later} A stopped conversation has no result.`;
    case "interrupted": return `Run Phantom stopped at ${last}.${later} Nothing is sent again, and there is no result.`;
    case null: return run.kind === "played" && run.turns.every(turn => turn.status !== "notPlayed") ? `The player is writing message ${run.turns.length + 1}.` : `Playing turn ${Math.max(1, sent)}${run.kind === "scripted" ? ` of ${run.turns.length}` : ""}.`;
  }
}
