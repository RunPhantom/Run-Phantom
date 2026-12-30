import { describe, expect, test } from "bun:test";
import type { DatasetCase, Rule } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { parseRule } from "../src/evaluations/validation";
import { formatDatasetFile, readDatasetFile, type CaseReaders } from "../src/evaluations/dataset-file";
import { savedDraft } from "../app/src/components/evaluations/case-save";
import { CHECK_GROUPS, findChecks } from "../app/src/components/evaluations/check-picker-options";
import { caseNameFor, checkSentence, expandRule, explainCheck, readCheck, simplifyRule } from "../app/src/components/evaluations/check-text";
import { applyBulkEdit, checksSummary, filterCases, firstLine, splitTags } from "../app/src/components/evaluations/dataset-cases";
import { formFor } from "../app/src/components/evaluations/rule-forms";
import { fieldsOf, runFacts } from "../app/src/components/evaluations/run-facts";
import { everyRule, savedCase } from "./helpers/evaluation-w3-d";
import { jsonResult, runWith, toolCall } from "./helpers/evaluation-w3-a";

const savable = everyRule.filter(rule => rule.kind !== "rubric");
const shop = runWith([toolCall("refund", { orderId: "7", amountUsd: 129, note: { "a.b": 1, deep: [1, 2] } }, { result: jsonResult({ status: "timeout" }) })]);
const run = (rule: Rule) => evaluateRule(rule, shop);

describe("a check in the form", () => {
  test("every kind opens in a form and comes back as the same rule", () => {
    for (const rule of savable) {
      const parsed = parseRule(rule), read = readCheck(expandRule(parsed));
      expect(read).toEqual({ ok: true, rule: parsed });
      expect(formFor(parsed) === null).toBe(rule.kind === "json");
      expect(checkSentence(parsed)).not.toContain("undefined");
    }
  });
  test("every kind survives a v1 body and a v2 file", () => {
    const readers: CaseReaders = { parseRule, keepsText: () => true };
    for (const rule of savable) {
      const text = formatDatasetFile({ format: "runphantom-evaluations/v2", key: "k", name: "File", cases: [{ key: "c", name: "Case", input: "Hello", rules: [rule] }] });
      expect(readDatasetFile(text, readers).cases[0].rules).toEqual([parseRule(rule)]);
      expect(parseRule(JSON.parse(JSON.stringify(rule)))).toEqual(rule);
    }
  });
  test("the older kind is saved whenever it says the same thing, and gives the same verdict", () => {
    const pairs: Array<[Rule, Rule["kind"]]> = [
      [{ kind: "value", from: { in: "response" }, test: { is: "contains", text: "129" } }, "output"], [{ kind: "value", from: { in: "response" }, test: { is: "equals", value: "" } }, "output"],
      [{ kind: "value", from: { in: "responseJson", path: "a" }, test: { is: "equals", value: 1 } }, "jsonPath"], [{ kind: "value", from: { in: "toolArgument", tool: "refund", path: "amountUsd", calls: "every" }, test: { is: "equals", value: 129 } }, "toolArgument"],
      [{ kind: "limit", measure: "toolCalls", max: 1 }, "budget"],
    ];
    for (const [rule, kind] of pairs) {
      expect(simplifyRule(rule).kind).toBe(kind);
      expect(run(simplifyRule(rule)).status).toBe(run(rule).status);
    }
    for (const rule of [{ kind: "value", from: { in: "response" }, test: { is: "contains", text: "x", ignoreCase: true } }, { kind: "value", from: { in: "toolArgument", tool: "refund", path: "a", calls: "last" }, test: { is: "equals", value: 1 } }, { kind: "limit", measure: "toolCalls", min: 1, max: 1 }] as Rule[]) expect(simplifyRule(rule)).toBe(rule);
  });
  test("an unfinished check says what it needs and can never be saved", () => {
    const none = { ...runFacts(), snapshot: null };
    for (const option of CHECK_GROUPS.flatMap(group => group.options)) {
      const read = readCheck(option.create(none));
      expect([option.id, read.ok]).toEqual([option.id, ["json", "json-in-text", "errors", "shape", "declared"].includes(option.id)]);
      if (!read.ok) expect(read.problem).toMatch(/^[A-Z].*\.$/);
    }
    expect(readCheck({ kind: "calls", order: "same", extra: "forbid", calls: [{ name: "a", args: { match: "exact", value: undefined } }] })).toEqual({ ok: false, problem: "Correct the arguments of every call." });
  });
});

