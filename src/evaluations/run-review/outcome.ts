import { toolWords } from "./wording";

const FAILED_STATE = /^(?:error|errored|exception)$/i, REFUSED_STATE = /^(?:fail|failed|failure|rejected|declined|denied|refused|timeout|timed_out)$/i;
const FAILED_TEXT = /^\s*(?:(?:[A-Z]\w*)?(?:Error|Exception)\b|error\b|exception\b|traceback\b|failed\b|request failed|tool (?:call )?failed)/i;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const words = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : isObject(value) ? words(value.message) ?? words(value.detail) ?? words(value.reason) ?? words(value.code) ?? words(value.type) : null;

/**
 * What a tool's own answer says went wrong, or null when it reports no failure. Many tools return an error as an ordinary
 * result, so the step itself looks healthy. Reading an order whose state is "failed" is not a failure to read it, so such
 * a state counts only for tools that change something.
 */
export function reportedFailure(tool: string, value: unknown): string | null {
  if (typeof value === "string") return FAILED_TEXT.test(value) ? value.trim() : null;
  if (!isObject(value)) return null;
  const message = () => words(value.error) ?? words(value.message) ?? words(value.reason) ?? words(value.detail) ?? words(value.errors);
  if (value.isError === true || value.is_error === true) return message() ?? words(value.content) ?? "The tool reported an error";
  if (value.error === true || typeof value.error === "string" && value.error.trim() || isObject(value.error) && Object.keys(value.error).length) return [...new Set([words(value.error), words(value.message)].filter(Boolean))].join(": ") || "The tool reported an error";
  if (Array.isArray(value.errors) && value.errors.length) return words(value.errors[0]) ?? message() ?? "The tool reported an error";
  for (const key of ["success", "ok", "succeeded"]) if (value[key] === false) return message() ?? `${key} is false`;
  for (const key of ["status", "result", "outcome"]) {
    const state = value[key];
    if (typeof state === "string" && (FAILED_STATE.test(state.trim()) || REFUSED_STATE.test(state.trim()) && toolWords(tool).effect === "write")) return message() ?? `${key} is ${state.trim()}`;
  }
  return null;
}
