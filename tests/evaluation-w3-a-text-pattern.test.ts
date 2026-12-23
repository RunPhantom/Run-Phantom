import { describe, expect, test } from "bun:test";
import { PATTERN_LIMITS, foldCase, matchTextPattern, parseTextPattern, patternStateCount, type PatternPart } from "../src/evaluations/text-pattern";
import { randomFrom } from "./helpers/evaluation-w3-a";

function parts(source: string): PatternPart[] {
  const parsed = parseTextPattern(source);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.parts;
}
const matches = (source: string, text: string, ignoreCase = false) => matchTextPattern(parts(source), text, ignoreCase).result === "match";
const refusal = (source: string) => { const parsed = parseTextPattern(source); return parsed.ok ? null : parsed.reason; };

describe("pattern syntax", () => {
  test("splits literal text and named slots", () => {
    expect(parts("Refunded ${number} to {word}.")).toEqual([{ text: "Refunded $" }, { slot: "number" }, { text: " to " }, { slot: "word" }, { text: "." }]);
  });
  test("doubled braces are literal braces, read from left to right", () => {
    expect(parts("{{number}}")).toEqual([{ text: "{number}" }]);
    expect(parts("{{{number}}}")).toEqual([{ text: "{" }, { slot: "number" }, { text: "}" }]);
    expect(matches("{{\"ok\":{word}}}", '{"ok":true}')).toBe(true);
  });
  test("a single brace or an unknown slot is refused with a reason", () => {
    for (const source of ["{", "}", "a { b", "a } b", "{number", "number}", "{}", "{Number}", "{ number }", "{digits}", "{any"]) {
      expect(refusal(source)).toBeString();
    }
    expect(refusal("{digits}")).toContain("{integer}");
    expect(refusal("a } b")).toContain("}}");
  });
  test("256 characters are accepted and 257 are refused", () => {
    expect(PATTERN_LIMITS.MAX_CHARACTERS).toBe(256);
    expect(refusal("a".repeat(255))).toBeNull();
    expect(refusal("a".repeat(256))).toBeNull();
    expect(refusal("a".repeat(257))).toContain("256");
    expect(refusal("")).toBeString();
  });
  test("16 slots are accepted and 17 are refused", () => {
    expect(PATTERN_LIMITS.MAX_SLOTS).toBe(16);
    for (const count of [15, 16]) expect(refusal("{word} ".repeat(count))).toBeNull();
    expect(refusal("{word} ".repeat(17))).toContain("16");
  });
});

