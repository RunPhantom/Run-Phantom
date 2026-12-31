import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { getDrizzleDb } from "../src/db";
import type { RegradePlan, Rule } from "../src/evaluations/protocol";
import type { PromptRunPreviewView } from "../src/evaluations/prompt-runs-protocol";
import { answers, openai } from "./helpers/evaluation-w3-b";
import { startPromptDaemon, type PromptDaemon } from "./helpers/evaluation-w3-g";

let daemon: PromptDaemon, asked: Array<{ messages: Array<{ role: string; content: string }> }>, previous: string | undefined, spy: { mockRestore(): void };
beforeEach(async () => {
  asked = []; previous = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = "fixture-token";
  const real = globalThis.fetch;
  // The judge has a fixed address, so everything that would leave this machine is answered here.
  spy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return real(input, init);
    if (url.hostname !== "api.openai.com") throw new Error(`Unexpected request to ${url.hostname}`);
    asked.push(JSON.parse(String(init!.body)) as typeof asked[number]);
    return openai(answers("yes"));
  }) as typeof fetch);
  daemon = await startPromptDaemon();
});
afterEach(async () => { await daemon.stop(); spy.mockRestore(); if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous; });

const general: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "The reply follows the instructions.", threshold: 1, evidence: {} };
const consent = { maxCalls: 1, maxCostUsd: 0.5 };
const setup = async (rule: Rule) => daemon.request(await daemon.prompt("Always be {{tone}}. {{question}}"), await daemon.dataset([{ name: "Judged", input: "Where is my order?", rules: [rule] }]), { variables: { question: { from: "input" }, tone: { from: "text", text: "kind" } } });

