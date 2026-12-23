import { foldCase } from "../text-pattern";
import { holdsMask } from "./masks";

export interface SearchOptions { ignoreCase?: true; wholeWords?: true; ignoreTypography?: true }
/** `unclear`: the text is there, and nobody can say whether it is a whole word or number, as with 4 in "4,5" or in "4****". */
export type Found = "yes" | "no" | "unclear";

const INVISIBLE = /[\u00AD\u200B\u2060\uFEFF]/g, SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/** An accent written as a character of its own. A longer run is no letter, and joining it would take quadratic time. */
const ACCENTED = /[A-Za-z\u00C0-\u04FF\u1E00-\u1FFF][\u0300-\u036F]{1,4}(?![\u0300-\u036F])/g;
/**
 * Writes the same text with plain characters: quotes, dashes and spaces that a word processor or a model prefers, and accents
 * as one character. Letters and digits never change, so a different word stays a different word.
 */
export function plainTypography(text: string): string {
  return text.replace(ACCENTED, letter => letter.normalize("NFC")).replace(INVISIBLE, "").replace(SPACES, " ")
    .replace(/[\u2018-\u201B\u2032]/g, "'").replace(/[\u201C-\u201F\u2033]/g, '"')
    // A long dash before a number is never a minus.
    .replace(/(^|\s)[\u2014\u2015](?=\d)/g, "$1- ").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\u2026/g, "...").replace(/\r\n?/g, "\n");
}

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
const MASK_AFTER = /^[.,]?(?:[*•●█]+|[[<{(]{1,3}[^\]>})]{0,80}[\]>})]{1,3})/, MASK_BEFORE = /(?:[*•●█]+|[[<{(]{1,3}[^\]>})]{0,80}[\]>})]{1,3})$/;
/** "129" and "129.00" are the same amount. Three zeros can be thousands. */
const ZERO_CENTS = /^[.,]0{1,2}(?![\p{L}\d]|[.,]\d)/u;
/** What makes a number another one: "4²", "10^6", "4½", "4k", "5M" or the ID "4a7f". A unit such as "4kg" does not. */
const OTHER_NUMBER = /^(?:[\u00B2\u00B3\u00B9\u00BC-\u00BE\u2070-\u2079^]|(?:[kKMBGT]|bn|mn)(?![A-Za-z])|[A-Za-z]{1,10}\d)/;

/** What the commas around a number mean. "1,234" is one number, "1,2,3" is a list, and "4,5" can be both. */
function commas(before: string, number: string, after: string): Found {
  const left = /[\d,]*$/.exec(before)![0], right = /^[\d,]*/.exec(after)![0], whole = (left + number + right).replace(/,+$/, "");
  if (before[before.length - left.length - 1] === "[" && after[right.length] === "]") return "yes";
  if (/^\d{1,3}(?:,\d{3})+$/.test(whole)) return "no";
  return whole.split(",").length > 2 ? "yes" : "unclear";
}

/** Whether the word or number at this side of the match is whole. */
function endsHere(before: string, part: string, after: string, side: "start" | "end"): Found {
  const start = side === "start", edge = part[start ? 0 : part.length - 1], inner = part[start ? 1 : part.length - 2] ?? "";
  const next = (start ? before[before.length - 1] : after[0]) ?? "", second = (start ? before[before.length - 2] : after[1]) ?? "", third = (start ? before[before.length - 3] : after[2]) ?? "";
  // "4." in "4.5", ".5" in "4.5" and "-4" in "10-4".
  if (!inWord(edge)) return isDigit(inner) && isDigit(next) && (edge === "." || edge === "," || start && edge === "-") ? "no" : "yes";
  const mask = start ? MASK_BEFORE.exec(before) : MASK_AFTER.exec(after);
  if (mask && holdsMask(mask[0])) return "unclear";
  // Markdown writes _Paris_, and a name such as user_id goes on behind the line.
  if (next === "_") return inWord(second) ? "no" : "yes";
  if (!isDigit(edge)) return inWord(next) ? "no" : "yes";
  if (isDigit(next) || start && isLetter(next)) return "no";
  if (next === "'" && isDigit(second)) return "no";
  if (!start) {
    if (ZERO_CENTS.test(after)) return "yes";
    if (OTHER_NUMBER.test(after) || next === "." && isDigit(second)) return "no";
  } else {
    if (next === "." && !isLetter(second) && !/[)\]"'*]/.test(second)) return "no";
    const isMinus = (sign: string, ahead: string) => (sign === "-" || sign === "\u2212") && (ahead === "" || /[\s([$€£=:,/<>~≈]/.test(ahead));
    if (isMinus(next, second) || /[$€£]/.test(next) && isMinus(second, third)) return "no";
  }
  return next === "," && isDigit(second) ? commas(before, part, after) : "yes";
}

/** Prepares the text once, because one check can look for many texts. */
export function searchIn(text: string, { ignoreCase, wholeWords, ignoreTypography }: SearchOptions = {}): (wanted: string) => Found {
  const prepare = (value: string) => { const plain = ignoreTypography ? plainTypography(value) : value; return ignoreCase ? foldCase(plain) : plain; };
  const inside = prepare(text);
  return wanted => {
    const part = prepare(wanted);
    if (!wholeWords || !part) return inside.includes(part) ? "yes" : "no";
    let found: Found = "no";
    for (let at = inside.indexOf(part); at >= 0; at = inside.indexOf(part, at + 1)) {
      const end = at + part.length, before = inside.slice(Math.max(0, at - REACH), at), after = inside.slice(end, end + REACH);
      const sides = [endsHere(before, part, after, "start"), endsHere(before, part, after, "end")];
      if (sides.includes("no")) continue;
      if (!sides.includes("unclear")) return "yes";
      found = "unclear";
    }
    return found;
  };
}

/** Says how the text is there after all, when only one kind of difference stands between it and a match. */
export function nearMiss(text: string, wanted: string, options: SearchOptions = {}): string {
  const found = (change: SearchOptions) => searchIn(text, { ...options, ...change })(wanted) === "yes";
  if (!options.ignoreCase && found({ ignoreCase: true })) return " It is there with other upper or lower case letters.";
  if (!options.ignoreTypography && found({ ignoreTypography: true })) return " It is there with characters that look alike, such as other quotes, dashes or spaces.";
  return options.wholeWords && found({ wholeWords: undefined }) ? " It is there only as part of a longer word or number." : "";
}
