import { holdsMask } from "./masks";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "../json-evidence";

type ReadJson =
  | { found: "value"; value: unknown }
  | { found: "broken" }
  | { found: "unclear"; cause: DuplicateJsonKeyError | LossyJsonNumberError };
export type FoundJson = ReadJson | { found: "none" | "several" | "mixed" };

export function readJson(text: string): ReadJson {
  try { return { found: "value", value: parseUniqueJsonEvidence(text) }; }
  catch (cause) {
    if (cause instanceof DuplicateJsonKeyError || cause instanceof LossyJsonNumberError) return { found: "unclear", cause };
    if (cause instanceof SyntaxError) return { found: "broken" };
    throw cause;
  }
}
/** Why a response that must be JSON as a whole fails. */
export function notJson(text: string): string {
  return findJson(text).found === "value" ? "The response is not valid JSON as a whole. It has JSON inside other text." : "The response is not valid JSON.";
}

/** Where the bracket at `start` closes, or null when the text ends first. */
function closingEnd(text: string, start: number): number | null {
  let depth = 0, quoted = false;
  for (let at = start; at < text.length; at++) {
    const character = text[at];
    if (quoted) { if (character === "\\") at++; else if (character === '"') quoted = false; }
    else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") depth++;
    else if ((character === "}" || character === "]") && --depth === 0) return at + 1;
  }
  return null;
}

const isContainer = (value: unknown): value is object => typeof value === "object" && value !== null;
/** An object with fields, or a list that holds one. Prose uses a list such as [1] for a source, and code is full of {}. */
function hasFields(value: unknown): boolean {
  const open = [value];
  for (let item = open.pop(); item !== undefined; item = open.pop()) {
    if (Array.isArray(item)) for (const entry of item) open.push(entry);
    else if (isContainer(item) && Object.keys(item).length) return true;
  }
  return false;
}
/** `{"name":` or `[{"name":`. Whoever writes this means JSON, so what follows is broken when it cannot be read. */
const JSON_START = /^(?:\[\s*)*\{\s*"(?:[^"\\]|\\.)*"\s*:/;
/** A quoted name with a colon anywhere: the part may hold JSON, but something else is around or between it. */
const FIELD = /"\s*:/;
function hasLaterBlock(part: string): boolean {
  const fence = part.search(/`{3}|~{3}/);
  return fence >= 0 && FIELD.test(part.slice(fence));
}
const JSON_FENCE = /(?:`{3}|~{3})json\s*$/i;

/** `{status: "open"}` or `{'status': 'open'}`. Not JSON, but it may be the answer that the reader means. */
const LOOSE_START = /^\{\s*(?:['\u2018\u201C]?[\w$-]+['\u2019\u201D]?\s*:|")/;
/** Whether the text beside the only value found shows that the value is a part of something, or not the only one. */
function hasOtherJson(outside: string, skipped: readonly string[], ownFence: boolean): boolean {
  return FIELD.test(outside) || /[}\]]/.test(outside) || skipped.some(part => LOOSE_START.test(part))
    || (outside.match(/(?:`{3}|~{3})json\b/gi)?.length ?? 0) > Number(ownFence);
}

/**
 * The one JSON value of a reply that may also hold prose and code fences. It has to stand on its own: a value inside other
 * brackets can be part of something larger. More than one candidate gives no answer, because choosing one could pass a check on
 * the wrong value. Fences are read as text, so one that is indented, quoted or nested cannot hide a second value.
 */
export function findJson(text: string): FoundJson {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const whole = readJson(text);
    if (whole.found !== "broken") return whole;
  }
  const candidates: FoundJson[] = [], skipped: string[] = [], bracket = /[{[]/g;
  let outside = "", from = 0, ownFence = false, unclosed = false;
  for (let match = bracket.exec(text); match && candidates.length < 2; match = bracket.exec(text)) {
    const end = closingEnd(text, match.index), part = text.slice(match.index, end ?? undefined), read = end === null ? { found: "broken" as const } : readJson(part);
    const fenced = JSON_FENCE.test(text.slice(Math.max(0, match.index - 32), match.index));
    outside += `${text.slice(from, match.index)} `; from = end ?? text.length;
    if (read.found === "unclear" || read.found === "value" && (fenced || hasFields(read.value))) { candidates.push(read); ownFence = fenced; }
    // Cut JSON takes everything behind it along, also a later code block with fields of its own.
    else if (JSON_START.test(part)) candidates.push(end === null && hasLaterBlock(part) ? { found: "mixed" } : { found: "broken" });
    else if (FIELD.test(part)) candidates.push({ found: "mixed" });
    else skipped.push(part);
    if (end === null) { unclosed = true; break; }
    bracket.lastIndex = end;
  }
  if (candidates.length === 0) return { found: "none" };
  if (candidates.length > 1) return { found: "several" };
  const [only] = candidates;
  return only.found !== "broken" && (unclosed || holdsMask([outside + text.slice(from), ...skipped]) || hasOtherJson(outside + text.slice(from), skipped, ownFence)) ? { found: "mixed" } : only;
}
