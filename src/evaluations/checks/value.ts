import { EVALUATION_LIMITS as L, type CheckModule, type ValueRule, type ValueTest } from "../protocol";
import { array, boundedText, expectation, fields, number, object } from "../validation-primitives";
import { asSeen, matchTextPattern, oneSpelling, parseTextPattern, PATTERN_LIMITS } from "../text-pattern";
import { forbidsText } from "./absent-text";
import { compareExact, exactNumber } from "./exact-number";
import { firstDifference } from "./json-difference";
import { JSON_SOURCE_SCHEMAS, judgeSource, parseSource, sourceLabel, typeWord, type Judgement } from "./json-source";
import { holdsMask } from "./masks";
import { comparable, nearMiss, plainTypography, searchInside, type Found, type SearchOptions } from "./text-search";
import { similarity, wordsOf } from "./text-similarity";
import { boundsLabel, oneOf, parseFlag, plural, refuse, shown } from "./parsing";

export const VALUE_LIMITS = { MAX_CHOICES: 20 } as const;
const JSON_TYPES = ["string", "number", "integer", "boolean", "null", "array", "object"] as const;

function finite(value: unknown, label: string): number {
  return typeof value === "number" && Number.isFinite(value) ? value : refuse(`${label} must be a finite number`);
}
/** Same limits and credential scan as today's expected values. */
function expected<T>(value: T): T { expectation(value); return value; }

/** Text that holds nothing but invisible characters would be found in every reply. */
function searchable(text: string, { ignoreTypography }: SearchOptions): string {
  return ignoreTypography && !plainTypography(text).trim() ? refuse("This text has no visible characters") : text;
}

function parseTest(value: unknown): ValueTest {
  const test = object(value, "test");
  const allow = (...names: string[]) => fields(test, ["is", ...names], "test");
  const ignoreCase = () => parseFlag(test, "ignoreCase") ? { ignoreCase: true as const } : {};
  const search = (): SearchOptions => ({ ...ignoreCase(), ...(parseFlag(test, "wholeWords") ? { wholeWords: true } : {}), ...(parseFlag(test, "ignoreTypography") ? { ignoreTypography: true } : {}) });
  const text = () => expected(boundedText(test.text, "text", L.MAX_EXPECTED));
  switch (test.is) {
    case "equals":
      allow("value");
      if (!Object.hasOwn(test, "value")) return refuse("equals needs a value");
      return { is: "equals", value: expected(test.value) };
    case "oneOf": allow("values"); return { is: "oneOf", values: expected(array(test.values, "values", VALUE_LIMITS.MAX_CHOICES, 1)) };
    case "contains": case "notContains":
      allow("text", "ignoreCase", "wholeWords", "ignoreTypography");
      return { is: test.is, text: searchable(text(), search()), ...search() };
    case "startsWith": case "endsWith":
      allow("text", "ignoreCase", "ignoreTypography");
      return { is: test.is, text: searchable(text(), search()), ...search() };
    case "containsAny":
      allow("texts", "ignoreCase", "wholeWords", "ignoreTypography");
      return { is: "containsAny", texts: expected(array(test.texts, "texts", VALUE_LIMITS.MAX_CHOICES, 1).map(item => searchable(boundedText(item, "text", L.MAX_EXPECTED), search()))), ...search() };
    case "pattern": {
      allow("pattern", "ignoreCase");
      const pattern = expected(boundedText(test.pattern, "pattern", PATTERN_LIMITS.MAX_CHARACTERS)), parsed = parseTextPattern(pattern);
      if (!parsed.ok) return refuse(parsed.reason);
      if (parsed.parts.every(part => "slot" in part && part.slot === "any")) return refuse("This pattern matches any text, so it could never fail");
      return { is: "pattern", pattern, ...ignoreCase() };
    }
    case "similar": {
      allow("text", "min");
      const wanted = text(), min = finite(test.min, "min");
      if (!wordsOf(wanted).length) return refuse("This text has no words to compare");
      return min >= 1 && min <= 100 ? { is: "similar", text: wanted, min } : refuse("min must be a percentage from 1 to 100");
    }
    case "atLeast": case "atMost": allow("number"); return { is: test.is, number: finite(test.number, "number") };
    case "between": {
      allow("min", "max");
      const min = finite(test.min, "min"), max = finite(test.max, "max");
      return min <= max ? { is: "between", min, max } : refuse("min cannot be above max");
    }
    case "length": {
      allow("min", "max");
      const min = Object.hasOwn(test, "min") ? { min: number(test.min, "min", true) } : {}, max = Object.hasOwn(test, "max") ? { max: number(test.max, "max", true) } : {};
      const bounds: { min?: number; max?: number } = { ...min, ...max };
      if (bounds.max === undefined && !bounds.min) return refuse(bounds.min === 0 ? "A minimum of 0 accepts every length" : "length needs a minimum or a maximum");
      if (bounds.min !== undefined && bounds.max !== undefined && bounds.min > bounds.max) return refuse("min cannot be above max");
      return { is: "length", ...bounds };
    }
    case "type": allow("type"); return { is: "type", type: oneOf(test.type, JSON_TYPES, "type") };
    case "exists": allow(); return { is: "exists" };
    default: return refuse("This test is not supported");
  }
}

