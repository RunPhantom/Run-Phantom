/** Literal text with named slots, matched against the whole text by a state simulation that never backtracks. */
export const PATTERN_LIMITS = { MAX_CHARACTERS: 256, MAX_SLOTS: 16, MAX_TEXT_BYTES: 16 * 1024 } as const;
const SLOTS = ["number", "integer", "word", "space", "any"] as const;
export type PatternSlot = (typeof SLOTS)[number];
export type PatternPart = { text: string } | { slot: PatternSlot };
export type ParsedPattern = { ok: true; parts: PatternPart[] } | { ok: false; reason: string };
/** `steps` counts one state tried against one character. It never exceeds patternStateCount() times the characters read. */
export interface PatternMatch { result: "match" | "noMatch" | "textTooLong"; steps: number }

const encoder = new TextEncoder();

const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu, OTHER_SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
/** Sorting a long run of accents takes quadratic time. No letter of any language needs this many. */
const MANY_MARKS = /(\p{M}{16})\p{M}+/gu;
/** The text as a person sees it: one spelling for an accented letter, plain spaces, and nothing that takes no room. */
export const asSeen = (text: string): string => plainSpaces(withoutHidden(text));
/** The two halves of it. A search for whole numbers reads the spaces that were written, because some of them part thousands. */
export const withoutHidden = (text: string): string => text.replace(INVISIBLE, "").replace(MANY_MARKS, "$1").normalize("NFC");
export const plainSpaces = (text: string): string => text.replace(OTHER_SPACES, " ");
/** The same accented letter can be stored in two ways. Everything else stays as it is written. */
export const oneSpelling = (text: string): string => text.search(MANY_MARKS) < 0 ? text.normalize("NFC") : text;
/** Whether a reader would find `wanted` in the text. */
export function includesAsSeen(text: string, wanted: string): boolean {
  const seen = asSeen(wanted);
  return seen ? asSeen(text).includes(seen) : text.includes(wanted);
}

/** Folds case one character at a time. Whole-string folding turns "ß" into "ss", which would move slot boundaries. */
export function foldCase(text: string): string {
  let folded = "";
  for (const character of text) folded += foldCharacter(character);
  return folded;
}
function foldCharacter(character: string): string {
  // Its capital is "I", which would come back as "i", yet Turkish "sınır" (border) and "sinir" (nerve) are different words.
  if (character === "\u0131") return character;
  const single = (value: string, otherwise: string) => value.length === character.length ? value : otherwise;
  // Upper case first, because both forms of the Greek sigma share one capital letter.
  const upper = single(character.toUpperCase(), character);
  return single(upper.toLowerCase(), character);
}

export function parseTextPattern(source: string): ParsedPattern {
  const refuse = (reason: string): ParsedPattern => ({ ok: false, reason });
  if (!source) return refuse("A pattern needs text or a slot");
  if (source.length > PATTERN_LIMITS.MAX_CHARACTERS) return refuse(`A pattern can have at most ${PATTERN_LIMITS.MAX_CHARACTERS} characters`);
  const parts: PatternPart[] = [];
  let text = "", slots = 0;
  const endText = () => { if (text) parts.push({ text }); text = ""; };
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (character !== "{" && character !== "}") { text += character; continue; }
    if (source[index + 1] === character) { text += character; index++; continue; }
    if (character === "}") return refuse("Write }} for a closing brace");
    const end = source.indexOf("}", index);
    const slot = SLOTS.find(name => name === source.slice(index + 1, end));
    if (end < 0 || !slot) return refuse(`Use one of ${SLOTS.map(name => `{${name}}`).join(", ")}, or write {{ for an opening brace`);
    if (++slots > PATTERN_LIMITS.MAX_SLOTS) return refuse(`A pattern can have at most ${PATTERN_LIMITS.MAX_SLOTS} slots`);
    endText();
    parts.push({ slot });
    index = end;
  }
  endText();
  return { ok: true, parts };
}

/**
 * Every character above ASCII that Unicode 17 does not call a letter, mark or number, as hexadecimal ranges. A range may
 * cross unassigned characters. A fixed table and not `\p{L}`, because the browser and the daemon can carry different
 * Unicode versions and must give the same verdict.
 */
