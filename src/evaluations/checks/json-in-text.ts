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
  const candidates: FoundJson[] = [], bracket = /[{[]/g;
  for (let match = bracket.exec(text); match && candidates.length < 2; match = bracket.exec(text)) {
    const end = closingEnd(text, match.index), part = text.slice(match.index, end ?? undefined), read = end === null ? { found: "broken" as const } : readJson(part);
    if (read.found === "unclear") candidates.push(read);
    else if (read.found === "value") { if (hasFields(read.value) || JSON_FENCE.test(text.slice(Math.max(0, match.index - 32), match.index))) candidates.push(read); }
    // Cut JSON takes everything behind it along, also a later code block with fields of its own.
    else if (JSON_START.test(part)) candidates.push(end === null && hasLaterBlock(part) ? { found: "mixed" } : read);
    else if (FIELD.test(part)) candidates.push({ found: "mixed" });
    if (end === null) break;
    bracket.lastIndex = end;
  }
  return candidates.length === 0 ? { found: "none" } : candidates.length > 1 ? { found: "several" } : candidates[0];
}
