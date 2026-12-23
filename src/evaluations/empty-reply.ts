import type { Snapshot } from "./protocol";

/** Also how exporters write a reply that they never received. */
export const isEmptyReply = (value: string | null): boolean => value !== null && ["", '""', "null"].includes(value.trim());

export const EMPTY_REPLY_UNPROVEN = "The captured reply is empty, and the capture does not show whether the agent really wrote nothing. Turn on content capture in the exporter and capture the run again.";
/** Why the reply cannot be judged although it was read in full, or null. */
export const emptyReplyGap = ({ value, empty }: Snapshot["output"]): string | null => isEmptyReply(value) && !empty ? EMPTY_REPLY_UNPROVEN : null;

/** A whole provider response that says "nothing", which an exporter without content capture would have hidden or left out. */
export function statesEmptyReply(response: unknown): boolean {
  if (typeof response !== "string" || response.length > 64 * 1024) return false;
  try {
    const { choices } = JSON.parse(response) as { choices?: unknown };
    return Array.isArray(choices) && choices.length === 1 && choices[0]?.finish_reason === "stop" && choices[0].message?.role === "assistant" && choices[0].message.content === "" && !choices[0].message.refusal;
  } catch { return false; }
}
