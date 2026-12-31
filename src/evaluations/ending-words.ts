import type { RunEnding, Snapshot } from "./protocol";

/** Apart from `run-ending.ts`, because the browser needs these words and cannot load the readers of spans. */
export const WHY: Record<Exclude<RunEnding, "finished" | "unreadable">, string> = {
  failed: "The run ended with an error",
  modelFailed: "The last model call failed",
  cutOff: "The reply was cut off, because the model reached its output limit",
  unanswered: "The last model call asked for a tool, and no reply of the agent was recorded after it",
  filtered: "The provider stopped the reply before it was complete",
  paused: "The model stopped before it was done, and nothing went on with it",
};
/** How the agent stopped, told to a judge as a fact. Null when it finished or nobody knows. */
export function endingFact({ ending }: Pick<Snapshot, "ending">): string | null {
  return ending === undefined || ending === "finished" ? null : ending === "unreadable" ? "The last model call could not be read in full" : WHY[ending];
}
/** Whether the last text of a model may not have reached the user, because the run went on or broke after it. */
export const saidBeforeEnd = (ending: Snapshot["ending"]): boolean => ending === "failed" || ending === "modelFailed" || ending === "unanswered";
/** What a judge can still say for a run that cannot pass. */
export const NOTHING_BROKEN = "The judge found nothing broken in what was recorded.";
