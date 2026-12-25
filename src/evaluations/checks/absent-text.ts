import { holdsMask } from "./masks";
import { shown } from "./parsing";
import type { CheckOutcome, Rule, Snapshot } from "../protocol";
import type { Found } from "./text-search";

/** Whether a check asks that the agent never writes a text. It covers every message to the user, not only the last one. */
export const forbidsText = (rule: Rule): boolean => rule.kind === "output" ? rule.operation === "notContains"
  : rule.kind === "value" && rule.from.in === "response" && rule.test.is === "notContains";

/** A verdict on the reply alone, widened to everything that the agent wrote to its user. A text that is plainly there fails also when the rest is not known. */
export function judgeEveryMessage(reply: CheckOutcome, { complete, output, earlierText }: Snapshot, find: (text: string) => Found): CheckOutcome {
  if (reply.status === "fail" || !complete) return reply;
  const items = earlierText?.items ?? [], known = items.find(({ text, unsure }) => !unsure && find(text) === "yes");
  if (known) return { ...reply, status: "fail", reason: `Before its last reply${known.before ? `, in the message that called ${shown(known.before)}` : ""}, the agent wrote text it must not.`, actual: known.text, spanIds: [known.spanId] };
  // A structure can also hold what the user or a tool said.
  if (output.value !== null && !output.complete && !/^\s*[[{]/.test(output.value) && find(output.value) === "yes") return { ...reply, status: "fail", reason: "The response contains text it must not, although the rest of it is not known.", actual: output.value, spanIds: output.spanId ? [output.spanId] : [] };
  if (reply.status !== "pass") return reply;
  const unclear = items.find(({ text }) => find(text) !== "no");
  if (unclear) return { ...reply, status: "inconclusive", reason: unclear.unsure ? "A step before the last reply wrote this text, and the trace does not show whether the user got it." : "Before its last reply, the agent wrote the text, but it is unclear whether it stands there as a whole word or number.", actual: unclear.text, spanIds: [unclear.spanId] };
  if (earlierText && (!earlierText.complete || items.some(({ text }) => holdsMask(text)))) {
    return { ...reply, status: "inconclusive", reason: "The last reply does not contain the text, but not everything that the agent wrote before it was recorded in full. Record what every model call answers and capture the run again.", spanIds: [] };
  }
  return reply;
}
