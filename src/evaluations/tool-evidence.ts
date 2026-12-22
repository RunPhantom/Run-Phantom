import type { Snapshot } from "./protocol";
import { couldMean, inNamespace } from "./tool-matching";
import { isToolName } from "./validation";

/**
 * The evidence rule for tool use. Every check that asks whether a tool ran uses it, and nothing else decides it.
 *
 * - `ran`: a recorded run states exactly this name. That is certain, whatever else is missing.
 * - `absent`: no recorded run could be this tool, every model response is readable, and every request that could be
 *   this tool has its own recorded run.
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
}

/** Runs with a certain identity. */
export function recordedTools(snapshot: Snapshot): Snapshot["tools"] {
  return snapshot.toolsComplete ? snapshot.tools : snapshot.tools.filter(tool => isToolName(tool.name) && tool.name !== "Unavailable");
}
export function toolEvidence(snapshot: Snapshot): ToolEvidence {
  return { recorded: recordedTools(snapshot).map(tool => tool.name),
    unrecorded: snapshot.toolsComplete ? [] : snapshot.unrecordedTools?.length ? snapshot.unrecordedTools : null };
}
/** Whether a tool may have run more often than its recorded name shows. */
export function mayHaveMoreRuns({ recorded, unrecorded }: ToolEvidence, name: string): boolean {
  return unrecorded === null || unrecorded.some(other => couldMean(other, name)) || recorded.some(other => other !== name && inNamespace(other, name));
}
export function toolState(evidence: ToolEvidence, name: string): ToolState {
  return evidence.recorded.includes(name) ? "ran" : mayHaveMoreRuns(evidence, name) ? "unknown" : "absent";
}
export function doubtReason({ recorded, unrecorded }: ToolEvidence, names: readonly string[] = []): string {
  const spelled = recorded.find(other => names.some(name => other !== name && inNamespace(other, name)));
  if (unrecorded === null) return "The capture does not show whether every tool the model requested ran";
  if (!unrecorded.length && spelled) return `The recorded tool ${spelled} may be the declared tool under a server namespace`;
  const shown = unrecorded.slice(0, 3).join(", ") + (unrecorded.length > 3 ? ` and ${unrecorded.length - 3} more` : "");
  return `The model requested ${shown}, but not every request has a recorded run`;
}
