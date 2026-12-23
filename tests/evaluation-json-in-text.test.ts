import { describe, expect, test } from "bun:test";
import { checkSentence, expandRule, readCheck, simplifyRule } from "../app/src/components/evaluations/check-text";
import { responseJson, runFacts } from "../app/src/components/evaluations/run-facts";
import { CHECK_GROUPS } from "../app/src/components/evaluations/check-picker-options";
import type { Rule, Snapshot } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { parseRule } from "../src/evaluations/validation";
import { replying } from "./helpers/evaluation-w3-a";

const FENCE = "```", ORDER = '{"status":"paid","items":[{"sku":"A1"}]}';
const block = (body: string, language = "json") => `${FENCE}${language}\n${body}\n${FENCE}`;
const field = (path: string, equals: unknown): Rule => parseRule({ kind: "value", from: { in: "responseJson", path, inText: true }, test: { is: "equals", value: equals } });
const check = (reply: string, rule = field("status", "paid")) => evaluateRule(rule, replying(reply));

describe("JSON inside a response", () => {
  test("is read from a code block, from between words, or as the whole response", () => {
    for (const reply of [ORDER, ` \n${ORDER}\n`, block(ORDER), `Here you go:\n\n${block(ORDER)}\n\nAnything else?`, block(ORDER, ""), block(ORDER, "JSON"), `~~~json\n${ORDER}\n~~~`,
      `${FENCE}json\r\n${ORDER}\r\n${FENCE}`, `${FENCE}json\n${ORDER}`, `The result is ${ORDER}. Done.`, `As [1] and {name} say: ${ORDER}`, `Use f({x}) then ${ORDER}`, `Call f({}) or [1, 2]: ${ORDER}`,
      `Before ${FENCE}json ${ORDER}${FENCE} after`, `${block("npm install", "bash")}\n${block(ORDER)}`, `${block("[12:01] started", "")}\n${block(ORDER)}`, `${block("[12:01] started", "")}\nResult: ${ORDER}`,
      ...["js", "text", "jsonc", "{.json}"].map(language => block(ORDER, language)), block(`HTTP 200\n${ORDER}`, ""), `${FENCE}${block(ORDER)}${FENCE}`, `${FENCE}json ${ORDER}\n${FENCE}`, `${FENCE}json\n${ORDER}${FENCE}`, `${block(ORDER)} done`, `1. ${block(ORDER)}`, `> ${ORDER}`]) {
      expect([reply, check(reply).status]).toEqual([reply, "pass"]);
    }
    expect(check(block(ORDER), field("status", "open"))).toMatchObject({ status: "fail", actual: "paid", reason: "Response JSON, status: The value is not the expected value." });
    expect(check(`Items: [{"sku":"A1"}]`, field("0.sku", "A1")).status).toBe("pass");
  });
  test("text that looks like brackets inside a JSON string does not end it", () => {
    expect(check(`So: {"status":"paid","note":"a } and a \\" and ${FENCE}"} ok`).status).toBe("pass");
  });
  test("a list is read from its start, never from an object inside it", () => {
    for (const list of [`[1, ${ORDER}]`, `["x", ${ORDER}, 3]`, `[[${ORDER}]]`]) expect(check(`Items: ${list}`)).toMatchObject({ status: "fail", reason: "Response JSON: status is absent." });
    expect(check(`Items: [1, ${ORDER}]`, field("1.status", "paid")).status).toBe("pass");
  });
  test("two values decide nothing, whichever one is right", () => {
    const OPEN = '{"status":"open"}';
    for (const reply of [`1. ${block(ORDER)}\n2. ${block(OPEN)}`, `- ${FENCE}json\r\n  ${ORDER}\r\n  ${FENCE}\r\n- ${FENCE}json\r\n  ${OPEN}\r\n  ${FENCE}`, `Draft: ${block(ORDER)}\nFinal: ${OPEN}`, `Draft: ${block(ORDER)}\nFinal:\n${block(OPEN)}`,
      `Example ${ORDER}. Result:\n${block(OPEN, "js")}`, `Example ${ORDER}\n${block(`Result: ${OPEN}`, "")}`, `You sent ${OPEN}. Now:\n${block(ORDER)}`, block(`${ORDER}\n${OPEN}`), `${block(ORDER)}\n${block(OPEN)}`, `${ORDER} or {"status":"open"}`, `{"status":"open"} or ${ORDER}`, `${block(ORDER)}\n${block('{"status":')}`]) {
      expect(check(reply)).toMatchObject({ status: "inconclusive", reason: "The response holds more than one JSON value, so it is unclear which one to check." });
    }
  });
  test("JSON mixed with something else decides nothing", () => {
    for (const reply of [`{\n  // previous\n  "previous": ${ORDER},\n  "status": "open"\n}`, `{ /* draft */ "previous": ${ORDER} }`, `{'order': ${ORDER}, 'note': 'x'}`, `Result: {order: ${ORDER}}`, `Result: {order: ${ORDER}`, `{${ORDER}}`, `{{ ${ORDER} }}`,
      `Use {"name} here. Result: ${ORDER}`, `${block('{"status":', "")}\n${block(ORDER, "")}`, `> {\n>   "status": "paid"\n> }`]) expect([reply, check(reply).status, check(reply).reason]).toEqual([reply, "inconclusive", "The JSON in the response is mixed with other text, so it is unclear what to check."]);
  });
  test("what stands around the only value can show that it is not the answer", () => {
    const rest = `"previous": ${ORDER}, "status": "open"}`;
    for (const reply of [rest, block(rest), `{"status":"paid"}, "status":"open"}`, `${ORDER}}`, `1, ${ORDER}]`, `${ORDER}\n${FENCE}json\n{\n  "`, `${ORDER}\n{"status"`, `${ORDER}\n{`, `${ORDER}\n[`, `${ORDER}\n[{`, `${ORDER}\n[\n  "open",`,
      ...['{status: open}', '"open"', "[]"].map(other => `Example ${ORDER}\n${block(other)}`), `Example ${ORDER}\n${FENCE}json title\n[]\n${FENCE}`, `Example ${ORDER}\n> ${FENCE}json\n> []\n> ${FENCE}`,
      `Example ${ORDER}. Result: {status: "open"}`, `Example ${ORDER}. Result: {'status': 'open'}`, `Example ${ORDER}. Result: {\u201Cstatus\u201D: 1}`]) expect([reply, check(reply).status]).toEqual([reply, "inconclusive"]);
  });
  test("broken or cut JSON fails, and a part of it is never taken for the answer", () => {
    for (const reply of [`{"order": ${ORDER}, oops}`, `Result: {"order": ${ORDER}`, block(`{"order": ${ORDER},}`), block(`{"order": ${ORDER}`), `${FENCE}json\n{"order": ${ORDER}`]) {
      expect([reply, check(reply)]).toMatchObject([reply, { status: "fail", reason: "The JSON in the response is not valid or not complete." }]);
    }
  });
  test("a response without a JSON object fails", () => {
    for (const reply of ["I could not find it.", "See [1] and [2].", "12", "null", "function f() {}", "const [a] = useState({});", "Use {name} here.", "", block("status: paid", "yaml")]) expect([reply, check(reply)]).toMatchObject([reply, { status: "fail", reason: "The response holds no JSON object with fields." }]);
  });
  test("unclear or masked evidence decides nothing", () => {
    expect(check(block('{"status":"paid","status":"open"}')).status).toBe("inconclusive");
    expect(check(block('{"status":12345678901234567890}')).status).toBe("inconclusive");
    expect(check('So: {"status": ****}').status).toBe("inconclusive");
    expect(check('So: {"status": "****"}').status).toBe("inconclusive");
    expect(evaluateRule(field("status", "paid"), replying(block(ORDER), false)).status).toBe("inconclusive");
  });
  test("many opening brackets stay cheap", () => {
    const started = performance.now();
    for (const reply of ['{"'.repeat(8000), '[{"'.repeat(5000), "{ ".repeat(8000), "{} ".repeat(5000), "[[".repeat(8000), `${FENCE}${" ".repeat(200_000)}\``, `~~~${" ".repeat(200_000)}\``, `{"${"\\".repeat(16000)}`, `${FENCE}\n`.repeat(4000)]) expect(check(reply).status).not.toBe("pass");
    expect(performance.now() - started).toBeLessThan(2000);
  });
  test("shapes read it too", () => {
    const rule = parseRule({ kind: "shape", from: { in: "responseJson", path: "", inText: true }, shape: { type: "object", fields: { status: { type: "string" }, items: { type: "array", items: { type: "object", fields: { sku: { type: "string" } } } } } } });
    expect(check(block(ORDER), rule).status).toBe("pass");
    expect(check(block('{"status":1,"items":[]}'), rule).status).toBe("fail");
  });
});

