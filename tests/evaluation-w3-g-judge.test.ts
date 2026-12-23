import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { getDrizzleDb } from "../src/db";
import type { Rule } from "../src/evaluations/protocol";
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
test("a judge that read tool steps cannot decide a prompt run", async () => {
  const { experiment } = await daemon.run(await setup({ ...general, evidence: { toolPath: true } }), { judgeConsent: consent });
  expect(experiment!.results[0].checks[0].status).toBe("inconclusive"); expect(asked).toEqual([]);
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
