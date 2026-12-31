import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getDrizzleDb } from "../src/db";
import type { DatasetCaseDraft, Rule } from "../src/evaluations/protocol";
import type { PromptRunPreviewView, PromptRunView } from "../src/evaluations/prompt-runs-protocol";
import { EvaluationService } from "../src/evaluations/service";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { startPromptDaemon, type PromptDaemon, type PromptDaemonOptions } from "./helpers/evaluation-w3-g";

let daemon: PromptDaemon;
const rules: Rule[] = [{ kind: "output", operation: "contains", value: "Order" }];
const cases = (count: number): DatasetCaseDraft[] => Array.from({ length: count }, (_, index) => ({ name: `Case ${index + 1}`, input: `question ${index + 1}`, rules }));
const preview = (body: unknown) => daemon.ok<PromptRunPreviewView>("/api/evaluations/prompt-runs/preview", body);
const runs = () => daemon.ok<PromptRunView[]>("/api/evaluations/prompt-runs");
const spend = () => getDrizzleDb().$client.query("SELECT status,charged_microusd charged,cost_known known FROM provider_spend ORDER BY rowid").all() as Array<{ status: string; charged: number; known: number }>;
const count = (table: string) => (getDrizzleDb().$client.query(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
const open = async (options?: PromptDaemonOptions) => { daemon = await startPromptDaemon(options); };
afterEach(async () => { await daemon.stop(); });

describe("before anything is sent", () => {
  test("the preview shows three filled prompts, the calls and the highest cost", async () => {
    await open();
    const shown = await preview(daemon.request(await daemon.prompt("Answer {{question}}"), await daemon.dataset(cases(5))));
    expect(shown.samples).toEqual([1, 2, 3].map(index => ({ caseId: expect.any(String), caseName: `Case ${index}`, text: `Answer question ${index}` })));
    expect(shown).toMatchObject({ cases: 5, calls: 5, refused: [], providerRemainingUsd: 1, warnings: [], blocked: null });
    // 17 bytes and 1,024 spare tokens at 2 USD per million, and 100 output tokens at 8 USD per million.
    expect(shown.reservedCostUsd).toBeCloseTo(5 * ((17 + 1024) * 2 + 100 * 8) / 1e6, 10);
    expect(daemon.prompts).toEqual([]); expect(spend()).toEqual([]); expect(await runs()).toEqual([]);
  });
  test("without a spending limit the preview says how to set one, and nothing is sent", async () => {
    await open({ budgetMicrousd: 0 });
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)));
    const shown = await preview(body);
    expect(shown.providerRemainingUsd).toBe(0); expect(shown.blocked).toContain("RUNPHANTOM_COMPARISON_OPENAI_BUDGET_USD");
    expect(await daemon.start(body)).toMatchObject({ status: 409, data: { error: shown.blocked } });
    expect(daemon.prompts).toEqual([]); expect(await runs()).toEqual([]);
  });
  test("without a saved key the run is refused", async () => {
    await open({ key: null });
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)));
    expect((await preview(body)).blocked).toContain("No OpenAI key");
    expect((await daemon.start(body)).status).toBe(409); expect(await runs()).toEqual([]);
  });
  test("every variable needs a source, and only allowed sources are accepted", async () => {
    await open();
    const prompt = await daemon.prompt("{{question}} {{tone}}"), dataset = await daemon.dataset(cases(1));
    const answer = async (variables: unknown) => daemon.call("/api/evaluations/prompt-runs/preview", daemon.request(prompt, dataset, { variables }));
    expect(await answer({ question: { from: "input" } })).toMatchObject({ status: 400, data: { error: expect.stringContaining("tone") } });
    expect(await answer({ question: { from: "input" }, tone: { from: "text", text: "kind" }, extra: { from: "input" } })).toMatchObject({ status: 400, data: { error: expect.stringContaining("extra") } });
    expect((await answer({ question: { from: "input" }, tone: { from: "expectedAnswer" } })).status).toBe(400);
    expect((await answer({ question: { from: "input" }, tone: { from: "text", text: "kind" } })).status).toBe(200);
  });
  test("a prompt without the case input gets a warning, because every case would be the same", async () => {
    await open();
    const shown = await preview(daemon.request(await daemon.prompt("Say hello to {{who}}"), await daemon.dataset(cases(2)), { variables: { who: { from: "text", text: "Ada" } } }));
    expect(shown.warnings.join()).toContain("same prompt");
  });
  test("a case that cannot be filled is named and never sent", async () => {
    await open();
    const dataset = await daemon.dataset([
      { name: "Fits", input: '{"customer":{"name":"Ada"}}', rules }, { name: "Not JSON", input: "Ada", rules }, { name: "No path", input: '{"customer":{}}', rules },
      { name: "Null", input: '{"customer":{"name":null}}', rules }, { name: "Too long", input: JSON.stringify({ customer: { name: "a".repeat(4097) } }), rules }, { name: "No input", rules }]);
    const body = daemon.request(await daemon.prompt("Greet {{who}}"), dataset, { variables: { who: { from: "inputJson", path: "customer.name" } } });
    const shown = await preview(body);
    expect(shown).toMatchObject({ cases: 6, calls: 1 }); expect(shown.refused.map(item => item.caseId)).toEqual(dataset.cases.slice(1).map(item => item.id));
    expect(shown.refused.every(item => item.reason.length > 10)).toBe(true);
    const { run, experiment } = await daemon.run(body);
    expect(daemon.prompts).toEqual(["Greet Ada"]);
    expect(run.cases.map(item => item.status)).toEqual(["completed", ...Array(5).fill("notSent")]);
    expect(experiment!.partial!.missing).toHaveLength(5);
  });
  test("a model outside the priced list, too many tokens and a stale dataset are refused", async () => {
    await open();
    const prompt = await daemon.prompt("{{question}}"), dataset = await daemon.dataset(cases(1));
    const status = async (changes: Record<string, unknown>) => (await daemon.call("/api/evaluations/prompt-runs/preview", daemon.request(prompt, dataset, changes))).status;
    expect(await status({ target: { provider: "openai", model: "gpt-unknown" } })).toBe(400);
    expect(await status({ options: { maxOutputTokens: 1025, temperature: 0 } })).toBe(400);
    expect(await status({ options: { maxOutputTokens: 100, temperature: 1.5 } })).toBe(400);
    expect(await status({ datasetHash: "0".repeat(64) })).toBe(409);
    expect(await status({ revision: 2 })).toBe(404);
  });
  test("a limit that is nearly used up blocks the run before it starts", async () => {
    await open({ budgetMicrousd: 1000 });
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1))), shown = await preview(body);
    expect(shown.blocked).toContain("does not cover one call"); expect((await daemon.start(body)).status).toBe(409); expect(await runs()).toEqual([]);
  });
  test("what was spent before, by prompt runs and by model comparisons, is no longer offered", async () => {
    await open(); const prompt = await daemon.prompt("Say {{question}}"), body = daemon.request(prompt, await daemon.dataset(cases(1))), left = async () => Math.round((await preview(body)).providerRemainingUsd * 1_000_000);
    expect(await left()).toBe(1_000_000); await daemon.run(body); const own = spend()[0].charged; expect(own).toBeGreaterThan(0); expect(await left()).toBe(1_000_000 - own);
    const compare = async () => {
      const { generation } = await daemon.ok<{ generation: number }>("/api/prompts/comparisons/capabilities");
      const { id } = await daemon.ok<{ id: string }>("/api/prompts/comparisons", { operationKey: randomUUID(), promptId: prompt.id, revision: 1, variables: { question: "hello" }, targets: [{ provider: "openai", model: "gpt-4.1" }], options: { maxOutputTokens: 100, temperature: 0 }, operationBudgetMicrousd: 500000, expectedGeneration: generation });
      await daemon.poll(() => daemon.ok<{ attempts: Array<{ status: string }> }>(`/api/prompts/comparisons/${id}`), item => item.attempts.every(attempt => !["queued", "running"].includes(attempt.status)));
      return getDrizzleDb().$client.query("SELECT sum(charge_microusd) charge,max(budget_breach) breach FROM prompt_comparison_attempts").get() as { charge: number; breach: number };
    };
    const { charge, breach } = await compare(); expect(charge).toBeGreaterThan(0); expect(breach).toBe(0); expect(await left()).toBe(1_000_000 - own - charge);
    // A provider that bills more than was reserved can no longer be trusted with a limit.
    daemon.answer(() => ({ text: "Order", usage: { prompt_tokens: 100_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } }));
    const after = await compare(); expect(after.breach).toBe(1); expect(after.charge).toBeLessThan(900_000); expect(await left()).toBe(0);
  });
  test("the longest possible answers count towards the size of an experiment", async () => {
    await open(); const input = JSON.stringify({ q: "hello", pad: '"'.repeat(6900) }), dataset = await daemon.dataset(Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input, rules }))), prompt = await daemon.prompt("{{question}}");
    const blocked = async (maxOutputTokens: number) => (await preview(daemon.request(prompt, dataset, { options: { maxOutputTokens, temperature: 0 }, variables: { question: { from: "inputJson", path: "q" } } }))).blocked;
    expect(await blocked(1)).toBeNull(); expect(await blocked(1024)).toContain("too large");
  });
  test.each([["{{a}} {{question}}", "€".repeat(2000), "longer than 4 KB"], ["{{a}} {{question}}", "password=hunter2hunter2", "The filled prompt looks like it contains a password or key."], [`${"{{a}} ".repeat(40)}{{question}}`, "x".repeat(4000), "longer than 16 KB"], ["{{a}}={{question}}", "password", "password or key"]])("fixed text that cannot be sent is explained (%#)", async (template, text, reason) => {
    await open(); const body = daemon.request(await daemon.prompt(template), await daemon.dataset(cases(2)), { variables: { question: { from: "input" }, a: { from: "text", text } } }), shown = await preview(body);
    expect(shown.refused.map(item => item.reason)).toEqual([expect.stringContaining(reason), expect.stringContaining(reason)]); expect(shown.blocked).toContain("nothing to send"); expect(await daemon.start(body)).toMatchObject({ status: 409, data: { error: shown.blocked } });
  });
  test("a key pasted as the field of an input is not sent back", async () => {
    await open(); const path = `sk-proj-${"a1B2".repeat(10)}`, body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Json", input: '{"q":"hi"}', rules }]), { variables: { question: { from: "inputJson", path } } });
    const shown = await preview(body); expect(shown.refused[0].reason).toBe("The input has no value for question at the chosen field."); expect(JSON.stringify(shown)).not.toContain(path);
  });
  test("a judge is not counted for a case that is never sent", async () => {
    await open(); const judge: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Kind", threshold: 1, evidence: {} };
    const dataset = await daemon.dataset([{ name: "Sent", input: '{"q":"hi"}', rules: [judge] }, { name: "Not sent", input: "plain", rules: [judge, judge] }]);
    expect(await preview(daemon.request(await daemon.prompt("{{question}}"), dataset, { variables: { question: { from: "inputJson", path: "q" } } }))).toMatchObject({ calls: 1, judgeCalls: 1 });
  });
  test("a dataset too large to grade is blocked before it is paid for", async () => {
    await open(); const input = JSON.stringify({ q: "hello", pad: "\\".repeat(8000) });
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input, rules }))), { variables: { question: { from: "inputJson", path: "q" } } });
    expect((await preview(body)).blocked).toContain("too large"); expect((await daemon.start(body)).status).toBe(409); expect(daemon.prompts).toEqual([]);
  });
  test("fixed text that a judge reads counts towards that size", async () => {
    await open(); const fixed = { from: "text", text: "x".repeat(4030) }, input = JSON.stringify({ q: "hello", pad: '"'.repeat(6900) });
    const dataset = await daemon.dataset(Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input, rules: [{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Kind", threshold: 1, evidence: {} }] })));
    const body = daemon.request(await daemon.prompt("{{a}}{{b}}{{c}}{{question}}"), dataset, { variables: { a: fixed, b: fixed, c: fixed, question: { from: "inputJson", path: "q" } } });
    expect((await preview(body)).blocked).toContain("too large");
  });
  test("long fixed text does not count where no judge reads it", async () => {
    await open(); const fixed = { from: "text", text: "x".repeat(4030) }, input = JSON.stringify({ q: "hello", pad: '"'.repeat(6900) });
    const dataset = await daemon.dataset(Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input, rules })));
    const { run, experiment } = await daemon.run(daemon.request(await daemon.prompt("{{a}}{{b}}{{c}}{{question}}"), dataset, { variables: { a: fixed, b: fixed, c: fixed, question: { from: "inputJson", path: "q" } } }), { maxCostUsd: 0.9 });
    expect(run.note).toBeNull(); expect(experiment!.summary).toMatchObject({ total: 50, pass: 50 });
  }, 20_000);
  test("a judge without a known price is reported by the preview", async () => {
    await open(); const dataset = await daemon.dataset([{ name: "Judged", input: "x", rules: [{ kind: "rubric", provider: "openai", model: "gpt-without-price", rubric: "Kind", threshold: 1, evidence: {} }] }]);
    expect((await preview(daemon.request(await daemon.prompt("{{question}}"), dataset))).blocked).toContain("No price is known");
  });
  test("the preview warns about checks that a prompt cannot answer", async () => {
    await open(); const dataset = await daemon.dataset([{ name: "Tools", input: "x", rules: [{ kind: "tools", operation: "forbidden", names: ["refund"] }] }]);
    expect((await preview(daemon.request(await daemon.prompt("{{question}}"), dataset))).warnings.join()).toContain("1 case has checks on tools");
  });
  test("the cost limit is between zero and five dollars, and zero sends nothing", async () => {
    await open();
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)));
    for (const maxCostUsd of [0, -1, 5.01, "1", null]) expect((await daemon.start(body, { maxCostUsd })).status).toBeGreaterThanOrEqual(400);
    expect(daemon.prompts).toEqual([]); expect(await runs()).toEqual([]);
  });
  test("a limit below the price of one call is refused", async () => {
    await open(); expect(await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1))), { maxCostUsd: 0.000001 })).toMatchObject({ status: 400, data: { error: expect.stringContaining("does not cover one call") } });
    expect(daemon.prompts).toEqual([]); expect(await runs()).toEqual([]);
  });
  test("a dataset with a model judge needs a judge limit before the prompt is sent", async () => {
    await open();
    const dataset = await daemon.dataset([{ name: "Judged", input: "question", rules: [{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Is it kind?", threshold: 0.5 }] }]);
    const body = daemon.request(await daemon.prompt("{{question}}"), dataset);
    expect((await preview(body)).judgeCalls).toBe(1);
    expect((await daemon.start(body)).status).toBe(400);
    expect(daemon.prompts).toEqual([]); expect(await runs()).toEqual([]);
  });
});

describe("while it runs", () => {
  test("the cost limit stops further calls, and what was sent is still graded", async () => {
    await open();
    const dataset = await daemon.dataset(cases(8)), body = daemon.request(await daemon.prompt("{{question}}"), dataset), one = (await preview(body)).reservedCostUsd / 8;
    daemon.answer(() => ({ text: "Order", usage: null }));
    const { run, experiment } = await daemon.run(body, { maxCostUsd: Number((one * 3.5).toFixed(6)) });
    expect(daemon.prompts).toHaveLength(3);
    expect(run.cases.filter(item => item.status === "notSent").map(item => item.reason)).toEqual(Array(5).fill("The cost limit was reached before this call."));
    expect(run).toMatchObject({ status: "completed", costUsd: null, costUnknownCalls: 3 });
    expect(experiment!.partial!.missing).toHaveLength(5);
    expect(run.chargedUsd).toBeLessThanOrEqual(one * 3.5);
  });
  test("known usage is charged exactly, and a refused call costs nothing", async () => {
    await open();
    daemon.answer(prompt => prompt === "question 2" ? { status: 401 } : { text: "Order" });
    const { run } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(2))));
    expect(run.costUsd).toBeCloseTo((20 * 2 + 10 * 8) / 1e6, 10); expect(run.costUnknownCalls).toBe(0);
    expect(run.cases[1].reason).toContain("key");
  });
  test("the same request twice sends once, and a changed one is refused", async () => {
    await open();
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1))), operationKey = randomUUID();
    const first = await daemon.start(body, { operationKey }), again = await daemon.start(body, { operationKey });
    expect((again.data as PromptRunView).id).toBe((first.data as PromptRunView).id);
    expect((await daemon.start(body, { operationKey, name: "Other" })).status).toBe(409);
    await daemon.finished((first.data as PromptRunView).id); expect(daemon.prompts).toHaveLength(1);
  });
  test("calls run in small groups, and prompt runs one after another", async () => {
    await open();
    daemon.answer(() => ({ text: "Order", hold: Bun.sleep(25) }));
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(6)));
    const ids = (await Promise.all([daemon.start(body), daemon.start(body)])).map(item => (item.data as PromptRunView).id);
    for (const id of ids) await daemon.finished(id);
    expect(daemon.prompts).toHaveLength(12); expect(daemon.peak).toBeGreaterThan(1); expect(daemon.peak).toBeLessThanOrEqual(3);
  });
  test("stopping sends nothing more, grades nothing and keeps the answers that arrived", async () => {
    await open();
    daemon.answer(prompt => prompt === "question 1" ? { text: "Order" } : { hold: new Promise(() => {}) });
    const started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(6)))), id = (started.data as PromptRunView).id;
    await daemon.poll(() => daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`), run => run.cases[0].status === "completed" && daemon.prompts.length >= 3);
    const stopped = await daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}/cancel`, {});
    expect(stopped.status).toBe("cancelled");
    const sent = daemon.prompts.length; await Bun.sleep(100);
    const run = await daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`);
    expect(daemon.prompts).toHaveLength(sent); expect(run).toMatchObject({ status: "cancelled", experimentId: null });
    expect(run.cases[0]).toMatchObject({ status: "completed", runId: expect.any(String) });
    expect(run.cases.some(item => item.status === "running" || item.status === "notStarted")).toBe(false);
    expect(await daemon.ok<unknown[]>("/api/evaluations/experiments")).toEqual([]);
    expect(spend().every(row => row.status === "settled")).toBe(true);
  });
  test("a restart interrupts the run, charges the open call in full and sends nothing again", async () => {
    await open();
    daemon.answer(prompt => prompt === "question 1" ? { text: "Order" } : { hold: new Promise(() => {}) });
    const started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(5)))), id = (started.data as PromptRunView).id;
    await daemon.poll(() => daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`), run => run.cases[0].status === "completed" && daemon.prompts.length >= 3);
    await daemon.restart(); const sent = daemon.prompts.length; await Bun.sleep(100);
    const run = await daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`);
    expect(run).toMatchObject({ status: "interrupted", experimentId: null }); expect(daemon.prompts).toHaveLength(sent);
    expect(run.costUnknownCalls).toBeGreaterThan(0); expect(run.costUsd).toBeNull();
    expect(run.cases.some(item => item.status === "running" || item.status === "notStarted")).toBe(false);
  });
  test("a clear in the middle writes nothing afterwards and keeps only identities and spending", async () => {
    await open();
    const marker = "MARKER-7f3a", held = Promise.withResolvers<void>();
    daemon.answer(prompt => prompt.includes("question 1") ? { text: `Order ${marker}` } : { text: `Order ${marker}`, hold: held.promise });
    const operationKey = randomUUID(), body = daemon.request(await daemon.prompt(`${marker} {{question}}`, marker), await daemon.dataset(cases(4)));
    const started = await daemon.start(body, { operationKey, name: marker }), id = (started.data as PromptRunView).id;
    await daemon.poll(() => daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`), run => run.cases[0].status === "completed" && daemon.prompts.length >= 3);
    await daemon.ok("/api/clear", {}); held.resolve(); await Bun.sleep(100);
    expect(count("runs")).toBe(0); expect(count("evaluation_experiments")).toBe(0); expect(await runs()).toEqual([]);
    expect(getDrizzleDb().$client.query("SELECT status,record FROM prompt_runs").all()).toEqual([{ status: "cancelled", record: null }]);
    expect(spend().length).toBeGreaterThan(0);
    expect(await daemon.start(body, { operationKey, name: marker })).toMatchObject({ status: 409, data: { error: "This prompt run was removed. Start a new one." } }); expect(daemon.prompts.length).toBeLessThanOrEqual(4);
    daemon.answer(() => ({ text: "Order" }));
    const { run } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)))); expect(run.status).toBe("completed");
  });
  test("an answer that arrives after a clear is not written, and the clear waits for it", async () => {
    const held = Promise.withResolvers<void>(); let open_ = 0;
    await open({ client: { available: () => true, async execute() { open_++; await held.promise; return { output: "late", finishReason: "stop", provenance: "controlled-http-fixture", usage: {} }; } } });
    await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)))); await daemon.poll(async () => open_, value => value === 1);
    let cleared = false; const clear = daemon.ok("/api/clear", {}).then(() => { cleared = true; }); await Bun.sleep(50); expect(cleared).toBe(false);
    held.resolve(); await clear; expect(count("runs")).toBe(0); expect(getDrizzleDb().$client.query("SELECT record FROM prompt_runs").all()).toEqual([{ record: null }]);
  });
  test("a database that is locked for a moment stops all calls, keeps every charge and does not block the next run", async () => {
    await open(); const lock = new Database(getDrizzleDb().$client.filename);
    daemon.answer(prompt => { if (prompt === "question 3") { lock.exec("BEGIN IMMEDIATE"); setTimeout(() => lock.exec("ROLLBACK"), 2600); } return { text: "Order" }; });
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(12))), started = await daemon.start(body), id = (started.data as PromptRunView).id;
    const run = await daemon.poll(async () => daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`).catch(() => null), value => value?.status === "interrupted"), sent = daemon.prompts.length;
    expect(sent).toBeLessThan(8); await Bun.sleep(200); expect(daemon.prompts).toHaveLength(sent); lock.close();
    expect(run!.cases.some(item => item.status === "running" || item.status === "notStarted")).toBe(false);
    // A call that was stopped on its way counts as sent, because nobody knows whether the provider got it.
    expect(spend().length).toBeGreaterThanOrEqual(sent); expect(spend()).toHaveLength(run!.cases.filter(item => item.status !== "notSent").length); expect(spend().every(row => row.status === "settled" && row.charged > 0)).toBe(true);
    daemon.answer(() => ({ text: "Order" })); expect((await daemon.run(body)).run.status).toBe("completed");
  }, 20_000);
  test("one failing worker stops the others", async () => {
    await open(); const { $client: db } = getDrizzleDb(), body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(12)));
    db.exec("CREATE TEMP TRIGGER fail_once BEFORE INSERT ON provider_spend WHEN (SELECT count(*) FROM provider_spend)=3 BEGIN SELECT RAISE(ABORT,'disk'); END");
    // Only the worker that is free first meets the error. The other two would go on with nine cases.
    daemon.answer(() => ({ text: "Order", hold: Bun.sleep(daemon.prompts.length === 1 ? 5 : 100) }));
    const started = await daemon.start(body); await daemon.poll(async () => daemon.prompts.length, sent => sent === 3); await Bun.sleep(50); db.exec("DROP TRIGGER fail_once");
    const run = await daemon.finished((started.data as PromptRunView).id); expect(run.status).toBe("interrupted"); expect(daemon.prompts).toHaveLength(3); expect(run.cases.filter(item => item.status === "notSent")).not.toHaveLength(0);
  });
  test("a stop that meets a locked database still ends the run", async () => {
    await open(); const lock = new Database(getDrizzleDb().$client.filename); daemon.answer(() => ({ hold: new Promise(() => {}) }));
    const started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(6)))), id = (started.data as PromptRunView).id;
    await daemon.poll(async () => daemon.prompts.length, sent => sent === 3); lock.exec("BEGIN IMMEDIATE");
    // The lock outlives the wait of the first write. Everything runs in one process, so a timer has to release it.
    setTimeout(() => lock.exec("ROLLBACK"), 900); await daemon.call(`/api/evaluations/prompt-runs/${id}/cancel`, {});
    const run = await daemon.finished(id); lock.close();
    expect(run.status).toBe("cancelled"); expect(run.cases.every(item => item.status === "failed" || item.status === "notSent")).toBe(true); expect(daemon.prompts).toHaveLength(3);
  }, 20_000);
  test("an answer that is saved but cannot be graded says so", async () => {
    await open({ client: { available: () => true, async execute() { return { output: "\u001b".repeat(12_000), finishReason: "stop", provenance: "controlled-http-fixture", usage: {} }; } } });
    const { run } = await daemon.run(daemon.request(await daemon.prompt("Say {{question}}"), await daemon.dataset([{ name: "Odd", input: "\u001b".repeat(11500), rules }]), { variables: { question: { from: "text", text: "hi" } } }));
    expect(run).toMatchObject({ experimentId: null, note: expect.stringContaining("could not be graded") }); expect(run.cases[0]).toMatchObject({ status: "completed", reason: expect.stringContaining("storage limit") });
  });
  test("nothing starts while the workspace is being cleared", async () => {
    const held = Promise.withResolvers<void>(); let calls = 0;
    await open({ client: { available: () => true, async execute() { calls++; await held.promise; throw new Error("late"); } } });
    const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1))); await daemon.start(body); await daemon.poll(async () => calls, value => value === 1);
    const clear = daemon.ok("/api/clear", {}); await Bun.sleep(30); expect(await daemon.start(body)).toMatchObject({ status: 409, data: { error: expect.stringContaining("cleared") } }); held.resolve(); await clear;
  });
  test("a full queue of experiments is waited for, so paid answers are graded", async () => {
    await open(); const full = () => { throw new EvaluationError("Too many experiments are waiting. Wait for one to finish.", 409); };
    const spy = spyOn(EvaluationService.prototype, "enqueue").mockImplementationOnce(full).mockImplementationOnce(full);
    try { const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)))); expect(experiment!.summary.pass).toBe(1); expect(spy).toHaveBeenCalledTimes(3); } finally { spy.mockRestore(); }
  });
  test.each(["cancel", "clear"])("a %s while the experiments are full leaves no experiment behind", async how => {
    await open(); const spy = spyOn(EvaluationService.prototype, "enqueue").mockImplementationOnce(() => { throw new EvaluationError("Too many experiments are waiting. Wait for one to finish.", 409); });
    try {
      const started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)))), id = (started.data as PromptRunView).id;
      await daemon.poll(async () => spy.mock.calls.length, calls => calls === 1); await daemon.ok(how === "cancel" ? `/api/evaluations/prompt-runs/${id}/cancel` : "/api/clear", {}); await Bun.sleep(700);
      expect(spy).toHaveBeenCalledTimes(1); expect(getDrizzleDb().$client.query("SELECT count(*) n FROM evaluation_experiments").get()).toEqual({ n: 0 });
    } finally { spy.mockRestore(); }
  });
  test("stopping reports what the open calls may have cost", async () => {
    await open(); daemon.answer(() => ({ hold: new Promise(() => {}) }));
    const started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(3)))), id = (started.data as PromptRunView).id;
    await daemon.poll(async () => daemon.prompts.length, sent => sent === 3);
    const stopped = await daemon.ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}/cancel`, {});
    expect(stopped).toMatchObject({ status: "cancelled", costUsd: null, costUnknownCalls: 3 }); expect(stopped.chargedUsd).toBeGreaterThan(0);
  });
  test("a sixth waiting run is refused", async () => {
    await open(); daemon.answer(() => ({ hold: new Promise(() => {}) })); const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)));
    for (let i = 0; i < 5; i++) expect((await daemon.start(body)).status).toBe(202);
    expect(await daemon.start(body)).toMatchObject({ status: 409, data: { error: expect.stringContaining("already waiting") } });
  });
  test("a stopped run gives its place in the queue back", async () => {
    await open(); daemon.answer(() => ({ hold: new Promise(() => {}) })); const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1))), ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(((await daemon.start(body)).data as PromptRunView).id);
    await daemon.ok(`/api/evaluations/prompt-runs/${ids[4]}/cancel`, {}); expect((await daemon.start(body)).status).toBe(202); expect((await daemon.start(body)).status).toBe(409);
  });
  test("an answer that arrives after a stop is charged, but not saved", async () => {
    const late = Promise.withResolvers<void>(); let calls = 0;
    await open({ client: { available: () => true, async execute() { calls++; await late.promise; return { output: "Order", finishReason: "stop", provenance: "controlled-http-fixture", usage: {} }; } } });
    const started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)))), id = (started.data as PromptRunView).id;
    await daemon.poll(async () => calls, value => value === 1); await daemon.ok(`/api/evaluations/prompt-runs/${id}/cancel`, {}); late.resolve();
    await daemon.poll(async () => spend(), rows => rows.every(row => row.status === "settled")); await Bun.sleep(50);
    expect(spend()[0].charged).toBeGreaterThan(0); expect((await daemon.finished(id)).cases[0]).toMatchObject({ status: "failed", runId: null }); expect(getDrizzleDb().$client.query("SELECT count(*) n FROM runs").get()).toEqual({ n: 0 });
  });
  test("only the newest hundred runs keep their record", async () => {
    await open(); const body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1))), { run } = await daemon.run(body), db = getDrizzleDb().$client;
    for (let i = 1; i <= 99; i++) db.query("INSERT INTO prompt_runs(id,operation_key,request_digest,status,record,created_at) SELECT ?,?,request_digest,'completed',record,created_at+1 FROM prompt_runs WHERE id=?").run(randomUUID(), randomUUID(), run.id);
    expect((await daemon.call(`/api/evaluations/prompt-runs/${run.id}`)).status).toBe(200); await daemon.run(body);
    expect((await daemon.call(`/api/evaluations/prompt-runs/${run.id}`)).status).toBe(404); expect(db.query("SELECT count(*) n FROM prompt_runs WHERE record IS NULL").get()).toEqual({ n: 1 });
  });
  test("a key pasted into a name is not kept", async () => {
    await open(); const key = `sk-proj-${"a1B2".repeat(10)}`, body = daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)));
    const { run } = await daemon.run(body, { name: `Try ${key}` }); expect(JSON.stringify(run)).not.toContain(key); expect(JSON.stringify(getDrizzleDb().$client.query("SELECT record FROM prompt_runs").get())).not.toContain(key);
  });
  test.each([["gpt-4.1", 0.7], ["gpt-6.1-terra", null]])("the trace of %s names only a temperature that was sent", async (model, expected) => {
    await open(); const { run } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(1)), { target: { provider: "openai", model }, options: { maxOutputTokens: 100, temperature: 0.7 } }));
    expect(getDrizzleDb().$client.query(`SELECT json_extract(attributes,'$."gen_ai.request.temperature"') value FROM spans WHERE run_id=? AND span_type='LLM_GENERATION'`).get(run.cases[0].runId)).toEqual({ value: expected });
  });
  test("runs of one prompt stay in its list however many others there are", async () => {
    await open(); const prompt = await daemon.prompt("{{question}}"), dataset = await daemon.dataset(cases(1)), { run } = await daemon.run(daemon.request(prompt, dataset)), { database } = { database: getDrizzleDb().$client };
    for (let i = 0; i < 60; i++) database.query("INSERT INTO prompt_runs(id,operation_key,request_digest,status,record,created_at) SELECT ?,?,request_digest,'completed',json_set(record,'$.request.promptId','other'),created_at+1 FROM prompt_runs WHERE id=?").run(randomUUID(), randomUUID(), run.id);
    expect((await runs()).some(item => item.id === run.id)).toBe(false);
    expect((await daemon.ok<PromptRunView[]>(`/api/evaluations/prompt-runs?promptId=${prompt.id}`)).map(item => item.id)).toEqual([run.id]);
  });
  test("when no case gets an answer there is no experiment", async () => {
    await open(); daemon.answer(() => ({ status: 429 }));
    const { run, experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset(cases(2))));
    expect(run).toMatchObject({ status: "completed", experimentId: null, costUsd: 0, note: expect.stringContaining("No case got an answer") }); expect(experiment).toBeNull();
  });
  test("a dataset deleted during the run leaves the answers and says why there is no experiment", async () => {
    await open(); const held = Promise.withResolvers<void>(); daemon.answer(() => ({ text: "Order", hold: held.promise }));
    const dataset = await daemon.dataset(cases(1)), started = await daemon.start(daemon.request(await daemon.prompt("{{question}}"), dataset));
    await daemon.poll(async () => daemon.prompts.length, sent => sent === 1);
    await daemon.call(`/api/evaluations/datasets/${dataset.datasetId}`, undefined, "DELETE"); held.resolve();
    const run = await daemon.finished((started.data as PromptRunView).id);
    expect(run).toMatchObject({ status: "completed", experimentId: null, note: expect.any(String) }); expect(run.cases[0].runId).not.toBeNull();
  });
});