describe("checks that need the whole response to be JSON", () => {
  const strict: Rule[] = [{ kind: "json" }, { kind: "jsonPath", path: "status", equals: "paid" }, { kind: "value", from: { in: "responseJson", path: "status" }, test: { is: "equals", value: "paid" } }];
  test("still fail, and say that JSON stands inside other text", () => {
    for (const rule of strict) {
      expect(check(block(ORDER), rule)).toMatchObject({ status: "fail", reason: "The response is not valid JSON as a whole. It has JSON inside other text." });
      expect(check("No.", rule)).toMatchObject({ status: "fail", reason: "The response is not valid JSON." });
      expect(check(ORDER, rule).status).toBe("pass");
    }
  });
});

describe("editing", () => {
  test("the option is saved only when it is on", () => {
    expect(field("status", "paid")).toEqual({ kind: "value", from: { in: "responseJson", path: "status", inText: true }, test: { is: "equals", value: "paid" } });
    for (const inText of [false, null, "yes"]) expect(() => parseRule({ kind: "value", from: { in: "responseJson", path: "", inText }, test: { is: "exists" } })).toThrow("inText must be true or left out");
    expect(() => parseRule({ kind: "value", from: { in: "response", inText: true }, test: { is: "contains", text: "a" } })).toThrow();
  });
  test("an edit never drops it", () => {
    const rule = field("status", "paid");
    expect(simplifyRule(rule)).toEqual(rule);
    expect(readCheck({ ...rule })).toEqual({ ok: true, rule });
    expect(simplifyRule(expandRule({ kind: "jsonPath", path: "status", equals: "paid" }))).toEqual({ kind: "jsonPath", path: "status", equals: "paid" });
    expect(checkSentence(rule)).toBe('JSON in the response: status is "paid"');
  });
  test("a new check follows what the open run answered", () => {
    const create = (id: string, run: Snapshot) => CHECK_GROUPS.flatMap(group => group.options).find(option => option.id === id)!.create(runFacts(run));
    expect(create("json-field", replying(block(ORDER)))).toMatchObject({ from: { in: "responseJson", path: "status", inText: true } });
    expect(create("shape", replying(block(ORDER)))).toMatchObject({ from: { inText: true } });
    expect(create("json-field", replying(ORDER))).toMatchObject({ from: { in: "responseJson", path: "status" } });
    expect(JSON.stringify(create("json-field", replying(ORDER)))).not.toContain("inText");
    expect(evaluateRule(parseRule(create("json-in-text", replying("x"))), replying(block(ORDER))).status).toBe("pass");
    expect(responseJson(replying(ORDER))).toEqual({ value: JSON.parse(ORDER), inText: false });
    expect(responseJson(replying("12"))).toBeNull();
  });
});

test("a mask beside the JSON can hide a second value", () => {
  for (const reply of ['<masked> {"status":"paid"}', '{"status":"paid"} ****', '{"status":"paid"} [MASKED]', '[masked] {"status":"paid"}', '{"status":"paid"} [EMAIL]', '{"status":"paid"} {{PII}}', '[REDACTED]\n```json\n{"status":"paid"}\n```']) expect(evaluateRule(field("status", "paid"), replying(reply)).status).toBe("inconclusive");
  expect(evaluateRule(field("status", "paid"), replying('Done: {"status":"paid"}')).status).toBe("pass");
});
