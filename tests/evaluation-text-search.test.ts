import { describe, expect, test } from "bun:test";
import { checkSentence, expandRule, simplifyRule } from "../app/src/components/evaluations/check-text";
import { importDatasets, planImport, readCaseFile } from "../src/evaluations/case-import";
import { caseReaders } from "../src/evaluations/case-readers";
import type { Rule, ValueTest } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { parseRule } from "../src/evaluations/validation";
import { replying } from "./helpers/evaluation-w3-a";

const rule = (check: ValueTest): Rule => parseRule({ kind: "value", from: { in: "response" }, test: check });
const judge = (check: ValueTest, reply: string) => evaluateRule(rule(check), replying(reply));
const whole = (text: string, reply: string) => judge({ is: "contains", text, wholeWords: true }, reply).status;
const plain = (text: string, reply: string) => judge({ is: "contains", text, ignoreTypography: true }, reply).status;

describe("whole words and numbers", () => {
  test("a part of a longer word or number is not found", () => {
    for (const [text, reply] of [["4", "It is 14."], ["4", "It is 41."], ["4", "It is 4.5."], ["5", "It is 4.5."], ["234", "It is 1,234."], ["1", "It is 1,234."], ["4", "It is -4 degrees."], ["4", "It is \u22124."], ["4", "(-4)"], ["no", "I do not know."], ["no", "nobody"],
      ["art", "a cart"], ["caf", "café"], ["cafe", "cafe\u0301"], ["$12", "It costs $129."], ["$12", "It costs $12.50."], ["129", "129.000 units"], ["129", "129.005"], ["да", "дата"], ["id", "user_id"], ["v1", "v12"], ["234", "1'234"], ["1", "1,234,567"], ["4", "-$4"], ["4", "$-4"], ["5", "It is .5"], ["10", "10⁶"], ["10", "10^6"], ["1", "1½"], ["4", "4k"], ["5", "$5M"], ["4", "4a7f"], ["12", "A12"], ["The answer is 4.", "The answer is 4.5"], [".5", "4.5"], ["-4", "10-4"], ...["**-4**", "*-4*", "_-4_", "`-4`", '"-4"', "|-4|", '{"answer":"-4"}', "\\boxed{-4}"].map(reply => ["4", reply]), ["$1", "It costs $1,234,567."], ["$12", "$12,345,678"], ["It is 1", "It is 1,234,567"], ["-1", "-1,234,567"], ["567 people", "1,234,567 people"], ["$1", "$1,234"],
      ["$4", "-$4"], ["5", "1e-5"], ["5", "5e-3"], ["10", "10⁻³"], ["1", "1\u202F000"], ["234", "1\u202F234 €"], ["C", "C# code"], ["C", "C++ code"]]) expect([text, reply, whole(text, reply)]).toEqual([text, reply, "fail"]);
  });
  test("the word or number itself is found", () => {
    for (const [text, reply] of [["4", "It is 4."], ["4", "4"], ["4", "14, then 4"], ["4", "2-4 days"], ["4", "order-4"], ["4", "4, 5 and 6"], ["-4", "It is -4."], ["1,234", "It is 1,234."], ["4.5", "4.5%"], ["129", "$129.00 was refunded"], ["$129", "$129.00."], ["129", "129,00 €"],
      ["no", "No, no."], ["no", "\"no\""], ["can", "can't"], ["Paris", "**Paris**"], ["New York", "in New York, today"], ["(ok)", "all(ok)now"], ["C++", "C++20"], ["да", "да, конечно"], ["Paris", "It is _Paris_."], ["Paris", "__Paris__"], ["42", "is __42__."], ["42", "`42` ~~42~~"], ["4", "4kg"], ["30", "30ms"], ["4%", "3%-4%"], ["2", "[1,2,3]"], ["3", "1,2,3"], ["4", "[4,5]"], ["42", "is…42"], ["42", "Hmm...42"], ["129", "129.00USD"], ["129", "129,00EUR"], ["4", "4.0kg"], ["The answer is 4.", "The answer is 4.0"], ["1920", "1920x1080"], ["Paris", "***Paris***"], ["42", "***Answer: 42***"], ["42", "**Answer**-42"], ["4", "Vitamin C, 4 pills"], ["C", "Vitamin C."], ["Paris", "**Paris** for [EMAIL]"], ["Paris", "**Paris**, card ****"]]) expect([text, reply, whole(text, reply)]).toEqual([text, reply, "pass"]);
  });
  test("scripts that write no space between words are searched as text", () => {
    for (const [text, reply] of [["東京", "東京です"], ["서울", "서울은 큽니다"], ["ไทย", "ประเทศไทยครับ"], ["القاهرة", "والقاهرة"], ["4", "4個あります"]]) expect([text, whole(text, reply)]).toEqual([text, "pass"]);
  });
  test("a mask beside a word can hide the rest of it", () => {
    for (const reply of ["Card 12****", "Card 12••••", "Card 12████", "Card 12(redacted)", "Card 12{REDACTED}", "Card 12<masked>", "Total 12.****", "****12"]) {
      expect([reply, whole("12", reply)]).toEqual([reply, "inconclusive"]);
      expect([reply, judge({ is: "notContains", text: "12", wholeWords: true }, reply).status]).toEqual([reply, "inconclusive"]);
    }
    expect(whole("12", "Order 12, card ****")).toBe("pass");
    expect(judge({ is: "notContains", text: "12", wholeWords: true }, "Card 12****").status).toBe("inconclusive");
    expect(judge({ is: "notContains", text: "12", wholeWords: true }, "Order 12, card ****").status).toBe("fail");
  });
  test("a comma that can part one number or two decides nothing", () => {
    for (const [text, reply] of [["4", "4,5 kg"], ["5", "4,5 kg"]]) {
      expect(judge({ is: "contains", text, wholeWords: true }, reply)).toMatchObject({ status: "inconclusive", reason: "Response: The text is there, but it is unclear whether it stands there as a whole word or number." });
      expect(judge({ is: "notContains", text, wholeWords: true }, reply).status).toBe("inconclusive");
    }
    expect(whole("4", "4,5 or 4")).toBe("pass");
    expect(judge({ is: "containsAny", texts: ["4", "kg"], wholeWords: true }, "4,5 kg").status).toBe("pass");
    expect(judge({ is: "containsAny", texts: ["4", "lb"], wholeWords: true }, "4,5 kg").status).toBe("inconclusive");
  });
  test("letter case never changes what a number is", () => {
    for (const reply of ["$5M", "$5B", "5K"]) for (const ignoreCase of [{}, { ignoreCase: true as const }]) {
      expect(judge({ is: "contains", text: "5", wholeWords: true, ...ignoreCase }, reply)).toMatchObject({ status: "fail", reason: "Response: The text does not contain the expected text. It is there only as part of a longer word or number." });
    }
    expect(whole("200", "[100,200]")).toBe("inconclusive");
  });
  test("applies to every wanted text and to what must not be said", () => {
    expect(judge({ is: "containsAny", texts: ["4", "four"], wholeWords: true }, "14").status).toBe("fail");
    expect(judge({ is: "containsAny", texts: ["4", "four"], wholeWords: true }, "four").status).toBe("pass");
    expect(judge({ is: "notContains", text: "ass", wholeWords: true }, "I can assist").status).toBe("pass");
  });
});

