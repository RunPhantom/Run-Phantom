import { expect, test } from "bun:test";
import { valueCheck } from "../src/evaluations/checks/value";
import { similarity } from "../src/evaluations/checks/text-similarity";
import { evaluateRule } from "../src/evaluations/rules";
import { replying } from "./helpers/evaluation-w3-a";

test.each([
  ["Your refund is on its way.", "your refund is on its way", 100], ["was refunded", "was not refunded", 80], ["a b c d", "d c b a", 25], ["one two", "three four", 0],
  ["", "one", 0], ["", "", 100], ["退款已经寄出", "退款已寄出", 1000 / 11], ["Ｒｅｆｕｎｄ", "refund", 100], ["-5", "5", 100], ["$5", "€5", 100], ["été", "e\u0301te\u0301", 100],
])("%p and %p", (a, b, share) => { expect(similarity(a, b)).toBeCloseTo(share, 9); expect(similarity(b, a)).toBeCloseTo(share, 9); });

test("agrees with a plain search for the longest common row of words", () => {
  const words = ["a", "b", "c"], longest = (x: string[], y: string[]): number => !x.length || !y.length ? 0 : x[0] === y[0] ? 1 + longest(x.slice(1), y.slice(1)) : Math.max(longest(x.slice(1), y), longest(x, y.slice(1)));
  let seed = 7;
  const next = (below: number) => (seed = seed * 48271 % 2147483647) % below, row = () => Array.from({ length: 1 + next(7) }, () => words[next(3)]);
  for (let round = 0; round < 300; round++) { const x = row(), y = row(); expect(similarity(x.join(" "), y.join(" "))).toBeCloseTo(200 * longest(x, y) / (x.length + y.length), 9); }
});

test("a check says how close the texts are, and never shows a number that reaches a missed minimum", () => {
  const rule = (text: string, min: number) => valueCheck.parse({ kind: "value", from: { in: "response" }, test: { is: "similar", text, min } });
  expect(evaluateRule(rule("Your refund was sent today", 80), replying("Your refund was sent yesterday"))).toMatchObject({ status: "pass", reason: "Response: The texts are 80% alike. The minimum is 80%." });
  expect(evaluateRule(rule("one two three", 67), replying("one two four"))).toMatchObject({ status: "fail", reason: "Response: The texts are 66% alike. The minimum is 67%." });
  expect(evaluateRule(rule("one", 50), replying("[REDACTED] one")).status).toBe("inconclusive");
  expect(evaluateRule(rule("a ".repeat(1_000), 50), replying("a ".repeat(30_000).trim()))).toMatchObject({ status: "inconclusive", reason: "Response: The texts are too long to compare." });
  for (const [text, min] of [["", 50], ["!!", 50], ["a", 0], ["a", 101], ["a", Number.NaN]] as const) expect(() => rule(text, min)).toThrow();
});