const NOT_IN_WORDS = (
  "80-a9 ab-b1 b4 b6-b8 bb bf d7 f7 2c2-2c5 2d2-2df 2e5-2eb 2ed 2ef-2ff 375 37e 384-385 387 3f6 482 55a-55f 589-58f 5be 5c0 5c3 5c6 5f3-60f 61b-61f 66a-66d 6d4 6dd-6de 6e9 6fd-6fe 700-70f "
  + "7f6-7f9 7fe-7ff 830-83e 85e 888 890-891 8e2 964-965 970 9f2-9f3 9fa-9fb 9fd a76 af0-af1 b70 bf3-bfa c77 c7f c84 d4f d79 df4 e3f e4f e5a-e5b f01-f17 f1a-f1f f34 f36 f38 f3a-f3d f85 fbe-fc5 "
  + "fc7-fda 104a-104f 109e-109f 10fb 1360-1368 1390-1399 1400 166d-166e 1680 169b-169c 16eb-16ed 1735-1736 17d4-17d6 17d8-17db 1800-180a 180e 1940-1945 19de-19ff 1a1e-1a1f 1aa0-1aa6 1aa8-1aad "
  + "1b4e-1b4f 1b5a-1b6a 1b74-1b7f 1bfc-1bff 1c3b-1c3f 1c7e-1c7f 1cc0-1cc7 1cd3 1fbd 1fbf-1fc1 1fcd-1fcf 1fdd-1fdf 1fed-1fef 1ffd-206f 207a-207e 208a-208e 20a0-20c1 2100-2101 2103-2106 2108-2109 "
  + "2114 2116-2118 211e-2123 2125 2127 2129 212e 213a-213b 2140-2144 214a-214d 214f 218a-244a 249c-24e9 2500-2775 2794-2bff 2ce5-2cea 2cf9-2cfc 2cfe-2cff 2d70 2e00-2e2e 2e30-3004 3008-3020 3030 "
  + "3036-3037 303d-303f 309b-309c 30a0 30fb 3190-3191 3196-319f 31c0-31ef 3200-321e 322a-3247 3250 3260-327f 328a-32b0 32c0-33ff 4dc0-4dff a490-a4c6 a4fe-a4ff a60d-a60f a673 a67e a6f2-a716 "
  + "a720-a721 a789-a78a a828-a82b a836-a839 a874-a877 a8ce-a8cf a8f8-a8fa a8fc a92e-a92f a95f a9c1-a9cd a9de-a9df aa5c-aa5f aa77-aa79 aade-aadf aaf0-aaf1 ab5b ab6a-ab6b abeb d800-f8ff fb29 "
  + "fbb2-fbd2 fd3e-fd4f fd90-fd91 fdc8-fdcf fdfc-fdff fe10-fe19 fe30-fe6b feff-ff0f ff1a-ff20 ff3b-ff40 ff5b-ff65 ffe0-fffd 10100-10102 10137-1013f 10179-10189 1018c-101fc 1039f 103d0 1056f "
  + "10857 10877-10878 1091f 1093f 10a50-10a58 10a7f 10ac8 10af0-10af6 10b39-10b3f 10b99-10b9c 10d6e 10d8e-10d8f 10ead 10ed0-10ed8 10f55-10f59 10f86-10f89 11047-1104d 110bb-110c1 110cd "
  + "11140-11143 11174-11175 111c5-111c8 111cd 111db 111dd-111df 11238-1123d 112a9 113d4-113d8 1144b-1144f 1145a-1145d 114c6 115c1-115d7 11641-11643 11660-1166c 116b9 1173c-1173f 1183b "
  + "11944-11946 119e2 11a3f-11a46 11a9a-11a9c 11a9e-11aa2 11b00-11b09 11be1 11c41-11c45 11c70-11c71 11ef7-11ef8 11f43-11f4f 11fd5-11fff 12470-12474 12ff1-12ff2 13430-1343f 16a6e-16a6f 16af5 "
  + "16b37-16b3f 16b44-16b45 16d6d-16d6f 16e97-16e9a 16fe2 1bc9c 1bc9f-1ccef 1ccfa-1cef0 1cf50-1d164 1d16a-1d16c 1d173-1d17a 1d183-1d184 1d18c-1d1a9 1d1ae-1d241 1d245 1d300-1d356 1d6c1 1d6db "
  + "1d6fb 1d715 1d735 1d74f 1d76f 1d789 1d7a9 1d7c3 1d800-1d9ff 1da37-1da3a 1da6d-1da74 1da76-1da83 1da85-1da8b 1e14f 1e2ff 1e5ff 1e95e-1e95f 1ecac 1ecb0 1ed2e 1eef0-1f0f5 1f10d-1fbef 1fbfa "
  + "e0001-e007f f0000-10ffff"
).split(" ").map(range => { const [first, last = first] = range.split("-"); return { first: parseInt(first, 16), last: parseInt(last, 16) }; });
function isListed(code: number): boolean {
  let low = 0, high = NOT_IN_WORDS.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1, { first, last } = NOT_IN_WORDS[middle];
    if (code < first) high = middle - 1; else if (code > last) low = middle + 1; else return true;
  }
  return false;
}
/**
 * Marks that are written inside words but are no word by themselves: hyphens, apostrophes, the soft hyphen, the Catalan
 * middle dot, the zero-width joiners of Persian and Hindi, and the word marks of Armenian, Hebrew, Tibetan, Mongolian and Japanese.
 */
