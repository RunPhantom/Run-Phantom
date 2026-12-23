import type { Snapshot } from "./protocol";

/** Also how exporters write a reply that they never received. */
export const isEmptyReply = (value: string | null): boolean => value !== null && ["", '""', "null"].includes(value.trim());

export const EMPTY_REPLY_UNPROVEN = "The captured reply is empty, and the capture does not show whether the agent really wrote nothing. Turn on content capture in the exporter and capture the run again.";
export const EMPTY_REPLY_CONTRADICTED = "The reply was captured as empty, although a model call wrote an answer. Record the final reply on the span of the agent, or choose the step that holds it.";
/** Why the reply cannot be judged although it was read in full, or null. */
export const emptyReplyGap = ({ value, empty }: Snapshot["output"]): string | null => !isEmptyReply(value) || empty === true ? null : empty === false ? EMPTY_REPLY_CONTRADICTED : EMPTY_REPLY_UNPROVEN;
/** Whether the text of a model call holds an answer. A request for a tool alone is none. */
export const isAnswer = (text: unknown): boolean => typeof text === "string" && !isEmptyReply(text) && !statesEmptyReply(text)
  && (!/"(?:tool_calls?|toolCalls?|function_call|functionCall)"\s*:\s*(?!null|\[\s*\])|"tool_(?:use|call)"/.test(text) || /"(?:content|text)"\s*:\s*"[^"]/.test(text));

/** A whole provider response that says "nothing", which an exporter without content capture would have hidden or left out. */
export function statesEmptyReply(response: unknown): boolean {
  if (typeof response !== "string" || response.length > 64 * 1024) return false;
  try {
    const { choices } = JSON.parse(response) as { choices?: unknown };
    return Array.isArray(choices) && choices.length === 1 && choices[0]?.finish_reason === "stop" && choices[0].message?.role === "assistant" && choices[0].message.content === "" && !choices[0].message.refusal;
  } catch { return false; }
}
