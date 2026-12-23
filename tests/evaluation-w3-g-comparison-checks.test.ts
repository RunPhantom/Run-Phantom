import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getDrizzleDb } from "../src/db";
import type { ComparisonCheckResult, Rule } from "../src/evaluations/protocol";
import { startPromptDaemon, type PromptDaemon } from "./helpers/evaluation-w3-g";

let daemon: PromptDaemon;
beforeEach(async () => { daemon = await startPromptDaemon(); });
afterEach(async () => { await daemon.stop(); });
const contains: Rule = { kind: "output", operation: "contains", value: "Order" };
interface Receipt { id: string; attempts: Array<{ status: string }> }
async function compared(): Promise<string> {
  const prompt = await daemon.prompt("Say it"), { generation } = await daemon.ok<{ generation: number }>("/api/prompts/comparisons/capabilities");
  const { id } = await daemon.ok<Receipt>("/api/prompts/comparisons", { operationKey: randomUUID(), promptId: prompt.id, revision: 1, variables: {}, targets: [{ provider: "openai", model: "gpt-4.1" }],
    options: { maxOutputTokens: 100, temperature: 0 }, operationBudgetMicrousd: 500000, expectedGeneration: generation });
  await daemon.poll(() => daemon.ok<Receipt>(`/api/prompts/comparisons/${id}`), item => item.attempts.every(attempt => !["queued", "running"].includes(attempt.status)));
  return id;
}
const check = (comparisonId: string, rules: Rule[]) => daemon.ok<ComparisonCheckResult>("/api/evaluations/comparison-checks", { comparisonId, rules });
const statuses = async (rules: Rule[]) => (await check(await compared(), rules)).attempts[0].checks.map(item => item.status);

test("saved checks read each answer, and nothing is stored", async () => {
  const id = await compared(), result = await check(id, [contains, { kind: "output", operation: "contains", value: "missing" }, { kind: "budget", metric: "totalTokens", max: 30 }]);
  expect(result.attempts[0]).toMatchObject({ position: 0, provider: "openai", model: "gpt-4.1", status: "fail" });
  expect(result.attempts[0].checks.map(item => item.status)).toEqual(["pass", "fail", "pass"]);
  expect(getDrizzleDb().$client.query("SELECT (SELECT count(*) FROM evaluation_experiments)+(SELECT count(*) FROM runs) n").get()).toEqual({ n: 0 });
});
test("an answer cut at the token limit is inconclusive", async () => {
  daemon.answer(() => ({ text: "Order rec", finish: "length" }));
  expect(await statuses([contains, { kind: "output", operation: "notContains", value: "refund" }])).toEqual(["inconclusive", "inconclusive"]);
});
test("an answer that was shortened to fit is inconclusive", async () => {
  daemon.answer(() => ({ text: `Order ${"long ".repeat(3000)}` }));
  expect(await statuses([contains, { kind: "output", operation: "notContains", value: "refund" }])).toEqual(["inconclusive", "inconclusive"]);
});
test("a failed model gives no answer to check", async () => {
  daemon.answer(() => ({ status: 500 }));
  const { attempts: [attempt] } = await check(await compared(), [{ kind: "output", operation: "notContains", value: "refund" }, { kind: "errors", max: 0 }]);
  expect(attempt.status).toBe("inconclusive"); expect(attempt.checks.map(item => item.reason)).toEqual(Array(2).fill("This model gave no answer to check"));
});
test("checks on tools and a model judge are inconclusive, and no judge is called", async () => {
  const id = await compared(), sent = daemon.prompts.length;
  const { attempts: [{ checks }] } = await check(id, [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }, { kind: "budget", metric: "toolCalls", max: 0 }, { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Kind?", threshold: 0.5 }]);
  expect(checks.map(item => item.status)).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
  expect(checks[0].reason).toContain("never ran your agent"); expect(checks[2].reason).toContain("not run here"); expect(daemon.prompts).toHaveLength(sent);
});
test("an unknown comparison, no checks and too many checks are refused", async () => {
  const id = await compared(), status = async (comparisonId: string, rules: Rule[]) => (await daemon.call("/api/evaluations/comparison-checks", { comparisonId, rules })).status;
  expect(await status(randomUUID(), [contains])).toBe(404); expect(await status(id, [])).toBe(400); expect(await status(id, Array(9).fill(contains))).toBe(400);
});
