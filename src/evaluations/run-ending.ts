import { finishReasons, readFinish, readReply } from "./run-review/conversation";
import type { RuleResult, RunEnding, Snapshot } from "./protocol";

export const CUT_OFF = /^(?:length|max_?tokens|max_?output_?tokens|model_length|max_?length|token_limit|incomplete|(?:model_)?context_window(?:_exceeded)?|context_length_exceeded)$/;
export const FILTERED = /^(?:content[-_]?filter(?:ed)?|safety|recitation|blocklist|prohibited_content|guardrail_intervened|refusal|spii|image_safety)$/;
export const BROKEN_OFF = /^(?:error|failed|failure|malformed_function_call|cancell?ed|aborted|network_error)$/;

export interface EndingStep {
  id: string; type: string | null; failed: boolean; started: number | null; ended: number | null;
  /** The enclosing steps, the nearest first. */
  above: readonly string[];
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  output: string | null;
}
export interface EndingEvidence {
  steps: readonly EndingStep[];
  /** The outermost agents, wherever they stand in the trace. */
  agents: ReadonlySet<string>;
  /** Model calls of the agent itself, and not of a tool or a subagent. */
  own: ReadonlySet<string>;
  reply: { value: string | null; spanId: string | null };
}

const endOf = ({ ended }: EndingStep) => ended ?? Infinity, startOf = ({ started }: EndingStep) => started ?? Infinity;
const lastOf = <T extends EndingStep>(steps: readonly T[]): T | undefined =>
  steps.reduce<T | undefined>((last, step) => !last || endOf(step) > endOf(last) || endOf(step) === endOf(last) && startOf(step) >= startOf(last) ? step : last, undefined);
const isAfter = (step: EndingStep, earlier: EndingStep) => endOf(step) > endOf(earlier) || startOf(step) >= endOf(earlier) || endOf(step) === endOf(earlier) && startOf(step) > startOf(earlier);

/** Whether the outermost steps say that the run failed. */
function crashed({ steps, agents }: EndingEvidence): boolean {
  const roots = steps.filter(step => !step.above.length), outer = roots.filter(step => step.type === "AGENT_ROOT");
  if (outer.length) { if (outer.some(step => step.failed)) return true; }
  // Without a step for the whole run each call stands alone, and an early one may have failed and been tried again.
  else if (lastOf(roots)?.failed) return true;
  // Below a step of another kind, such as a web request, an agent that failed may have been started again.
  return !!lastOf(steps.filter(step => agents.has(step.id)))?.failed;
}

/**
 * How the agent stopped. A check for something that must not happen passes on any run that broke off before it could
 * happen, so the ending is evidence that every pass needs.
 */
export function runEnding(evidence: EndingEvidence): RunEnding {
  if (crashed(evidence)) return "failed";
  const { steps, own, reply } = evidence, models = steps.filter(step => step.type === "LLM_GENERATION");
  const outer = new Set(models.flatMap(step => step.above));
  const calls = models.map(step => {
    const finish = step.attributes ? readFinish(step.attributes, step.output) : [];
    return { ...step, finish, broken: step.failed || finish.some(reason => BROKEN_OFF.test(reason)), wrapper: outer.has(step.id) };
  });
  // A step around a model call ends after it, so its end does not show that another call worked.
  const worked = calls.filter(call => !call.broken && !call.wrapper);
  if (calls.some(call => call.broken && !worked.some(other => isAfter(other, call) && (own.has(other.id) || !own.has(call.id))))) return "modelFailed";

  const mine = worked.filter(call => own.has(call.id)), last = lastOf(mine.length ? mine : worked), tail = reply.value?.trim();
  const wrote = (call: typeof calls[number]) => call.id === reply.spanId || !!tail && [call.output, call.attributes && readReply(call.attributes, call.output)].some(text => !!text?.trim() && tail.endsWith(text.trim()));
  const stopped = (reasons: readonly string[]): RunEnding | null => reasons.some(reason => CUT_OFF.test(reason)) ? "cutOff" : reasons.some(reason => FILTERED.test(reason)) ? "filtered" : null;
  // A call that was cut in the middle of the run is no loss if a later one finished the work.
  for (const call of calls) { const ending = stopped(call.finish); if (ending && (call === last || wrote(call))) return ending; }
  // Some SDKs state the reason of the last call on the outermost step. The text of that step can quote older messages, so only its attributes count.
  for (const step of steps) if (step.attributes && (evidence.agents.has(step.id) || step.id === reply.spanId)) {
    const own = finishReasons(step.attributes), ending = stopped(own);
    if (ending) return ending;
    if (own.some(reason => BROKEN_OFF.test(reason))) return "modelFailed";
  }
  return last && !last.attributes ? "unreadable" : "finished";
}

const WHY: Record<Exclude<RunEnding, "finished" | "unreadable">, string> = {
  failed: "The run ended with an error",
  modelFailed: "The last model call failed",
  cutOff: "The reply was cut off, because the model reached its output limit",
  filtered: "The provider stopped the reply before it was complete",
};
export const UNKNOWN_ENDING = "This run was saved before Run Phantom recorded how a run ended. Run this case once more.";
/** For saved evidence only. A run that is read now always has an ending. */
export const endingUnknown = ({ ending, origin }: Pick<Snapshot, "ending" | "origin">): boolean => ending === undefined && origin !== "promptRun";
/** Why this run can break a check but never meet one, or null. */
export function endingGap({ ending }: Pick<Snapshot, "ending">): string | null {
  if (ending === "unreadable") return "The last model call is too large or damaged to read, so it is not known whether the agent finished.";
  return ending === undefined || ending === "finished" ? null : `${WHY[ending]}. The agent did not finish, so this run cannot pass a check.`;
}
/** Every pass goes through here. A failure stays, because what a broken run did wrong is still wrong. */
export function withholdPass(result: RuleResult, snapshot: Snapshot, frozen = false): RuleResult {
  if (result.status !== "pass") return result;
  const reason = endingGap(snapshot) ?? (frozen && endingUnknown(snapshot) ? UNKNOWN_ENDING : null);
  // The answer of a judge was paid for, so its score and its notes stay readable.
  return reason === null ? result : { ...result, status: "inconclusive", score: result.source === "llm" ? result.score : null, reason: result.source === "llm" ? `${reason} The judge said: ${result.reason}` : reason };
}
