import type { Snapshot } from "../protocol";
import { unwrapResult } from "../run-review/conversation";
import { partialFailure, reportedFailure } from "../run-review/outcome";
import { holdsMask } from "./masks";
import { evidenceLoss, type ToolCall } from "./tool-evidence";

/** `why` completes a sentence about the call. It never holds what the tool returned. */
export type CallOutcome = { state: "worked" } | { state: "failed"; why: "ended in an error" | "returned an error" } | { state: "unknown"; why: (call: string) => string };
const unknown = (why: (call: string) => string): CallOutcome => ({ state: "unknown", why });
const open = "so it is not known whether it worked";

/** Many tools return an error as an ordinary result, so a healthy step is not enough to say that a call worked. */
export function callOutcome(call: ToolCall, { metrics }: Pick<Snapshot, "metrics">): CallOutcome {
  if (call.error) return { state: "failed", why: "ended in an error" };
  const loss = evidenceLoss(call.result), value = call.result?.value, plain = loss === null ? unwrapResult(value) : null;
  const failure = loss === null ? reportedFailure(call.name, value) ?? reportedFailure(call.name, plain) : null;
  if (failure?.sure) return { state: "failed", why: "returned an error" };
  if (metrics.errorSpans === null) return unknown(name => `The trace does not say clearly which steps failed, so it is not known whether ${name} worked`);
  if (loss !== null) return unknown(name => `The results of ${name} ${loss}, ${open}`);
  if (holdsMask(value)) return unknown(name => `The results of ${name} were masked, ${open}`);
  if (failure) return unknown(name => `The result of ${name} may report a failure, ${open}`);
  if (partialFailure(call.name, plain)) return unknown(name => `The result of ${name} says that part of the work failed, ${open}`);
  return { state: "worked" };
}