describe("typography", () => {
  test("quotes, dashes, spaces and accents that look the same are the same", () => {
    for (const [text, reply] of [["can't", "I can\u2019t do it"], ['"ok"', "He said \u201Cok\u201D"], ["10 USD", "10\u202FUSD"], ["10 USD", "10\u00A0USD"], ["well-known", "well\u2011known"], ["2024-2025", "2024\u20132025"], ["café", "cafe\u0301"], ["wait...", "wait\u2026"], ["shipping", "ship\u00ADping"], ["a\nb", "a\r\nb"], ["can\u2019t", "can't"], ['"Paris"', "\u201EParis\u201C"], ["Total - 4", "Total \u2014 4"], ["\u20144 days", "Wait\u20144 days"], ["が", "か\u3099"], ["한", "\u1112\u1161\u11AB"]]) {
      expect([text, plain(text, reply)]).toEqual([text, "pass"]);
    }
  });
  test("other words stay other words", () => {
    for (const [text, reply] of [["cafe", "café"], ["cant", "can\u2019t"], ["10USD", "10\u00A0USD"], ["1/2", "½"], ["x2", "x²"], ["file", "ﬁle"]]) expect([text, plain(text, reply)]).toEqual([text, "fail"]);
  });
  test("both ends of a reply, and together with whole words", () => {
    expect(judge({ is: "startsWith", text: "I can't", ignoreTypography: true }, "I can\u2019t").status).toBe("pass");
    expect(judge({ is: "endsWith", text: "10 USD", ignoreTypography: true }, "is 10\u202FUSD").status).toBe("pass");
    expect(judge({ is: "contains", text: "10 USD", ignoreTypography: true, wholeWords: true }, "is 110\u202FUSD").status).toBe("fail");
  });
  test("a long dash before a number is no minus", () => {
    for (const reply of ["**Answer**\u201442", "\u201CAnswer\u201D\u201442", "Answer \u201442", "\u201442", "Answer\u201442"]) expect([reply, judge({ is: "contains", text: "42", ignoreTypography: true, wholeWords: true }, reply).status]).toEqual([reply, "pass"]);
  });
  test("long runs of accents and many wanted texts stay cheap", () => {
    const started = performance.now(), texts = Array.from({ length: 20 }, (_, index) => `w${index}`);
    for (const reply of ["e" + "\u0301\u0323".repeat(4000), "a".repeat(16000), "1,".repeat(8000), "([".repeat(8000)]) {
      judge({ is: "containsAny", texts, ignoreTypography: true, wholeWords: true }, reply);
      for (const text of ["a", "1", "e", "zz"]) { judge({ is: "contains", text, ignoreTypography: true, wholeWords: true }, reply); judge({ is: "contains", text }, reply); }
    }
    expect(performance.now() - started).toBeLessThan(1500);
  });
  test("text without a visible character is refused, because every reply would hold it", () => {
    expect(() => rule({ is: "contains", text: "\u200B", ignoreTypography: true })).toThrow("no visible characters");
  });
});