test("a judge sees the instructions of the prompt and only the case input as the request", async () => {
  const { experiment } = await daemon.run(await setup(general), { judgeConsent: consent });
  expect(experiment!.results[0].checks[0]).toMatchObject({ status: "pass", source: "llm" });
  expect(asked).toHaveLength(1);
  const record = JSON.parse(asked[0].messages.find(message => message.role === "user")!.content) as Record<string, unknown>;
  expect(record).toMatchObject({ instructions: "Always be kind. {{question}}", request: "Where is my order?", reply: "Order received." });
  expect((record.steps as unknown[])).toHaveLength(2);
  expect(experiment!.verdict).toBe("inconclusive");
  expect(getDrizzleDb().$client.query("SELECT purpose,count(*) n FROM provider_spend GROUP BY purpose ORDER BY purpose").all()).toEqual([{ purpose: "judge", n: 1 }, { purpose: "promptRun", n: 1 }]);
});
test("without a judge limit, or with a model that has no price, no prompt is sent", async () => {
  const body = await setup(general);
  expect((await daemon.start(body)).status).toBe(400);
  expect((await daemon.start(await setup({ ...general, model: "gpt-without-price" }), { judgeConsent: consent }))).toMatchObject({ status: 409, data: { error: expect.stringContaining("No price is known") } });
  expect(daemon.prompts).toEqual([]); expect(asked).toEqual([]);
});
// The check editor saves this evidence unless someone turns it off.
const withSteps: Rule = { ...general, model: "gpt-without-price", evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "kind", text: "The reply is kind." }] };
test("a judge that reads tool steps is never asked, so it needs no permission and no price", async () => {
  const body = await setup(withSteps), shown = await daemon.ok<PromptRunPreviewView>("/api/evaluations/prompt-runs/preview", body);
  expect(shown).toMatchObject({ judgeCalls: 0, judges: [], blocked: null }); expect(shown.warnings.join()).toContain("1 case has a model judge that is not asked, so it shows as Could not check. It reads tool steps");
  const { experiment } = await daemon.run(body);
  expect(experiment!.results[0].checks[0]).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("no tool steps") }); expect(asked).toEqual([]);
});
test("beside such a judge, another one still needs its own permission", async () => {
  const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Both", input: "Where is my order?", rules: [withSteps, general] }]));
  expect(await daemon.ok<PromptRunPreviewView>("/api/evaluations/prompt-runs/preview", body)).toMatchObject({ judgeCalls: 1, judges: [{ provider: "openai", sends: expect.not.arrayContaining(["toolPath"]) }] }); expect((await daemon.start(body)).status).toBe(400);
  const { experiment } = await daemon.run(body, { judgeConsent: consent });
  expect(experiment!.results[0].checks.map(check => check.status)).toEqual(["inconclusive", "pass"]); expect(asked).toHaveLength(1);
});
test("a regrade asks for no permission for such a judge either", async () => {
  const rules: Rule[] = [withSteps, { kind: "output", operation: "contains", value: "Order" }], lost = { name: "No answer", input: "broken", rules: [general, rules[1]] };
  daemon.answer(prompt => prompt === "broken" ? { status: 500 } : { text: "Order received." });
  const first = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Judged", input: "Where is my order?", rules }, lost])), { judgeConsent: consent });
  const path = `/api/evaluations/experiments/${first.experiment!.id}`;
  expect((await daemon.ok<RegradePlan>(`${path}/regrade-plan?version=1&mode=rules`)).judge).toEqual({ calls: 0, estimatedCostUsd: 0, maximumCostUsd: 0, targets: [], cannotPass: [] });
  const { id } = await daemon.ok<{ id: string }>(`${path}/regrade`, { name: "Again", version: 1, mode: "rules", allowMissing: true }), again = await daemon.experiment(id);
  expect(again.origin).toBe("promptRun"); expect(again.results[0].checks.map(check => check.status)).toEqual(["inconclusive", "pass"]); expect(asked).toEqual([]);
});
test("a judge is not asked about a prompt that hides a part of itself, so it needs no permission", async () => {
  const body = daemon.request(await daemon.prompt("Always be [REDACTED]. {{question}}"), await daemon.dataset([{ name: "Judged", input: "Where is my order?", rules: [general] }]));
  const shown = await daemon.ok<PromptRunPreviewView>("/api/evaluations/prompt-runs/preview", body); expect(shown).toMatchObject({ judgeCalls: 0, judges: [], blocked: null }); expect(shown.warnings.join()).toContain("A part of this prompt is hidden");
  const { experiment } = await daemon.run(body); expect(experiment!.results[0].checks[0].status).toBe("inconclusive"); expect(asked).toEqual([]);
});
test("a regrade of a cut answer asks for no permission, and one of a whole answer does", async () => {
  const dataset = await daemon.dataset([{ name: "Cut", input: "cut", rules: [general] }, { name: "Whole", input: "whole", rules: [general] }]); daemon.answer(prompt => ({ text: "Order rec", finish: prompt === "cut" ? "length" : "stop" }));
  const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), dataset), { judgeConsent: { ...consent, maxCalls: 2 } }), path = `/api/evaluations/experiments/${experiment!.id}`;
  expect((await daemon.ok<RegradePlan>(`${path}/regrade-plan?version=1&mode=rules`)).judge).toMatchObject({ calls: 1 });
  expect(await daemon.call(`${path}/regrade`, { name: "Again", version: 1, mode: "rules" })).toMatchObject({ status: 409, data: { error: expect.stringContaining("needs 1 model judge call.") } }); expect(asked).toHaveLength(1);
});
test("a cut answer is never sent to a judge", async () => {
  daemon.answer(() => ({ text: "Order rec", finish: "length" }));
  const { experiment } = await daemon.run(await setup(general), { judgeConsent: consent });
  expect(experiment!.results[0].checks[0].status).toBe("inconclusive"); expect(asked).toEqual([]);
});
test("the preview says when the judge has no key", async () => {
  delete process.env.OPENAI_API_KEY;
  const shown = await daemon.ok<PromptRunPreviewView>("/api/evaluations/prompt-runs/preview", await setup(general));
  expect(shown.judgeCalls).toBe(1); expect(shown.warnings.join()).toContain("model judge cannot run now");
});
