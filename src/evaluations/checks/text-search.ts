import { foldCase } from "../text-pattern";

export interface SearchOptions { ignoreCase?: true; wholeWords?: true; ignoreTypography?: true }

const SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, HYPHENS = /[\u2010\u2011\u2212]/g, DASHES = /[\u2012-\u2015]/g, INVISIBLE = /[\u00AD\u200B\u2060\uFEFF]/g;
/**
 * Writes the same text with plain characters: quotes, dashes and spaces that a word processor or a model prefers, and accents
 * as one character. Letters and digits never change, so a different word stays a different word.
 */
export function plainTypography(text: string): string {
  return text.normalize("NFC").replace(INVISIBLE, "").replace(SPACES, " ").replace(/[\u2018\u2019\u201B\u2032]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(HYPHENS, "-").replace(DASHES, "-").replace(/\u2026/g, "...").replace(/\r\n?/g, "\n");
}

/**
 * Letters of scripts that write a space between words: Latin, Greek and Cyrillic, with their accents. Chinese, Japanese and
 * Thai have no such spaces, and in Korean, Arabic or Hebrew a particle is written on to the word, so there a word has no edge to look for.
 * Fixed ranges, because the browser and the daemon can carry different Unicode versions and must give the same verdict.
 */
const LETTER = /[\u0300-\u036F\u0483-\u0487A-Za-z_\u00AA\u00B5\u00BA\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02AF\u0370-\u0373\u0376\u0377\u037B-\u037D\u037F\u0386\u0388-\u0481\u048A-\u052F\u1C80-\u1C8A\u1D00-\u1DBF\u1E00-\u1FBC\u1FBE\u1FC2-\u1FCC\u1FD0-\u1FDB\u1FE0-\u1FEC\u1FF2-\u1FFC\uFB00-\uFB06]/;
const isDigit = (character: string | undefined) => character !== undefined && character >= "0" && character <= "9";
const inWord = (character: string | undefined) => character !== undefined && (isDigit(character) || LETTER.test(character));

/** Whether the word or number at this edge goes on. `at(1)` is the character next to the edge, `at(2)` the one after it. */
function goesOn(edge: string, at: (distance: number) => string | undefined, before: boolean, masked: boolean): boolean {
  if (!inWord(edge)) return false;
  const next = at(1);
  // A mask right beside it can hide the rest of the same word.
  if (masked && next !== undefined && "*[]<>#".includes(next)) return true;
  if (inWord(next)) return true;
  if (!isDigit(edge) || next === undefined) return false;
  // "4.5", "1,234" and "-4" are other numbers than their parts. A dot or comma that ends a sentence has no digit behind it.
  if ((next === "." || next === ",") && isDigit(at(2))) return before || !hasOnlyZeroCents(at);
  return before && (next === "-" || next === "\u2212") && !inWord(at(2)) && at(2) !== ")";
}

/** "129" and "129.00" are the same amount. Three zeros can be thousands. */
function hasOnlyZeroCents(at: (distance: number) => string | undefined): boolean {
  let zeros = 0;
  while (at(2 + zeros) === "0") zeros++;
  const next = at(2 + zeros);
  return zeros > 0 && zeros < 3 && !inWord(next) && !((next === "." || next === ",") && isDigit(at(3 + zeros)));
}

/** `masked` says that a mask hides part of the text. */
export function includesText(text: string, wanted: string, { ignoreCase, wholeWords, ignoreTypography }: SearchOptions = {}, masked = false): boolean {
  const prepare = (value: string) => { const plain = ignoreTypography ? plainTypography(value) : value; return ignoreCase ? foldCase(plain) : plain; };
  const inside = prepare(text), part = prepare(wanted);
  if (!wholeWords || !part) return inside.includes(part);
  for (let at = inside.indexOf(part); at >= 0; at = inside.indexOf(part, at + 1)) {
    const end = at + part.length;
    if (!goesOn(part[0], distance => inside[at - distance], true, masked) && !goesOn(part[part.length - 1], distance => inside[end + distance - 1], false, masked)) return true;
  }
  return false;
}

/** Says how the text is there after all, when only one kind of difference stands between it and a match. */
export function nearMiss(text: string, wanted: string, options: SearchOptions = {}): string {
  const found = (change: SearchOptions) => includesText(text, wanted, { ...options, ...change });
  if (!options.ignoreCase && found({ ignoreCase: true })) return " It is there with other upper or lower case letters.";
  if (!options.ignoreTypography && found({ ignoreTypography: true })) return " It is there with other quotes, dashes or spaces.";
  return options.wholeWords && found({ wholeWords: undefined }) ? " It is there only as part of a longer word or number." : "";
}