test("a saved check keeps its kind and text until someone edits it", () => {
  const rule: Rule = { kind: "value", from: { in: "toolArgument", tool: "refund", path: "a", calls: "every" }, test: { is: "equals", value: 1 } };
  expect(readCheck(rule, rule)).toEqual({ ok: true, rule });
  const edited: Rule = { ...rule, test: { is: "equals", value: 2 } };
  expect(readCheck(edited, rule)).toEqual({ ok: true, rule: edited });
  expect(readCheck(edited)).toMatchObject({ ok: true, rule: { kind: "toolArgument" } });
  const limit: Rule = { kind: "limit", measure: "toolCalls", max: 1 };
  expect(readCheck({ ...limit, max: 2 }, limit)).toMatchObject({ rule: { kind: "limit" } });
});

test("a saved tag that holds a comma stays whole", () => {
  expect(splitTags("a, b, c", ["a, b", "c"])).toEqual(["a, b", "c"]);
  expect(splitTags("x, a, b, c", ["a, b"])).toEqual(["x", "a, b", "c"]);
  expect(splitTags("a, bc,, d ", ["a, b"])).toEqual(["a", "bc", "d"]);
});

describe("the words of a check", () => {
  test("a failure names the tool and shows the recorded value", () => {
    const explain = (rule: Rule) => explainCheck(rule, run(rule));
    expect(explain({ kind: "value", from: { in: "toolArgument", tool: "refund", path: "amountUsd", calls: "every" }, test: { is: "atMost", number: 100 } })).toBe("refund call 1 input, amountUsd: The value is above the maximum of 100. It was 129.");
    expect(explain({ kind: "toolArgument", name: "refund", path: "amountUsd", equals: 5, match: "all" })).toBe("refund call 1 input, amountUsd is not the expected value. It was 129, not 5.");
    expect(explain({ kind: "value", from: { in: "toolResult", tool: "refund", path: "status", calls: "every" }, test: { is: "equals", value: "ok" } })).toContain("It was “timeout”.");
    expect(explain({ kind: "tools", operation: "required", names: ["policy"] })).toBe("policy was never called.");
    expect(explain({ kind: "tools", operation: "forbidden", names: ["refund"] })).toBe("refund was called at step 1.");
    expect(explain({ kind: "output", operation: "contains", value: "$5" })).toBe("The response does not contain the expected text. It was “I refunded $129 to your card.”.");
  });
  test("a passed or undecided check adds no captured value", () => {
    const rule: Rule = { kind: "toolArgument", name: "refund", path: "amountUsd", equals: 129, match: "any" };
    expect(explainCheck(rule, run(rule))).toBe("refund call 1 has the expected amountUsd.");
  });
  test("sentences read like something a person would say", () => {
    const say = (rule: Rule) => checkSentence(rule), call = (name: string) => ({ name });
    expect(say({ kind: "calls", order: "same", extra: "forbid", calls: [call("a"), call("b"), call("c")] })).toBe("Calls a, b, then c, and nothing else");
    expect(say({ kind: "calls", order: "any", extra: "allow", calls: [call("a")] })).toBe("Calls a");
    const shape = (more: object): Rule => ({ kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "object", fields: {}, ...more } });
    expect([shape({}), shape({ extra: "forbid" }), shape({ fields: { a: { type: "string" } } })].map(say)).toEqual(["Response JSON is any object", "Response JSON is an empty object", "Response JSON is an object with 1 field"]);
    expect(say({ kind: "errors", max: 0 })).toBe("No step fails");
    expect(say({ kind: "limit", measure: "toolCalls", tool: "a", min: 1, max: 1 })).toBe("a is called exactly once");
    expect(say({ kind: "limit", measure: "modelCalls", max: 1 })).toBe("Makes at most 1 model call");
    expect(caseNameFor({ kind: "toolCount", name: "refund", groupBy: "", max: 1 })).toBe("refund is called at most once");
    expect(caseNameFor({ kind: "errors", max: 0 }, ["refund"])).toBe("refund works without an error");
    expect(caseNameFor({ kind: "tools", operation: "sequence", names: ["check", "refund"] })).toBe("check comes before refund");
    expect(caseNameFor({ kind: "tools", operation: "required", names: ["check"] })).toBe("check is called");
  });
  test("the picker finds checks by everyday words", () => {
    const ids = (query: string) => findChecks(query).flatMap(group => group.options.map(option => option.id));
    expect(ids("twice")).toEqual(["count"]);
    expect(ids("schema")).toEqual(["shape", "declared"]);
    expect(ids("RESPONSE json")).toEqual(["json-field", "shape", "json-in-text", "json"]);
    expect(ids("zzz")).toEqual([]);
  });
});