const JOINERS = "-_'\u2018\u2019\u2010\u2011\u00AD\u00B7\u200C\u200D\u055A\u055B\u055C\u055E\u05BE\u05F3\u05F4\u0F0B\u0F0C\u180E\u30FB";
type Test = (character: string) => boolean;
const isDigit: Test = character => character >= "0" && character <= "9";
const isSpace: Test = character => character.trim() === "";
const isJoiner: Test = character => JOINERS.includes(character);
const isWordCore: Test = character => {
  if (isDigit(character) || character >= "a" && character <= "z" || character >= "A" && character <= "Z") return true;
  const code = character.codePointAt(0)!;
  return code >= 0x80 && !isListed(code);
};

/** Reads one character: a literal one, or any that `accepts` allows. */
interface State { accepts: string | Test; next: readonly number[] }
const END = -1;

/** Builds from the end, so `entry` is always the states that may read the next character, or END. */
function compile(parts: readonly PatternPart[], fold: boolean): { states: State[]; entry: readonly number[] } {
  const states: State[] = [];
  let entry: readonly number[] = [END];
  const add = (accepts: string | Test, next: readonly number[] = []) => states.push({ accepts, next }) - 1;
  const repeat = (accepts: Test, after: readonly number[]) => { const id = add(accepts); states[id].next = [id, ...after]; return id; };
  const digits = (after: readonly number[]): number[] => {
    // Grouped thousands are a separate path, so "1,29" is not a number.
    const third = add(isDigit), comma = add(",", [add(isDigit, [add(isDigit, [third])])]);
    states[third].next = [comma, ...after];
    const last = add(isDigit, [comma]), middle = add(isDigit, [last, comma]), first = add(isDigit, [middle, comma]);
    const unsigned = [repeat(isDigit, after), first];
    return [add("-", unsigned), ...unsigned];
  };
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index];
    if ("text" in part) {
      for (const literal of [...(fold ? foldCase(part.text) : part.text)].reverse()) entry = [add(literal, entry)];
      continue;
    }
    switch (part.slot) {
      case "any": {
        // Two in a row mean the same as one. Merging them keeps the edges per state constant.
        const following = parts[index + 1];
        if (!following || "text" in following || following.slot !== "any") entry = [repeat(() => true, entry), ...entry];
        break;
      }
      case "space": entry = [repeat(isSpace, entry)]; break;
      case "word": {
        const core = add(isWordCore, [repeat(character => isWordCore(character) || isJoiner(character), entry), ...entry]);
        entry = [repeat(isJoiner, [core]), core];
        break;
      }
      case "integer": entry = digits(entry); break;
      case "number": entry = digits([add(".", [repeat(isDigit, entry)]), ...entry]); break;
    }
  }
  return { states, entry };
}

export function patternStateCount(parts: readonly PatternPart[]): number { return compile(parts, false).states.length; }

export function matchTextPattern(parts: readonly PatternPart[], text: string, ignoreCase = false): PatternMatch {
  if (text.length > PATTERN_LIMITS.MAX_TEXT_BYTES || encoder.encode(text).byteLength > PATTERN_LIMITS.MAX_TEXT_BYTES) return { result: "textTooLong", steps: 0 };
  const { states, entry } = compile(parts, ignoreCase);
  const reachedAt = new Int32Array(states.length).fill(-1);
  let active = new Int32Array(states.length), following = new Int32Array(states.length);
  let activeCount = 0, finished = false, position = 0, steps = 0;
  for (const id of entry) if (id === END) finished = true; else active[activeCount++] = id;
  for (const original of text) {
    const character = ignoreCase ? foldCharacter(original) : original;
    let followingCount = 0;
    finished = false;
    steps += activeCount;
    for (let index = 0; index < activeCount; index++) {
      const { accepts, next } = states[active[index]];
      if (typeof accepts === "string" ? accepts !== character : !accepts(character)) continue;
      for (let edge = 0; edge < next.length; edge++) {
        const id = next[edge];
        if (id === END) finished = true;
        else if (reachedAt[id] !== position) { reachedAt[id] = position; following[followingCount++] = id; }
      }
    }
    [active, following] = [following, active];
    activeCount = followingCount;
    position++;
    if (!activeCount && !finished) return { result: "noMatch", steps };
  }
  return { result: finished ? "match" : "noMatch", steps };
}
