import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "../json-evidence";

type ReadJson =
  | { found: "value"; value: unknown }
  | { found: "broken" }
  | { found: "unclear"; cause: DuplicateJsonKeyError | LossyJsonNumberError };
export type FoundJson = ReadJson | { found: "none" | "several" };

const looksLikeJson = (text: string) => /^\s*(?:\{\s*["}]|\[)/.test(text);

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

/** Where the object or list that opens at `start` closes. Text that ends first was cut, so it is taken to the end. */
function closingEnd(text: string, start: number): number {
  let depth = 0, quoted = false;
  for (let at = start; at < text.length; at++) {
    const character = text[at];
    if (quoted) { if (character === "\\") at++; else if (character === '"') quoted = false; }
    else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") depth++;
    else if ((character === "}" || character === "]") && --depth === 0) return at + 1;
  }
  return text.length;
}

/** The parts between code fences, and the text with those parts taken out. A block that never closes runs to the end, as Markdown reads it. */
function splitBlocks(text: string): { blocks: Array<{ language: string; body: string }>; rest: string } {
  const blocks: Array<{ language: string; body: string }> = [], rest: string[] = [];
  let open: { fence: string; language: string; body: string[] } | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const mark = /^[ \t]*(`{3,}|~{3,})[ \t]*([^`]*)$/.exec(line);
    if (open) {
      if (mark && mark[1][0] === open.fence[0] && mark[1].length >= open.fence.length && !mark[2].trim()) { blocks.push({ language: open.language, body: open.body.join("\n") }); open = null; }
      else open.body.push(line);
    } else if (mark) open = { fence: mark[1], language: mark[2].trim().split(/\s/, 1)[0].toLowerCase(), body: [] };
    else rest.push(line);
  }
  if (open) blocks.push({ language: open.language, body: open.body.join("\n") });
  return { blocks, rest: rest.join("\n") };
}

/** An object, or a list of objects. A bare list such as [1] is how prose cites a source. */
const OPENING = /\{(?=\s*["}])|\[(?=\s*\{\s*["}])/g;
function inProse(text: string): string[] {
  const found: string[] = [];
  OPENING.lastIndex = 0;
  for (let match = OPENING.exec(text); match; match = OPENING.exec(text)) {
    const end = closingEnd(text, match.index);
    found.push(text.slice(match.index, end));
    // Continuing behind it keeps the search linear, and never takes a part of broken JSON for the answer.
    OPENING.lastIndex = end;
  }
  return found;
}

/**
 * The one JSON value of a reply that may also hold prose or code fences. Code blocks win over prose. Two candidates give
 * no answer, because choosing one could pass a check on the wrong value, and broken JSON counts as a candidate too.
 */
export function findJson(text: string): FoundJson {
  const whole = readJson(text);
  if (whole.found === "value" || whole.found === "unclear") return whole;
  const { blocks, rest } = splitBlocks(text);
  // A block without a language often holds something else, such as a log.
  const fenced = blocks.filter(({ language, body }) => language === "json" || !language && looksLikeJson(body)).map(({ body }) => readJson(body));
  const candidates = fenced.length ? fenced : inProse(rest).map(readJson);
  return candidates.length === 0 ? { found: "none" } : candidates.length > 1 ? { found: "several" } : candidates[0];
}