test("paths offered from a run can always be read by a check", () => {
  expect(fieldsOf(shop.tools[0].arguments!.value).map(field => field.path)).toEqual(["orderId", "amountUsd", "note.deep.0", "note.deep.1"]);
  expect(fieldsOf({ api_key: "x", ok: [] })).toEqual([{ path: "ok", value: [] }]);
  const facts = runFacts(shop, null);
  expect(facts.results).toEqual({ refund: ["status"] });
  for (const { path, value } of fieldsOf(shop.tools[0].arguments!.value)) expect(run(parseRule({ kind: "toolArgument", name: "refund", path, equals: value, match: "all" })).status).toBe("pass");
});

describe("the cases of a dataset", () => {
  const cases: DatasetCase[] = [savedCase("a", { tags: ["x"], expectedAnswer: "Yes" }), savedCase("b", { name: "Track a parcel", input: "\nWhere?\nHere", tags: ["x", "y"] }), savedCase(undefined, { id: "c", input: null })];
  test("a bulk edit touches only the chosen cases and keeps every field", () => {
    const tagged = applyBulkEdit(cases, new Set(["id-a"]), { kind: "addTag", tag: "y" });
    expect(tagged.map(item => item.tags)).toEqual([["x", "y"], ["x", "y"], []]);
    expect({ ...tagged[0], tags: cases[0].tags }).toEqual(cases[0]);
    expect(applyBulkEdit(cases, new Set(["id-a", "id-b"]), { kind: "removeTag", tag: "x" }).map(item => item.tags)).toEqual([[], ["y"], []]);
    expect(applyBulkEdit(cases, new Set(["id-b"]), { kind: "delete" }).map(item => item.id)).toEqual(["id-a", "c"]);
    expect(savedDraft(cases[0])).toMatchObject({ key: "a", expectedAnswer: "Yes" });
    expect(savedDraft(cases[2])).not.toHaveProperty("input");
  });
  test("search looks at the name, the input and the tags", () => {
    expect(filterCases(cases, "WHERE", "").map(item => item.id)).toEqual(["id-b"]);
    expect(filterCases(cases, "", "y").map(item => item.id)).toEqual(["id-b"]);
    expect([firstLine("\nWhere?\nHere"), firstLine(null), firstLine(" ")]).toEqual(["Where?", "No input", "Empty input"]);
    expect(checksSummary(savable)).toBe("13 checks: 4 response, 5 tool, 3 limit, 1 from your code");
    expect(checksSummary([{ kind: "json" }])).toBe("1 check: response");
  });
});
