import { asSeen, foldCase, plainSpaces, withoutHidden } from "../text-pattern";
import { holdsMask } from "./masks";

export interface SearchOptions { ignoreCase?: true; wholeWords?: true; ignoreTypography?: true }
/** `unclear`: the text is there, and nobody can say whether it is a whole word or number, as with 4 in "4,5" or in "4****". */
export type Found = "yes" | "no" | "unclear";

const INVISIBLE = /[\u00AD\u200B\u2060\uFEFF]/g, SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, LONG_DASHES = /[\u2014\u2015]/g;
/** An accent written as a character of its own, or a Korean syllable written in parts. A longer run is no letter, and joining it would take quadratic time. */
const IN_PARTS = /[A-Za-z\u00C0-\u04FF\u1E00-\u1FFF][\u0300-\u036F]{1,4}(?![\u0300-\u036F])|[\u3040-\u30FF][\u3099\u309A]|[\u1100-\u1112][\u1161-\u1175][\u11A8-\u11C2]?/g;
/** The changes that can move characters. Special spaces and long dashes stay, because they say what a number beside them means. */
function joined(text: string): string {
  return text.replace(IN_PARTS, letter => letter.normalize("NFC")).replace(INVISIBLE, "").replace(/[\u2018-\u201B\u2032]/g, "'").replace(/[\u201C-\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2013\u2212]/g, "-").replace(/\u2026/g, "...").replace(/\r\n?/g, "\n");
}
const levelled = (text: string) => text.replace(SPACES, " ").replace(LONG_DASHES, "-");
/**
 * Writes the same text with plain characters: quotes, dashes and spaces that a word processor or a model prefers, and accents
 * as one character. Letters and digits never change, so a different word stays a different word.
 */
export const plainTypography = (text: string): string => levelled(joined(text));

/**
 * Letters of scripts that write a space between words: Latin, Greek and Cyrillic, with their accents. Chinese, Japanese and
 * Thai have no such spaces, and in Korean, Arabic or Hebrew a particle is written on to the word, so there a word has no edge to look for.
 * Fixed ranges, because the browser and the daemon can carry different Unicode versions and must give the same verdict.
 */
const LETTER = /[\u0300-\u036F\u0483-\u0487A-Za-z\u00AA\u00B5\u00BA\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02AF\u0370-\u0373\u0376\u0377\u037B-\u037D\u037F\u0386\u0388-\u0481\u048A-\u052F\u1C80-\u1C8A\u1D00-\u1DBF\u1E00-\u1FBC\u1FBE\u1FC2-\u1FCC\u1FD0-\u1FDB\u1FE0-\u1FEC\u1FF2-\u1FFC\uFB00-\uFB06]/;
const isDigit = (character: string) => character >= "0" && character <= "9";
const isLetter = (character: string) => LETTER.test(character);
const inWord = (character: string) => isDigit(character) || isLetter(character);

