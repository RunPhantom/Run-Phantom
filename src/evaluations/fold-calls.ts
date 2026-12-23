/**
 * Shows repeated calls to one tool as one line, such as "search_docs, 14 calls, 2 failed". A display helper: it drops nothing, and
 * `expandLines` returns the steps it was given.
 */
import { UNAVAILABLE_EVIDENCE } from "./protocol";

export interface FoldStep {
  id: string;
  parentId: string | null;
  /** Only tool calls fold. */
  kind: "tool" | "other";
  name: string;
  /** Null when the trace does not say how the step ended. */
  failed: boolean | null;
  startedAt: number | null;
  endedAt: number | null;
  /** The arguments as one comparable text. Null when the trace does not hold them, left out when the caller does not compare them. */
  args?: string | null;
}
export type OpenReason = "failed" | "unclear" | "retry" | "failedCheck";
export interface OpenStep<T extends FoldStep> { step: T; reasons: OpenReason[] }
export type StepLine<T extends FoldStep> =
  | { type: "step"; step: T; reasons: OpenReason[] }
  | {
    type: "fold"; name: string; label: string; calls: number; failed: number; retries: number; failedChecks: number; unclear: number;
    /** Show these below the line even while it is folded. */
    open: Array<OpenStep<T>>;
    /** How many steps can be seen only after expanding. */
    hidden: number;
    /** Every step in its original order. */
    steps: T[];
  };

/** Hiding one step behind a line of its own saves nothing. */
const MIN_HIDDEN = 2;

/**
 * `steps` in the order the view shows them. `checkedSteps` holds the IDs of steps that a failed check names. A saved check names at
 * most five, so a check that failed on more calls leaves the others folded.
 */
export function foldCalls<T extends FoldStep>(steps: readonly T[], checkedSteps: ReadonlySet<string>): Array<StepLine<T>> {
  const parents = new Set(steps.map(step => step.parentId));
  // Failures that no later call has retried yet. Calls that ran beside a failure must not make it forgotten.
  const pending = new Map<string, T[]>();
  const read = steps.map((step): OpenStep<T> => {
    const reasons: OpenReason[] = [], thread = JSON.stringify([step.parentId, step.name]);
    if (step.failed) reasons.push("failed");
    if (step.failed === null) reasons.push("unclear");
    if (step.kind === "tool") {
      const failures = pending.get(thread) ?? [];
      // Without both times the order is unknown, and an extra open step is better than a hidden retry.
      // A call with other arguments does something else, so it does not show that the agent recovered.
      const at = failures.findIndex(({ endedAt, args }) => (args === undefined || step.args === undefined || args !== null && args === step.args)
        && (endedAt === null || step.startedAt === null || step.startedAt >= endedAt));
      if (at >= 0) {
        reasons.push("retry");
        // One call retries one failure. A call with no start time may not be the retry, so the failure stays pending.
        if (step.startedAt !== null || failures[at].endedAt === null) failures.splice(at, 1);
      }
      if (step.failed) failures.push(step);
      pending.set(thread, failures);
    }
    if (checkedSteps.has(step.id)) reasons.push("failedCheck");
    return { step, reasons };
  });
  const single = ({ step, reasons }: OpenStep<T>): StepLine<T> => ({ type: "step", step, reasons });
  if (new Set(steps.map(step => step.id)).size !== steps.length) return read.map(single);

  const canFold = ({ kind, name, id }: T) => kind === "tool" && name.trim() !== "" && !UNAVAILABLE_EVIDENCE.test(name) && !parents.has(id);
  const lines: Array<StepLine<T>> = [];
  for (let start = 0; start < read.length;) {
    const first = read[start].step;
    let end = start + 1;
    if (canFold(first)) while (end < read.length && canFold(read[end].step) && read[end].step.name === first.name && read[end].step.parentId === first.parentId) end++;
    const group = read.slice(start, end), open = group.filter(item => item.reasons.length), hidden = group.length - open.length;
    if (hidden < MIN_HIDDEN) lines.push(...group.map(single));
    else {
      const count = (reason: OpenReason) => open.filter(item => item.reasons.includes(reason)).length;
      const counts = { calls: group.length, failed: count("failed"), retries: count("retry"), failedChecks: count("failedCheck"), unclear: count("unclear") };
      lines.push({ type: "fold", name: first.name, label: label(first.name, counts), ...counts, open, hidden, steps: group.map(item => item.step) });
    }
    start = end;
  }
  return lines;
}

function label(name: string, { calls, failed, retries, failedChecks, unclear }: Record<"calls" | "failed" | "retries" | "failedChecks" | "unclear", number>): string {
  const parts = [name, `${calls} calls`];
  if (failed) parts.push(`${failed} failed`);
  if (retries) parts.push(`${retries} ${retries === 1 ? "retry" : "retries"}`);
  if (failedChecks) parts.push(`${failedChecks} failed ${failedChecks === 1 ? "check" : "checks"}`);
  if (unclear) parts.push(`${unclear} with unknown result`);
  return parts.join(", ");
}

export function expandLines<T extends FoldStep>(lines: ReadonlyArray<StepLine<T>>): T[] {
  return lines.flatMap(line => line.type === "fold" ? line.steps : [line.step]);
}