function parse(value: Record<string, unknown>): ValueRule {
  fields(value, ["kind", "from", "test"], "value rule");
  const from = parseSource(value.from, true), test = parseTest(value.test);
  if (from.in === "response") {
    if (test.is === "atLeast" || test.is === "atMost" || test.is === "between") return refuse("A response is text. Find a number in it with a pattern, for example {any}{number}{any}");
    if (test.is === "type") return refuse("A response is always text. Read a JSON field to check its type");
  }
  if (test.is === "notContains" && "calls" in from && from.calls !== "every") return refuse('"Does not contain" must cover every call to the tool');
  return { kind: "value", from, test };
}

const pass: Judgement = { status: "pass", reason: "The value meets this check." };
const fail = (reason: string): Judgement => ({ status: "fail", reason });

function judgeFound(found: Found, there: Judgement, absent: () => Judgement): Judgement {
  return found === "yes" ? there : found === "no" ? absent() : { status: "inconclusive", reason: "The text is there, but it is unclear whether it stands there as a whole word or number." };
}
function judgeText(test: Extract<ValueTest, { ignoreCase?: true }>, value: string): Judgement {
  const find = searchInside(value, test as SearchOptions), stands = (how: "startsWith" | "endsWith", wanted: string) => { const [text, part] = comparable(value, wanted, test as SearchOptions); return text[how](part); };
  switch (test.is) {
    case "contains": return judgeFound(find(test.text), pass, () => fail(`The text does not contain the expected text.${nearMiss(value, test.text, test)}`));
    case "notContains": return judgeFound(find(test.text), fail("The text contains something it must not."), () => ({ ...pass, reason: `${pass.reason}${nearMiss(value, test.text, test)}` }));
    case "startsWith": return stands("startsWith", test.text) ? pass : fail("The text does not start as expected.");
    case "endsWith": return stands("endsWith", test.text) ? pass : fail("The text does not end as expected.");
    case "containsAny": {
      const found = test.texts.map(find);
      return judgeFound(found.includes("yes") ? "yes" : found.includes("unclear") ? "unclear" : "no", pass, () => fail("The text contains none of the expected texts."));
    }
    case "pattern": {
      const pattern = parseTextPattern(test.pattern);
      if (!pattern.ok) return { status: "inconclusive", reason: "The saved pattern is not valid." };
      const parts = pattern.parts.map(part => "text" in part ? { text: asSeen(part.text) } : part), hidden = parts.some(part => "text" in part && !part.text);
      const { result } = hidden ? matchTextPattern(pattern.parts, value, test.ignoreCase) : matchTextPattern(parts, asSeen(value), test.ignoreCase);
      return result === "match" ? pass : result === "noMatch" ? fail("The text does not match the pattern.") : { status: "inconclusive", reason: "The text is longer than a pattern can read." };
    }
  }
}
function judgeNumber(test: Extract<ValueTest, { is: "atLeast" | "atMost" | "between" }>, value: number): Judgement {
  const against = (limit: number) => compareExact(exactNumber(value), exactNumber(limit));
  const min = test.is === "atLeast" ? test.number : test.is === "between" ? test.min : undefined, max = test.is === "atMost" ? test.number : test.is === "between" ? test.max : undefined;
  if (min !== undefined && against(min) < 0) return fail(`The value is below the minimum of ${min}.`);
  return max !== undefined && against(max) > 0 ? fail(`The value is above the maximum of ${max}.`) : pass;
}
function judgeLength(test: Extract<ValueTest, { is: "length" }>, value: unknown): Judgement {
  if (typeof value !== "string" && !Array.isArray(value)) return fail(`The value is ${typeWord(value)}, not text or a list.`);
  const length = [...value].length, has = typeof value === "string" ? `The text has ${plural(length, "character")}.` : `The list has ${plural(length, "entry", "entries")}.`;
  if (test.min !== undefined && length < test.min) return fail(`${has} The minimum is ${test.min}.`);
  return test.max !== undefined && length > test.max ? fail(`${has} The maximum is ${test.max}.`) : pass;
}