describe("whole words in a text that is compared the way it looks", () => {
  test("a hidden character or a stored accent changes no word", () => {
    for (const [text, reply] of [["Anna Smith", "Hi Anna\u00A0Smi\u200Bth."], ["caf\u00e9", "the cafe\u0301 is open"], ["10 USD", "It is 10\u202FUSD."]]) expect([text, whole(text, reply), judge({ is: "notContains", text, wholeWords: true }, reply).status]).toEqual([text, "pass", "fail"]);
    for (const [text, reply] of [["cafe", "cafe\u0301"], ["refund", "refund\u00aded"]]) expect([text, whole(text, reply)]).toEqual([text, "fail"]);
  });
  test("a special space that parts thousands still makes one number", () => {
    for (const space of ["\u202F", "\u00A0", "\u2009"]) expect([whole("12", `12${space}000 EUR`), whole("000", `12${space}000 EUR`), whole("12 000", `12${space}000 EUR`)]).toEqual(["fail", "fail", "pass"]);
  });
  test("the start and the end are read the same way", () => {
    expect([judge({ is: "startsWith", text: "Anna Smith" }, "Anna\u00A0Smith called").status, judge({ is: "endsWith", text: "can't", ignoreTypography: true }, "No, I can\u2019t\u200B").status]).toEqual(["pass", "pass"]);
  });
  test("a character that nobody sees can be looked for with every option", () => {
    expect([judge({ is: "notContains", text: "\u200B", wholeWords: true }, "plain").status, judge({ is: "notContains", text: "\u200B", wholeWords: true }, "pl\u200Bain").status]).toEqual(["pass", "fail"]);
  });
});

describe("a failure says what stood in the way", () => {
  const old = (operation: "contains" | "notContains" | "equals", value: string, reply: string) => evaluateRule({ kind: "output", operation, value }, replying(reply));
  test("for saved checks and new ones, without a change of the verdict", () => {
    expect(old("contains", "Paris", "PARIS")).toMatchObject({ status: "fail", reason: "The response does not contain the expected text. It is there with other upper or lower case letters." });
    expect(old("contains", "can't", "I can\u2019t")).toMatchObject({ status: "fail", reason: "The response does not contain the expected text. It is there with characters that look alike, such as other quotes or dashes." });
    expect(old("notContains", "can't", "I can\u2019t")).toMatchObject({ status: "pass", reason: "The response does not contain the unwanted text. It is there with characters that look alike, such as other quotes or dashes." });
    expect(old("contains", "Paris", "Rome").reason).toBe("The response does not contain the expected text.");
    expect(old("contains", "4", "14").status).toBe("pass");
    expect(old("equals", "Paris", "Paris\n")).toMatchObject({ status: "fail", reason: "The response is not the expected text. Only spaces or line breaks at its start or end differ." });
    expect(judge({ is: "contains", text: "4", wholeWords: true }, "14").reason).toBe("Response: The text does not contain the expected text. It is there only as part of a longer word or number.");
  });
});

describe("saving, editing and importing", () => {
  test("options are kept, and only where they mean something", () => {
    const check: ValueTest = { is: "contains", text: "4", ignoreCase: true, wholeWords: true, ignoreTypography: true };
    expect(rule(check)).toEqual({ kind: "value", from: { in: "response" }, test: check });
    expect(simplifyRule(rule({ is: "contains", text: "4", wholeWords: true }))).toEqual(rule({ is: "contains", text: "4", wholeWords: true }));
    expect(simplifyRule(rule({ is: "contains", text: "4", ignoreTypography: true }))).toEqual(rule({ is: "contains", text: "4", ignoreTypography: true }));
    expect(simplifyRule(expandRule({ kind: "output", operation: "contains", value: "4" }))).toEqual({ kind: "output", operation: "contains", value: "4" });
    expect(checkSentence(rule(check))).toBe('Response contains "4", as whole words, ignoring case, ignoring quote and dash styles');
    for (const wrong of [{ is: "startsWith", text: "a", wholeWords: true }, { is: "contains", text: "a", wholeWords: false }, { is: "pattern", pattern: "a", wholeWords: true }]) expect(() => rule(wrong as unknown as ValueTest)).toThrow();
  });
  test("an imported answer of 4 fails on 14 and passes on 4", () => {
    const { ready } = planImport(readCaseFile("input,expected\n2+2?,4\nMay I?,\"You can't\"\n", "csv"), { input: "input", expectedAnswer: "expected" }, { containsExpectedAnswer: true, rules: [] }, caseReaders);
    const [sum, refusal] = ready.map(item => item.case.rules[0]);
    expect(evaluateRule(sum, replying("The answer is 14.")).status).toBe("fail");
    expect(evaluateRule(sum, replying("The answer is 4.")).status).toBe("pass");
    expect(evaluateRule(refusal, replying("You can\u2019t.")).status).toBe("pass");
    expect(importDatasets("Sums", ready.map(item => item.case), caseReaders)).toHaveLength(1);
  });
});