describe("matching", () => {
  test("the whole text must match", () => {
    expect(matches("refunded", "refunded")).toBe(true);
    for (const text of ["refunded.", " refunded", "not refunded", "refunde", ""]) expect(matches("refunded", text)).toBe(false);
    expect(matches("{any}refunded{any}", "I refunded it")).toBe(true);
  });
  test("numbers include signs, decimals and grouped thousands, and nothing else", () => {
    for (const text of ["0", "129", "-129", "129.00", "1,299", "1,299.50", "-12,345,678.9", "12345"]) expect(matches("{number}", text)).toBe(true);
    for (const text of ["", "-", ".5", "5.", "1.2.3", "1,29", "1,2345", ",129", "12,34,567", "1234,567", "1e3", "١٢", "NaN", "129 ", "+1"]) expect(matches("{number}", text)).toBe(false);
  });
  test("integers have no decimal part", () => {
    for (const text of ["0", "42", "-42", "6,310"]) expect(matches("{integer} tokens", `${text} tokens`)).toBe(true);
    for (const text of ["4.2", "42.0", "6,31", ""]) expect(matches("{integer} tokens", `${text} tokens`)).toBe(false);
  });
  test("a word needs a letter or digit, so an unfilled placeholder does not pass", () => {
    for (const text of ["ord_4471", "ORD-12", "don't", "José", "東京", "Привет", "9", "مرحبا", "नमस्ते", "e\u0301"]) expect(matches("Order {word} done", `Order ${text} done`)).toBe(true);
    for (const text of ["", " ", "-", "--", "_", "'", "{{name}}", "${name}", "<name>", "a b", "—", "…", "“ok”", "🙂", "a.b", "a,b", "\u00a0", "！", "、"]) {
      expect(matches("Order {word} done", `Order ${text} done`)).toBe(false);
    }
  });
  test("marks that are written inside words do not break them", () => {
    const words = ["می\u200Cخواهم", "نمی\u200Cشود", "क्\u200Dया", "ക്\u200Dഷ", "follow\u2011up", "follow\u2010up", "Donau\u00ADdampf", "O\u2018zbekiston", "col·lecció", "צה״ל", "ג׳ירפה", "בית־ספר", "ի՞նչ", "བཀྲ་ཤིས", "ジョン・スミス"];
    for (const text of words) expect([text, matches("{word}", text), matches("a {word}, b", `a ${text}, b`)]).toEqual([text, true, true]);
    for (const mark of ["\u200C", "\u200D", "\u2011", "\u00AD", "·", "״", "־", "՞", "་", "・", "\u200C\u200D"]) expect([mark, matches("{word}", mark)]).toEqual([mark, false]);
    for (const emoji of ["👩\u200D💻", "a\u200D💻", "🇮🇳"]) expect(matches("{word}", emoji)).toBe(false);
  });
  test("units and formulas count as words", () => {
    for (const text of ["m²", "CO₂", "H₂O", "½", "Ⅳ", "1ª"]) expect([text, matches("{word}", text)]).toEqual([text, true]);
  });
  test("sentence marks and currency signs of any script are not words", () => {
    for (const mark of [..."។៕៖៘៛።፣፤፥፦፧፨፡฿๏๚๛।॥۔؟،؛։՝؞჻၊။᠃᠂။༎༑꓿꧉꧊꘎꘏꛳⸮؋৳₹₨¢£¥€§¶†‡•©®™°±×÷«»¡¿"]) {
      expect([mark, matches("{word}", mark), matches("{word}", `a${mark}b`)]).toEqual([mark, false, false]);
    }
  });
  test("a single character is a word exactly when Unicode calls it a letter, mark or number", () => {
    // If a new Bun version brings a new Unicode version, add its new marks to NOT_IN_WORDS.
    const word = /[\p{L}\p{M}\p{N}]/u, unassigned = /\p{Cn}/u, slot = parts("{word}"), wrong: string[] = [];
    let checked = 0;
    for (let code = 0; code <= 0x1FFFF; code++) {
      const character = String.fromCodePoint(code);
      if (unassigned.test(character)) continue;
      checked++;
      if ((matchTextPattern(slot, character).result === "match") !== word.test(character)) wrong.push(code.toString(16));
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(60_000);
  });
  test("space is one or more whitespace characters and any may be empty", () => {
    for (const gap of [" ", "\n", "\t  \n", "\u00a0"]) expect(matches("a{space}b", `a${gap}b`)).toBe(true);
    expect(matches("a{space}b", "ab")).toBe(false);
    for (const text of ["ab", "a b", "a\nline\nb", "a🙂b"]) expect(matches("a{any}b", text)).toBe(true);
    expect(matches("{any}", "")).toBe(true);
  });
  test("ignoring case never changes length, so İ and ß stay single characters", () => {
    expect(matches("Refunded {number}", "REFUNDED 5")).toBe(false);
    expect(matches("Refunded {number}", "REFUNDED 5", true)).toBe(true);
    expect(matches("ΣΟΦΟΣ", "σοφος", true)).toBe(true);
    expect(matches("ΣΟΦΟΣ", "σοφος".replace(/σ$/, "ς"), true)).toBe(true);
    for (const text of ["straße", "İstanbul", "ﬁne", "🙂ß"]) expect([...foldCase(text)].length).toBe([...text].length);
    expect(matches("strasse", "straße", true)).toBe(false);
  });
  test("literal symbols that are special in regular expressions have no special meaning", () => {
    expect(matches("a.c*(d)[e]\\w^$|+?", "a.c*(d)[e]\\w^$|+?")).toBe(true);
    expect(matches("a.c", "abc")).toBe(false);
  });
  test("agrees with a backtracking reference on short random texts", () => {
    const pick = randomFrom(4471);
    const pieces = ["a", "1", ",", ".", " ", "-", "{any}", "{number}", "{integer}", "{word}", "{space}"];
    const source = { any: "[\\s\\S]*", number: "-?(?:\\d+|\\d{1,3}(?:,\\d{3})+)(?:\\.\\d+)?", integer: "-?(?:\\d+|\\d{1,3}(?:,\\d{3})+)", word: "[-_']*[a-z0-9][-_'a-z0-9]*", space: "\\s+" };
    let matched = 0;
    for (let round = 0; round < 8000; round++) {
      const pattern = Array.from({ length: 1 + pick(5) }, () => pieces[pick(pieces.length)]).join("");
      const text = Array.from({ length: pick(8) }, () => "a1,. -"[pick(6)]).join("");
      const reference = new RegExp("^(?:" + parts(pattern).map(part => "slot" in part ? source[part.slot] : part.text.replace(/[.-]/g, "\\$&")).join("") + ")$").test(text);
      expect([pattern, text, matches(pattern, text)]).toEqual([pattern, text, reference]);
      if (reference) matched++;
    }
    expect(matched).toBeGreaterThan(200);
  });
});

describe("bounded work", () => {
  const longest = "a".repeat(PATTERN_LIMITS.MAX_TEXT_BYTES);
  test("16 KiB is read and one byte more is not decided", () => {
    for (const length of [PATTERN_LIMITS.MAX_TEXT_BYTES - 1, PATTERN_LIMITS.MAX_TEXT_BYTES]) {
      expect(matchTextPattern(parts("{any}"), "a".repeat(length)).result).toBe("match");
    }
    expect(matchTextPattern(parts("{any}"), longest + "a")).toEqual({ result: "textTooLong", steps: 0 });
    expect(matchTextPattern(parts("{any}"), "é".repeat(PATTERN_LIMITS.MAX_TEXT_BYTES / 2 + 1)).result).toBe("textTooLong");
  });
  test("steps stay within states times characters for the patterns that make backtracking explode", () => {
    const worst = ["{any}".repeat(16), "{any}a".repeat(16) + "b", "{any}{word}".repeat(8) + "!", "{word}{word}".repeat(8) + "!", "{any}{number}".repeat(8) + "a".repeat(120) + "!", "a".repeat(255) + "b"];
    for (const source of worst) {
      const pattern = parts(source), states = patternStateCount(pattern);
      expect(states).toBeGreaterThan(0);
      expect(states).toBeLessThanOrEqual(320);
      for (const text of [longest, "1".repeat(longest.length), "1,111".repeat(3276)]) {
        const { result, steps } = matchTextPattern(pattern, text);
        expect(result).not.toBe("textTooLong");
        expect(steps).toBeLessThanOrEqual(states * text.length);
        expect(steps).toBeLessThanOrEqual(5_250_000);
      }
    }
  });
  test("doubling the text at most doubles the steps", () => {
    const pattern = parts("{any}a".repeat(16) + "!");
    const half = matchTextPattern(pattern, "a".repeat(4096)).steps, full = matchTextPattern(pattern, "a".repeat(8192)).steps;
    expect(half).toBeGreaterThan(4096);
    expect(full).toBeLessThanOrEqual(half * 2 + 1000);
  });
});

test("two characters fold together exactly when an ignore-case regular expression with Unicode rules says so", () => {
  const groups = new Map<string, string[]>();
  for (let point = 0; point <= 0x1ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const character = String.fromCodePoint(point), folded = foldCase(character);
    if (folded !== character) groups.set(folded, [...groups.get(folded) ?? [folded], character]);
  }
  const wrong: string[] = [];
  for (const [folded, members] of groups) for (const member of members) {
    if (!new RegExp(`^${member.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`, "iu").test(folded)) wrong.push(`${member} and ${folded}`);
  }
  expect(wrong).toEqual([]);
});