function judgeSimilar(test: Extract<ValueTest, { is: "similar" }>, value: string): Judgement {
  const share = similarity(value, test.text);
  if (share === null) return { status: "inconclusive", reason: "The texts are too long to compare." };
  // Rounded down, so that the shown number never reaches a minimum that was missed.
  const reason = `The texts are ${Math.floor(share)}% alike. The minimum is ${test.min}%.`;
  return share >= test.min ? { status: "pass", reason } : fail(reason);
}

const spelled = (value: unknown) => typeof value === "string" ? oneSpelling(value) : value;

/** A mask can hide the text that decides. Only text that is plainly there decides on its own. */
function judge(test: ValueTest, value: unknown, fromResponse: boolean): Judgement {
  const judged = judgeVisible(test, value, fromResponse);
  if (test.is === "exists" || test.is === "type" || !holdsMask(value)) return judged;
  if (typeof value !== "string" && test.is === "length") return judged;
  if (judged.status === "inconclusive") return judged;
  if ((test.is === "contains" || test.is === "containsAny") && judged.status === "pass" || test.is === "notContains" && judged.status === "fail") return judged;
  return { status: "inconclusive", reason: "Part of the value was masked." };
}
function judgeVisible(test: ValueTest, value: unknown, fromResponse: boolean): Judgement {
  switch (test.is) {
    case "equals": {
      const difference = firstDifference(spelled(value), spelled(test.value), "exact");
      if (!difference) return pass;
      const [got, want] = [typeWord(difference.actual), typeWord(difference.expected)], at = difference.path === "" ? "The value" : `The value at ${shown(difference.path)}`;
      if (difference.problem === "missing") return fail(`${at} is missing.`);
      if (difference.problem === "unexpected") return fail(`${at} has a field that was not expected.`);
      return fail(got === want ? `${at} is not the expected value.` : `${at} is ${got}, not ${want}.`);
    }
    case "oneOf": { const given = spelled(value); return test.values.some(item => firstDifference(given, spelled(item), "exact") === null) ? pass : fail("The value is not one of the expected values."); }
    case "atLeast": case "atMost": case "between": return typeof value === "number" ? judgeNumber(test, value) : fail(`The value is ${typeWord(value)}, not a number.`);
    case "length": return judgeLength(test, value);
    case "type": {
      const matches = test.type === "integer" ? Number.isInteger(value) : test.type === (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
      return matches ? pass : fail(`The value is ${test.type === "integer" && typeof value === "number" ? "not a whole number" : typeWord(value)}.`);
    }
    // A blank reply was captured, but it answers nothing.
    case "exists": return fromResponse && typeof value === "string" && !value.trim() ? fail("The response is empty.") : pass;
    case "similar": return typeof value === "string" ? judgeSimilar(test, value) : fail(`The value is ${typeWord(value)}, not text.`);
    default: return typeof value === "string" ? judgeText(test, value) : fail(`The value is ${typeWord(value)}, not text.`);
  }
}

/** What the app shows beside the captured value. */
function expectedValue(test: ValueTest): unknown {
  switch (test.is) {
    case "equals": return test.value;
    case "oneOf": return test.values;
    case "containsAny": return test.texts;
    case "pattern": return test.pattern;
    case "atLeast": case "atMost": return test.number;
    case "between": case "length": { const { is: _is, ...bounds } = test; return bounds; }
    case "type": return test.type;
    case "exists": return "any value";
    default: return test.text;
  }
}
function testLabel(test: ValueTest): string {
  const quoted = (value: unknown) => JSON.stringify(value), noCase = [["wholeWords", ", as whole words"], ["ignoreCase", ", ignoring case"], ["ignoreTypography", ", ignoring quote and dash styles"]].map(([name, words]) => name in test && test[name as keyof ValueTest] ? words : "").join("");
  switch (test.is) {
    case "equals": return `is ${quoted(test.value)}`;
    case "oneOf": return `is one of ${test.values.map(quoted).join(", ")}`;
    case "contains": return `contains ${quoted(test.text)}${noCase}`;
    case "notContains": return `does not contain ${quoted(test.text)}${noCase}`;
    case "startsWith": return `starts with ${quoted(test.text)}${noCase}`;
    case "endsWith": return `ends with ${quoted(test.text)}${noCase}`;
    case "containsAny": return `contains any of ${test.texts.map(quoted).join(", ")}${noCase}`;
    case "pattern": return `matches the pattern ${quoted(test.pattern)}${noCase}`;
    case "similar": return `is at least ${test.min}% like ${quoted(test.text)}`;
    case "atLeast": return `is at least ${test.number}`;
    case "atMost": return `is at most ${test.number}`;
    case "between": return `is between ${test.min} and ${test.max}`;
    case "length": return `has a length of ${boundsLabel(test)}`;
    case "type": return `is ${{ string: "text", number: "a number", integer: "a whole number", boolean: "true or false", null: "null", array: "a list", object: "an object" }[test.type]}`;
    case "exists": return "exists";
  }
}

const text = { type: "string", minLength: 1, maxLength: L.MAX_EXPECTED }, whole = { type: "integer", minimum: 0 }, ignoreCase = { const: true };
const wholeWords = { const: true, description: '"4" is not found in "14" or "4.5".' }, ignoreTypography = { const: true, description: "Curly quotes and dashes equal the plain ones." };
const test = (is: Record<string, unknown>, properties: Record<string, unknown> = {}, required = Object.keys(properties)) =>
  ({ type: "object", properties: { is, ...properties }, required: ["is", ...required], additionalProperties: false });

/** The same change as for the plain text check: every message of the agent counts. */
export const FORBIDDEN_VALUE_VERSION = "value:3";
export const valueCheck: CheckModule<ValueRule> = {
  kind: "value", version: "value:2", parse,
  versionOf: rule => forbidsText(rule) ? FORBIDDEN_VALUE_VERSION : "value:2",
  evaluate: (rule, snapshot) => judgeSource(rule.from, snapshot, expectedValue(rule.test), value => judge(rule.test, value, rule.from.in === "response")),
  label: rule => `${sourceLabel(rule.from)} ${testLabel(rule.test)}`,
  schema: { type: "object", required: ["kind", "from", "test"], additionalProperties: false, properties: {
    kind: { const: "value" },
    from: { oneOf: [{ type: "object", properties: { in: { const: "response" } }, required: ["in"], additionalProperties: false }, ...JSON_SOURCE_SCHEMAS] },
    test: { description: "Text and numbers are never equal. Number tests need a JSON number, so they are refused on a plain response. On a tool, notContains needs calls: every.", oneOf: [
      test({ const: "equals" }, { value: {} }), test({ const: "oneOf" }, { values: { type: "array", minItems: 1, maxItems: VALUE_LIMITS.MAX_CHOICES } }),
      test({ enum: ["contains", "notContains"] }, { text, ignoreCase, wholeWords, ignoreTypography }, ["text"]), test({ enum: ["startsWith", "endsWith"] }, { text, ignoreCase, ignoreTypography }, ["text"]),
      test({ const: "containsAny" }, { texts: { type: "array", minItems: 1, maxItems: VALUE_LIMITS.MAX_CHOICES, items: text }, ignoreCase, wholeWords, ignoreTypography }, ["texts"]),
      test({ const: "pattern" }, { pattern: { type: "string", minLength: 1, maxLength: PATTERN_LIMITS.MAX_CHARACTERS, description: "Must match the whole text. Slots: {number}, {integer}, {word}, {space}, {any}. Write {{ and }} for braces." }, ignoreCase }, ["pattern"]),
      test({ const: "similar" }, { text, min: { type: "number", minimum: 1, maximum: 100, description: "Percentage of common words in the same order. Two texts can be close and still say the opposite." } }),
      test({ enum: ["atLeast", "atMost"] }, { number: { type: "number" } }), test({ const: "between" }, { min: { type: "number" }, max: { type: "number" } }),
      test({ const: "length" }, { min: whole, max: whole }, []), test({ const: "type" }, { type: { enum: JSON_TYPES } }), test({ const: "exists" }),
    ] },
  } },
};
