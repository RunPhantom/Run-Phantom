import type { Snapshot } from "./protocol";
import { couldMean, inNamespace, mayName } from "./tool-matching";
import { isToolName } from "./validation-primitives";

/**
 * The evidence rule for tool use. Every check that asks whether a tool ran uses it, and nothing else decides it.
 *
 * - `ran`: a recorded run states exactly this name. That is certain, whatever else is missing.
 * - `absent`: a model call of the agent was recorded, no recorded run could be this tool, every model response was understood in full, every request that could
 *   be this tool has its own recorded run, and no response states its name anywhere else in its data.
 * - `unknown`: everything else.
 *
 * A request has its own run only if their ids and names agree (`unmatched` in `tool-requests.ts`). A request that is
 * left over puts the tools it could mean in doubt. A request without a name, or a redacted, cut, dropped or withheld
 * response, puts every tool in doubt.
 *
 * Checks therefore work in two directions. A recorded run alone can break a rule, and its name is compared as written.
 * A pass, or a failure because something is missing, also needs every tool that could change the answer to be settled.
 */
export type ToolState = "ran" | "absent" | "unknown";
export interface ToolEvidence {
  /** Names of the recorded runs, one entry for each run. */
  recorded: readonly string[];
  /** Tools with a request that has no run of its own. Null means any tool. */
  unrecorded: readonly string[] | null;
  /** Names that a response states outside any request that could be read. */
  mentioned?: readonly string[];
  /** Any tool may be missing only because the exporter did not record the answers. */
  contentMissing?: boolean;
  /** Any tool may be missing only because no model call was recorded. */
  modelCallMissing?: boolean;
  /** There are model calls, but only those of another agent. */
  otherAgentAsked?: boolean;
}

/** A saved snapshot shows that a tool did not run only if it was checked for unrecorded requests and for a model call of the agent. */
export const stepsConfirmed = ({ toolInventory, agentCalls }: Snapshot): boolean => toolInventory === "reconciled" && agentCalls !== undefined;
/** Runs with a certain identity. */
export function recordedTools(snapshot: Snapshot): Snapshot["tools"] {
  return snapshot.toolsComplete ? snapshot.tools : snapshot.tools.filter(tool => isToolName(tool.name) && tool.name !== "Unavailable");
}
export function toolEvidence(snapshot: Snapshot): ToolEvidence {
  return { recorded: recordedTools(snapshot).map(tool => tool.name),
    unrecorded: snapshot.toolsComplete ? [] : snapshot.unrecordedTools?.length ? snapshot.unrecordedTools : null, mentioned: snapshot.mentionedNames, contentMissing: snapshot.responseContentMissing, modelCallMissing: snapshot.modelCallMissing, otherAgentAsked: snapshot.otherAgentAsked };
}
/** Whether a tool may have run more often than its recorded name shows. */
export function mayHaveMoreRuns({ recorded, unrecorded, mentioned }: ToolEvidence, name: string): boolean {
  return unrecorded === null || unrecorded.some(other => couldMean(other, name)) || recorded.some(other => other !== name && inNamespace(other, name))
    || !!mentioned?.some(other => mayName(other, name));
}
export function toolState(evidence: ToolEvidence, name: string): ToolState {
  return evidence.recorded.includes(name) ? "ran" : mayHaveMoreRuns(evidence, name) ? "unknown" : "absent";
}
/** The user can fix this one, so it never shares its words with damaged evidence. */
export const CONTENT_MISSING = "The exporter recorded no response content, so the capture cannot show which tools the model requested. Turn on content capture in the exporter to decide this check";
/** Unlike a model that called nothing, this says nothing about tools. The user can fix it as well. */
export const noModelCall = (toolsRecorded: boolean, otherAgent = false) =>
  `No model call was recorded for the agent${otherAgent ? " itself, only for an agent with another name" : ""}, so Run Phantom cannot tell whether ${toolsRecorded ? "another" : "a"} tool ran. ${otherAgent ? "Trace the model calls of the main agent as well, or give both agent steps one name if they are the same agent" : "Turn on tracing of model calls in the exporter and capture the run again"}`;
export function doubtReason({ recorded, unrecorded, mentioned, contentMissing, modelCallMissing, otherAgentAsked }: ToolEvidence, names: readonly string[] = []): string {
  const spelled = recorded.find(other => names.some(name => other !== name && inNamespace(other, name)));
  if (unrecorded === null && contentMissing) return CONTENT_MISSING;
  if (unrecorded === null && modelCallMissing) return noModelCall(recorded.length > 0, otherAgentAsked);
  if (unrecorded === null) return "The capture does not show whether every tool the model requested ran";
  if (!unrecorded.length && spelled) return `The recorded tool ${spelled} may be the declared tool under a server namespace`;
  // A reason is copied into reports, and what the response states can hold other text of the reply, such as a web address.
  if (!unrecorded.length) return `A model response states ${names.find(name => mentioned?.some(other => mayName(other, name))) ?? "a tool name"}, but not in a request that could be read`;
  const shown = unrecorded.slice(0, 3).join(", ") + (unrecorded.length > 3 ? ` and ${unrecorded.length - 3} more` : "");
  return `The model requested ${shown}, but not every request has a recorded run`;
}