/** How far around a match an edge is read. */
const REACH = 100;
const BRACKETED = "[[<{(]{1,3}[^\\]>})]{0,80}[\\]>})]{1,3}", STARS = /^[*•●█]+$/;
const MASK_AFTER = new RegExp(`^[.,]?(\\*{4,}|[•●█]{2,}|${BRACKETED})`), MASK_BEFORE = new RegExp(`(\\*{4,}|[•●█]{2,}|${BRACKETED})$`);
/** "129" and "129.00" are the same amount. Three zeros can be thousands. */
const ZERO_CENTS = /^[.,]0{1,2}(?!\d|[.,]\d)/;
/** What makes a number another one: "4²", "10^6", "4½", "4e3", "4k", "5M" or the ID "4a7f". A unit such as "4kg", or 1920x1080, does not. */
const OTHER_NUMBER = /^(?:[\u00B2\u00B3\u00B9\u00BC-\u00BE\u2070-\u207B^]|[eE][+-]?\d|(?:[kKMBGT]|bn|mn)(?![A-Za-z])|(?!x\d)[A-Za-z]{1,10}\d)/;
/** A special space between a digit and three more digits parts thousands. */
const THOUSANDS_AFTER = /^[\u00A0\u2009\u202F]\d{3}(?!\d)/, THOUSANDS_BEFORE = /\d[\u00A0\u2009\u202F]$/;
const CURRENCY = /[$€£]/, MARKUP = /[*_`~"']+$/;

/** What the commas around a number mean. "1,234" is one number, "1,2,3" is a list, and "4,5" can be both. */
function commas(before: string, part: string, after: string, start: boolean): Found {
  // Words around the number in the expected text end it.
  const own = (start ? /^[\d,]+/ : /[\d,]+$/).exec(part)![0], all = own === part;
  const left = start || all ? /[\d,]*$/.exec(before)![0] : "", right = !start || all ? /^[\d,]*/.exec(after)![0] : "", whole = (left + own + right).replace(/^,+|,+$/g, "");
  const listed = before[before.length - left.length - 1] === "[" && after[right.length] === "]";
  if (/^\d{1,3}(?:,\d{3})+$/.test(whole)) return listed ? "unclear" : "no";
  return listed || whole.split(",").length > 2 ? "yes" : "unclear";
}
/** A hyphen after a word, a number or a closing bracket joins the two. Anything else before it makes it a minus. */
function endsInMinus(before: string): boolean {
  if (!/[-\u2212]$/.test(before)) return false;
  const ahead = before.slice(0, -1).replace(MARKUP, "");
  return ahead === "" || !(inWord(ahead[ahead.length - 1]) || /[%)\]°\u2E80-\uD7FF]$/.test(ahead));
}

/** Whether the word or number at this side of the match is whole. */
function endsHere(before: string, part: string, after: string, side: "start" | "end"): Found {
  const start = side === "start", edge = part[start ? 0 : part.length - 1], inner = part[start ? 1 : part.length - 2] ?? "";
  const next = (start ? before[before.length - 1] : after[0]) ?? "", second = (start ? before[before.length - 2] : after[1]) ?? "";
  if (start && CURRENCY.test(edge) && isDigit(inner)) return endsInMinus(before) ? "no" : "yes";
  // "4." in "4.5", ".5" in "4.5" and "-4" in "10-4". "4." in "4.0" is the same number.
  if (!inWord(edge)) return isDigit(inner) && isDigit(next) && (edge === "." || edge === "," || start && edge === "-") && (start || !ZERO_CENTS.test(edge + after)) ? "no" : "yes";
  const mask = (start ? MASK_BEFORE : MASK_AFTER).exec(start ? before : after)?.[1];
  if (mask && (STARS.test(mask) || holdsMask(mask))) return "unclear";
  // Markdown writes _Paris_, and a name such as user_id goes on behind the line.
  if (next === "_") return inWord(second) ? "no" : "yes";
  if (!isDigit(edge)) return inWord(next) || !start && /^(?:#|\+\+)/.test(after) && /(?:^|[^A-Za-z])[A-Z]$/.test(part) ? "no" : "yes";
  if (isDigit(next) || start && isLetter(next)) return "no";
  if (next === "'" && isDigit(second)) return "no";
  if (!start) {
    const cents = ZERO_CENTS.exec(after)?.[0], rest = cents ? after.slice(cents.length) : after;
    if (OTHER_NUMBER.test(rest)) return "no";
    if (cents) return "yes";
    if (next === "." && isDigit(second) || THOUSANDS_AFTER.test(after)) return "no";
  } else {
    if (next === "." && !isLetter(second) && !/[.)\]"'*]/.test(second)) return "no";
    if (/\d[eE][-+]$/.test(before) || THOUSANDS_BEFORE.test(before) && /^\d{3}(?!\d)/.test(part)) return "no";
    if (endsInMinus(before) || CURRENCY.test(next) && endsInMinus(before.slice(0, -1))) return "no";
  }
  return next === "," && isDigit(second) ? commas(before, part, after, start) : "yes";
}

/** `shown` is read at the edges. `compared` has the same length, so a place in one is the same place in the other. */
function prepare(text: string, { ignoreCase, ignoreTypography }: SearchOptions, asWritten: boolean): { shown: string; compared: string } {
  const visible = asWritten ? text : withoutHidden(text), shown = ignoreTypography && !asWritten ? joined(visible) : visible;
  const plain = asWritten ? shown : ignoreTypography ? levelled(plainSpaces(shown)) : plainSpaces(shown);
  return { shown, compared: ignoreCase ? foldCase(plain) : plain };
}
/** Texts are compared the way they look. A text that nobody can see is looked for as it is written, because nothing would be left of it. */
const isHidden = (wanted: string) => asSeen(wanted) === "";
export function comparable(text: string, wanted: string, options: SearchOptions = {}): [text: string, wanted: string] {
  const asWritten = isHidden(wanted);
  return [prepare(text, options, asWritten).compared, prepare(wanted, options, asWritten).compared];
}

/** Prepares the text once, because one check can look for many texts. */
export function searchIn(text: string, options: SearchOptions = {}): (wanted: string) => Found {
  const seen = prepare(text, options, false);
  return wanted => {
    const asWritten = isHidden(wanted), inside = asWritten ? prepare(text, options, true) : seen, part = prepare(wanted, options, asWritten);
    if (!options.wholeWords || !part.compared) return inside.compared.includes(part.compared) ? "yes" : "no";
    let found: Found = "no";
    for (let at = inside.compared.indexOf(part.compared); at >= 0; at = inside.compared.indexOf(part.compared, at + 1)) {
      const end = at + part.compared.length, before = inside.shown.slice(Math.max(0, at - REACH), at), after = inside.shown.slice(end, end + REACH);
      const own = inside.shown.slice(at, end);
      const sides = [endsHere(before, own, after, "start"), endsHere(before, own, after, "end")];
      if (sides.includes("no")) continue;
      if (!sides.includes("unclear")) return "yes";
      found = "unclear";
    }
    return found;
  };
}

const MAX_INNER_DEPTH = 12;
/**
 * The text itself, and the texts inside it when it is JSON. JSON writes a quote, a line break and often every letter with an
 * accent in another way, so "Refund of €129" can stand in a reply although its characters do not.
 */
export function withInnerTexts(text: string): string[] {
  const found = [text], collect = (value: unknown, depth: number): void => {
    if (depth > MAX_INNER_DEPTH) return;
    if (typeof value === "string") { if (!text.includes(value)) found.push(value); read(value, depth); }
    else if (value && typeof value === "object") for (const [key, inner] of Object.entries(value)) { if (!Array.isArray(value)) collect(key, depth + 1); collect(inner, depth + 1); }
  }, read = (value: string, depth: number): void => { if (/^\s*[[{"]/.test(value)) try { collect(JSON.parse(value), depth + 1); } catch { /* It is the text itself. */ } };
  // Without a backslash, JSON writes every text as it is.
  if (text.includes("\\")) read(text, 0);
  return found;
}
/** Looks in the text and in the texts inside it. */
export function searchInside(text: string, options: SearchOptions = {}): (wanted: string) => Found {
  const searches = withInnerTexts(text).map((part) => searchIn(part, options));
  return (wanted) => { const found = searches.map((search) => search(wanted)); return found.includes("yes") ? "yes" : found.includes("unclear") ? "unclear" : "no"; };
}

/** Says how the text is there after all, when only one kind of difference stands between it and a match. */
export function nearMiss(text: string, wanted: string, options: SearchOptions = {}): string {
  const found = (change: SearchOptions) => searchIn(text, { ...options, ...change })(wanted) === "yes";
  if (!options.ignoreCase && found({ ignoreCase: true })) return " It is there with other upper or lower case letters.";
  if (!options.ignoreTypography && found({ ignoreTypography: true })) return " It is there with characters that look alike, such as other quotes or dashes.";
  return options.wholeWords && found({ wholeWords: undefined }) ? " It is there only as part of a longer word or number." : "";
}
