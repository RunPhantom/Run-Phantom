import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { once } from "node:events";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationExtensions, type EvaluationExtensions } from "../src/evaluations/extensions";
import { createBExtension } from "../src/evaluations/extensions/b";
import { estimateJudges } from "../src/evaluations/judge-estimate";
import { takeBack } from "../src/evaluations/late-steps";
import { judgeInputs } from "../src/evaluations/judge-request";
import { judgeKeyFor } from "../src/evaluations/judge-reuse";
import { planRegrade, startRegrade } from "../src/evaluations/regrade";
import type { DatasetRevision, Experiment, JudgeEstimate, JudgeTrial, JudgeTrialPreview, RubricRule, Snapshot } from "../src/evaluations/protocol";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, pendingCase, type EvaluationService } from "../src/evaluations/service";
import { createSpendLedger, PRICE_UNKNOWN, type SpendLedger } from "../src/evaluations/spend";
import * as store from "../src/evaluations/store";
import { RUNPHANTOM_SECRET_STORE_PATH_ENV } from "../src/secret-store";
import { answers, context, INPUT, openai, provider, rule, snapshot, type Met } from "./helpers/evaluation-w3-b";

const names = ["RUNPHANTOM_DB_PATH", "OPENAI_API_KEY", "RUNPHANTOM_OPENAI_API_KEY", RUNPHANTOM_SECRET_STORE_PATH_ENV];
const saved = new Map(names.map(name => [name, process.env[name]])), realFetch = globalThis.fetch;
let directory: string, service: EvaluationService, spend: SpendLedger, extensions: EvaluationExtensions, server: Server, base: string;
let firstRow = 0, sent: ReturnType<typeof provider>["sent"], reply: () => Response | Promise<Response>;
const sql = () => getDrizzleDb().$client;
beforeAll(() => {
  directory = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-w3-b-")); closeDb();
  for (const name of names) delete process.env[name];
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "owner.db"); process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = path.join(directory, "secrets.json"); process.env.OPENAI_API_KEY = "synthetic-lane-b-key";
  getDrizzleDb();
});
async function boot() {
  service = createEvaluationService(); spend = createSpendLedger(sql(), { providerCeilings: { openai: 0, anthropic: 0 } });
  extensions = createEvaluationExtensions({ database: sql(), evaluations: service, spend, authority: { capture: () => Symbol(), assertCurrent() {} }, waitForTraces: async () => new Map() }, [createBExtension]);
  const app = express(); app.use(express.json()); app.use("/api/evaluations", createEvaluationRouter(service, undefined, extensions));
  server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/evaluations`;
}
beforeEach(async () => {
  clearAll(); reply = () => openai(answers("yes", "yes"));
  // Spending is kept through a clear, so each test counts only its own.
  firstRow = (sql().query("SELECT coalesce(max(rowid),0) id FROM provider_spend").get() as { id: number }).id;
  const stub = provider(() => reply()); sent = stub.sent;
  globalThis.fetch = ((url: string, init: RequestInit) => String(url).startsWith("https://") ? stub.fetch(url, init) : realFetch(url, init)) as typeof fetch;
  await boot();
});
afterEach(async () => { globalThis.fetch = realFetch; await extensions.close(); service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
afterAll(() => { closeDb(); for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value; rmSync(directory, { recursive: true, force: true }); });

async function api<T>(pathname: string, body?: unknown): Promise<{ status: number; body: T & { error?: string } }> {
  const response = await realFetch(base + pathname, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T & { error?: string } };
}
function dataset(rules: RubricRule[][], extras: object = {}): DatasetRevision {
  const { datasetId } = service.createDataset({ name: "Refunds" });
  return service.updateDataset(datasetId, { expectedVersion: 1, cases: rules.map((list, index) => ({ name: `Case ${index + 1}`, input: INPUT, rules: list, ...extras })) });
}
const LIMIT = { maxCalls: 50, maxCostUsd: 1 };
/** Experiments of the daemon take frozen evidence, so these tests need no captured trace. */
async function graded(revision: DatasetRevision, options: object = {}, runs: (index: number) => Snapshot = index => snapshot(`run-${index}`)): Promise<Experiment> {
  const { experiment, finished } = service.enqueue({ name: "Graded", revision, origin: { derivedFrom: { experimentId: "source", mode: "rules", removedCases: [] } }, judgeConsent: LIMIT,
    results: revision.cases.map((item, index) => { const run = runs(index); return pendingCase(item, run.runId, run); }), ...options });
  await finished; return service.getExperiment(experiment.id);
}
const rows = () => sql().query("SELECT purpose,status,held_microusd held,charged_microusd charged,reserved_microusd reserved,cost_known known FROM provider_spend WHERE rowid>? ORDER BY rowid").all(firstRow) as Array<{ purpose: string; status: string; held: number; charged: number; reserved: number; known: number }>;
async function until(check: () => boolean | Promise<boolean>) { for (let i = 0; i < 400; i++) { if (await check()) return; await Bun.sleep(5); } throw new Error("Timed out"); }

describe("limits", () => {
  test("the real cost is recorded, and the answers are saved with the steps", async () => {
    reply = () => openai([{ id: "R1", note: "The policy was never read", step: 3, met: "no" }, { id: "R2", note: "One refund", step: 3, met: "yes" }]);
    const { results: [result], summary } = await graded(dataset([[rule()]]));
    expect(result.checks[0]).toMatchObject({ status: "fail", evaluatorVersion: "rubric:3", spanIds: ["run-0-refund"], requirements: [{ id: "policy", met: "no", note: "The policy was never read", spanId: "run-0-refund" }, { id: "once" }] });
    // 1,000 input tokens at $0.10 and 100 output tokens at $0.50 per million.
    expect(rows()).toMatchObject([{ purpose: "judge", status: "settled", charged: 150, known: 1 }]);
    expect(summary.judgeSpend?.costUsd).toBeCloseTo(.00015);
  });
  test("ten calls at once against a limit that fits three send three", async () => {
    await graded(dataset([[rule()]])); sent.length = 0;
    const gate = Promise.withResolvers<void>();
    reply = async () => { await gate.promise; return openai(answers("yes", "yes"), null); };
    const hooks = service as unknown as { hooks: { consent(consent: object, id: string, rules: RubricRule[]): (...args: unknown[]) => Promise<{ status: string; reason: string }> } };
    const [{ reserved }] = rows(), judge = hooks.hooks.consent({ maxCalls: 50, maxCostUsd: reserved * 3 / 1_000_000 }, "operation", [rule()]);
    const calls = Array.from({ length: 10 }, () => judge(rule(), snapshot(), INPUT));
    await until(() => sent.length >= 3); await Bun.sleep(20);
    expect(sent).toHaveLength(3);
    gate.resolve();
    const results = await Promise.all(calls);
    expect(results.filter(item => item.reason === "Cost limit reached before this check")).toHaveLength(7);
    expect(results.filter(item => item.status === "pass")).toHaveLength(3);
    // No usage came back, so each call is charged in full.
    expect(spend.operation("operation")).toEqual({ chargedMicrousd: reserved * 3, heldMicrousd: 0, unknownCostCalls: 3 });
  }, 20_000);
  test("the call limit covers every pass of a batch together", async () => {
    const revision = dataset([[rule()], [rule()]]), consent = { maxCalls: 3, maxCostUsd: 1 };
    const passes = [];
    for (const pass of [1, 2]) passes.push(await graded(revision, { origin: { batch: { id: "batch", pass, passes: 2, minPassing: 2 } }, judgeConsent: consent }));
    expect(sent).toHaveLength(3);
    expect(passes[1].results[1].checks[0]).toMatchObject({ status: "inconclusive", reason: "Call limit reached before this check" });
    await graded(revision, { judgeConsent: consent });
    expect(sent).toHaveLength(5);
  });
  test("a restart does not reset the call limit of an operation", async () => {
    const revision = dataset([[rule()], [rule()]]), options = { origin: { batch: { id: "resumed", pass: 1, passes: 2, minPassing: 2 } }, judgeConsent: { maxCalls: 2, maxCostUsd: 1 } };
    await graded(revision, options); await extensions.close(); service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await boot();
    await graded(revision, { ...options, origin: { batch: { ...options.origin.batch, pass: 2 } } });
    expect(sent).toHaveLength(2);
  });
  test("a model without a price is refused for experiments, batches, regrades and trials, before anything is stored", async () => {
    const unpriced = rule({ model: "gpt-6-nobody-priced" }), revision = dataset([[unpriced]]), run = snapshot();
    const draft = { datasetId: revision.datasetId, name: "Run", assignments: [{ caseId: revision.cases[0].id, runId: "run" }], judgeConsent: LIMIT };
    expect(await api("/experiments", draft)).toMatchObject({ status: 400, body: { error: PRICE_UNKNOWN } });
    for (const origin of [{ batch: { id: "b", pass: 1, passes: 1, minPassing: 1 } }, { derivedFrom: { experimentId: "e", mode: "rules" as const, removedCases: [] } }]) {
      expect(() => service.enqueue({ name: "Run", revision, results: [pendingCase(revision.cases[0], "run", run)], origin, judgeConsent: LIMIT })).toThrow(PRICE_UNKNOWN);
    }
    expect(store.listExperiments()).toEqual([]);
    const { id } = await graded(dataset([[rule()]])); await api(`/experiments/${id}/reviews`, { caseId: service.getExperiment(id).results[0].caseId, rating: "pass" }); sent.length = 0;
    expect(await api("/judge-trials", { rule: unpriced, experimentIds: [id], judgeConsent: LIMIT, operationKey: "one" })).toMatchObject({ status: 400, body: { error: PRICE_UNKNOWN } });
    expect(sent).toHaveLength(0); expect(rows()).toHaveLength(1);
  });
  test("a check that sends tool steps needs a limit, not only permission", () => {
    const revision = dataset([[rule()]]), results = [pendingCase(revision.cases[0], "run", snapshot())], origin = { derivedFrom: { experimentId: "e", mode: "rules" as const, removedCases: [] } };
    for (const allowModelJudges of [true, undefined]) expect(() => service.enqueue({ name: "Run", revision, results, origin, allowModelJudges })).toThrow();
    expect(() => service.updateDataset(revision.datasetId, { expectedVersion: 2, cases: [{ name: "Case", input: INPUT, rules: [rule({ evidence: { expectedAnswer: true } })] }] })).toThrow("expected answer");
  });
  test("an older rubric under a limit is priced and gets a key", async () => {
    reply = () => Response.json({ model: "gpt-4.1", service_tier: "default", usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } }, choices: [{ message: { role: "assistant", content: '{"score":0.9,"reason":"Fine"}' }, finish_reason: "stop" }] });
    const old: RubricRule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite?", threshold: .8 };
    const { results: [{ checks: [check] }] } = await graded(dataset([[old]]));
    expect(check).toMatchObject({ status: "pass", evaluatorVersion: "rubric:2" }); expect(check.judgeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(rows()[0].charged).toBe(280);
  });
  test("a daemon killed during a call charges the whole reservation at the next start", async () => {
    const file = path.join(directory, "crash.db"), child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "helpers/evaluation-w3-b-crash.ts")], {
      cwd: path.resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH, HOME: directory, RUNPHANTOM_DB_PATH: file, OPENAI_API_KEY: "synthetic", [RUNPHANTOM_SECRET_STORE_PATH_ENV]: path.join(directory, "none.json") } });
    const reader = child.stdout.getReader(); let text = "";
    while (!text.includes("sent")) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
    expect(text).toContain("sent");
    child.kill("SIGKILL"); await child.exited;
    const { Database } = await import("bun:sqlite"), db = new Database(file);
    try {
      const before = db.query("SELECT status,reserved_microusd reserved,charged_microusd charged FROM provider_spend").get() as { status: string; reserved: number; charged: number };
      expect(before).toMatchObject({ status: "held", charged: 0 });
      expect(createSpendLedger(db, { providerCeilings: { openai: 0, anthropic: 0 } }).operation("crash")).toEqual({ chargedMicrousd: before.reserved, heldMicrousd: 0, unknownCostCalls: 1 });
    } finally { db.close(); }
  }, 20_000);
});

describe("reusing an answer", () => {
  const again = { reuseJudgeResults: true as const };
  test("identical evidence asks nothing and keeps the original date and source", async () => {
    reply = () => openai([{ id: "R1", note: "Read first", step: 2, met: "yes" }, { id: "R2", note: "One", step: 3, met: "yes" }]);
    const revision = dataset([[rule()]]), first = await graded(revision), second = await graded(revision, again, () => snapshot("another"));
    expect(sent).toHaveLength(1);
    const [check] = second.results[0].checks;
    expect(check).toMatchObject({ status: "pass", reusedFrom: { experimentId: first.id, judgedAt: first.completedAt! } });
    expect(first.results[0].checks[0].sent).toBe(true); expect(check.sent).toBeUndefined();
    expect(check.usage).toBeUndefined(); expect(second.summary.judgeSpend).toBeUndefined();
    // Steps are those of this run, not of the run that was judged.
    expect(check.requirements!.map(item => item.spanId)).toEqual(["another-lookup", "another-refund"]);
    const third = await graded(revision, again);
    expect(third.results[0].checks[0].reusedFrom).toEqual({ experimentId: first.id, judgedAt: first.completedAt! });
    await graded(revision); expect(sent).toHaveLength(2);
  });
  test("one changed byte asks again", async () => {
    await graded(dataset([[rule()]])); let asked = sent.length;
    const changed = async (next: RubricRule, run = snapshot("run-0"), extras = {}) => { await graded(dataset([[next]], extras), again, () => run); expect(sent.length).toBe(++asked); };
    const run = (edit: (value: Snapshot) => void) => { const value = snapshot("run-0"); edit(value); return value; };
    await changed(rule(), run(value => { value.output.value += "."; }));
    await changed(rule(), run(value => { (value.tools[1].result!.value as { ok: boolean }).ok = false; }));
    await changed(rule(), run(value => { (value.tools[1].arguments!.value as { amountUsd: number }).amountUsd = 130; }));
    await changed(rule(), run(value => { value.context = context(["Other rules"]); }));
    await changed(rule({ model: "gpt-6.2-sol" })); await changed(rule({ reasoning: "low" })); await changed(rule({ evidence: { toolPath: true } }));
    await changed(rule({ requirements: [rule().requirements![0], { id: "once", text: "The order was refunded at most once!" }] }));
    await changed(rule({ evidence: { ...rule().evidence, expectedAnswer: true } }), undefined, { expectedAnswer: "One refund" });
  });
  test("a renamed requirement keeps its answer under the new name", async () => {
    reply = () => openai(answers("no", "yes")); await graded(dataset([[rule()]]));
    const renamed = rule({ requirements: rule().requirements!.map(item => ({ ...item, id: `new-${item.id}` })) }), { results: [{ checks: [check] }] } = await graded(dataset([[renamed]]), again);
    expect(sent).toHaveLength(1); expect(check).toMatchObject({ status: "fail", reason: "1 of 2 requirements met. Not met: “The refund policy was checked before the refund”.", requirements: [{ id: "new-policy" }, { id: "new-once" }] });
  });
  test("a score is compared with the threshold of the new check", async () => {
    reply = () => Response.json({ model: "gpt-4.1", service_tier: "default", usage: { prompt_tokens: 1, completion_tokens: 1 }, choices: [{ message: { role: "assistant", content: '{"score":0.7,"reason":"Fine"}' }, finish_reason: "stop" }] });
    const old: RubricRule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite?", threshold: .5 };
    await graded(dataset([[old]]));
    expect((await graded(dataset([[{ ...old, threshold: .8 }]]), again)).results[0].checks[0]).toMatchObject({ status: "fail", score: .7, expected: { threshold: .8 } });
    expect(sent).toHaveLength(1);
  });
  test("a score never carries over to a run that could not be judged itself", async () => {
    reply = () => Response.json({ model: "gpt-4.1", usage: { prompt_tokens: 1, completion_tokens: 1 }, choices: [{ message: { role: "assistant", content: '{"score":1,"reason":"Fine"}' }, finish_reason: "stop" }] });
    const revision = dataset([[{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite?", threshold: .5 }]]); await graded(revision);
    for (const edit of [(run: Snapshot) => { run.complete = false; }, (run: Snapshot) => { run.output.complete = false; }]) {
      const experiment = await graded(revision, again, () => { const run = snapshot("run-0"); edit(run); return run; });
      expect(experiment).toMatchObject({ verdict: "inconclusive", summary: { pass: 0 } }); expect(experiment.results[0].checks[0].reusedFrom).toBeUndefined();
    }
    expect(sent).toHaveLength(1);
  });
  test("an old answer, an undecided one, a deleted source and a local model are never reused", async () => {
    reply = () => openai(answers("unknown", "yes")); const revision = dataset([[rule()]]);
    await graded(revision); await graded(revision, again); expect(sent).toHaveLength(2);
    reply = () => openai(answers("yes", "yes")); const { id } = await graded(revision);
    sql().query("UPDATE evaluation_judge_index SET judged_at=?").run(Date.now() - 31 * 86_400_000);
    await graded(revision, again); expect(sent).toHaveLength(4);
    sql().query("DELETE FROM evaluation_experiments").run();
    expect(sql().query("SELECT count(*) n FROM evaluation_judge_index").get()).toEqual({ n: 0 });
    await graded(revision, again); expect(sent).toHaveLength(5); expect(id).toBeString();
    expect(judgeKeyFor(rule({ provider: "local", model: "llama" }), pendingCase(revision.cases[0], "run", snapshot()))).toBeNull();
  });
});

describe("trying a rubric on reviewed cases", () => {
  const revised = rule({ requirements: [{ id: "policy", text: "The policy was read first." }] });
  async function reviewed(human: Array<"pass" | "fail" | null>, before: Met[]): Promise<Experiment> {
    let index = 0; reply = () => openai(answers(before[index++], "yes"));
    const experiment = await graded(dataset(human.map(() => [rule()])));
    for (const [at, rating] of human.entries()) if (rating) service.addReview(experiment.id, { caseId: experiment.results[at].caseId, rating });
    sent.length = 0; return experiment;
  }
  const start = (experiment: Experiment, changes: object = {}) => api<JudgeTrial>("/judge-trials", { rule: revised, experimentIds: [experiment.id], judgeConsent: LIMIT, operationKey: "one", ...changes });
  const ended = async (id: string) => { let trial!: JudgeTrial; await until(async () => { trial = (await api<JudgeTrial>(`/judge-trials/${id}`)).body; return trial.status !== "running"; }); return trial; };
  test("shows wrong passes and wrong fails before and after, and changes nothing else", async () => {
    const experiment = await reviewed(["fail", "pass", "fail", "pass", null], ["yes", "no", "no", "unknown", "yes"]);
    const before = JSON.stringify([service.getExperiment(experiment.id), store.getRevision(experiment.datasetId)]);
    const { body: preview } = await api<JudgeTrialPreview>("/judge-trials/preview", { rule: revised, experimentIds: [experiment.id] });
    expect(preview).toMatchObject({ eligible: 4, calls: 4, skipped: [{ reason: "notReviewed", count: 1 }] }); expect(preview.estimatedCostUsd).toBeGreaterThan(0);
    expect(sent).toHaveLength(0);
    const byCase = new Map([["Case 1", "no"], ["Case 2", "yes"], ["Case 3", "yes"], ["Case 4", "yes"]] as Array<[string, Met]>); let at = 0;
    reply = () => openai(answers([...byCase.values()][at++]));
    const started = await start(experiment); expect(started.status).toBe(202);
    const trial = await ended(started.body.id);
    expect(trial).toMatchObject({ status: "completed", costUnknownCalls: 0, before: { compared: 4, agree: 1, falsePass: 1, falseFail: 1, inconclusive: 1 }, after: { compared: 4, agree: 3, falsePass: 1, falseFail: 0, inconclusive: 0 } });
    expect(trial.cases.map(item => [item.caseName, item.human, item.before, item.after])).toEqual([["Case 1", "fail", "pass", "fail"], ["Case 2", "pass", "fail", "pass"], ["Case 3", "fail", "fail", "pass"], ["Case 4", "pass", "inconclusive", "pass"]]);
    expect(trial.costUsd).toBeCloseTo(4 * .00015); expect(rows().filter(row => row.purpose === "rubricTrial")).toHaveLength(4);
    expect(JSON.stringify([service.getExperiment(experiment.id), store.getRevision(experiment.datasetId)])).toBe(before);
    // The same request again is the same trial, and another one cannot take its key.
    expect((await start(experiment)).body.id).toBe(trial.id); expect(sent).toHaveLength(4);
    expect((await start(experiment, { judgeConsent: { maxCalls: 1, maxCostUsd: 1 } })).status).toBe(409);
  });
  test("the newest rating counts, and only a case whose sole check is a judge", async () => {
    const experiment = await reviewed(["fail"], ["yes"]); service.addReview(experiment.id, { caseId: experiment.results[0].caseId, rating: "pass" });
    reply = () => openai(answers("yes")); expect((await ended((await start(experiment)).body.id)).cases[0].human).toBe("pass");
    const two = await graded(dataset([[rule(), rule()]])); service.addReview(two.id, { caseId: two.results[0].caseId, rating: "pass" });
    expect((await api<JudgeTrialPreview>("/judge-trials/preview", { rule: revised, experimentIds: [two.id] })).body).toMatchObject({ eligible: 0, skipped: [{ reason: "severalChecks", count: 1 }] });
    expect((await start(two, { operationKey: "two" })).status).toBe(400);
  });
  test("a limit stops it part way, and the rest is undecided", async () => {
    const experiment = await reviewed(["pass", "pass", "pass"], ["yes", "yes", "yes"]); reply = () => openai(answers("yes"));
    const trial = await ended((await start(experiment, { judgeConsent: { maxCalls: 1, maxCostUsd: 1 } })).body.id);
    expect(sent).toHaveLength(1); expect(trial).toMatchObject({ status: "completed", after: { agree: 1, inconclusive: 2 } });
    expect(trial.cases.filter(item => item.reason === "Call limit reached before this check")).toHaveLength(2);
  });
  test("a start is refused when the reviews changed since they were shown", async () => {
    const experiment = await reviewed(["pass", null], ["yes", "yes"]); reply = () => openai(answers("yes"));
    const { selectionTag } = (await api<JudgeTrialPreview>("/judge-trials/preview", { rule: revised, experimentIds: [experiment.id] })).body;
    service.addReview(experiment.id, { caseId: experiment.results[1].caseId, rating: "fail" });
    expect(await start(experiment, { selectionTag })).toMatchObject({ status: 409, body: { error: "The reviewed cases changed. Check them again before starting." } }); expect(sent).toHaveLength(0);
    const next = (await api<JudgeTrialPreview>("/judge-trials/preview", { rule: revised, experimentIds: [experiment.id] })).body.selectionTag;
    expect((await ended((await start(experiment, { selectionTag: next })).body.id)).status).toBe("completed");
  });
  test("stopping, a clear and a restart never end as completed", async () => {
    const experiment = await reviewed(["pass", "pass", "pass", "pass"], ["yes", "yes", "yes", "yes"]); reply = () => new Promise<Response>(() => {});
    const first = (await start(experiment)).body.id; await until(() => sent.length === 3);
    expect((await start(experiment, { operationKey: "other" })).status).toBe(409);
    const cancelled = (await api<JudgeTrial>(`/judge-trials/${first}/cancel`, {})).body;
    expect(cancelled.status).toBe("cancelled"); expect(cancelled.costUnknownCalls).toBe(3); expect(cancelled.cases.map(item => item.reason).sort()).toEqual(["Model judge was cancelled", "Model judge was cancelled", "Model judge was cancelled", "Stopped before this case"]); expect(cancelled.after.agree).toBe(0); await Bun.sleep(20);
    expect((await api<JudgeTrial>(`/judge-trials/${first}`)).body).toEqual(cancelled);
    await until(() => rows().every(row => row.status === "settled"));
    const second = (await start(experiment, { operationKey: "second" })).body.id;
    // A daemon that was killed leaves the row as it is.
    await extensions.close(); sql().query("UPDATE evaluation_rubric_trials SET status='running' WHERE id=?").run(second);
    service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await boot();
    expect((await api<JudgeTrial>(`/judge-trials/${second}`)).body.status).toBe("interrupted");
    sent.length = 0; const third = (await start(experiment, { operationKey: "third" })).body.id; await until(() => sent.length === 3);
    await extensions.beginClear(); clearAll(); extensions.finishClear(); await Bun.sleep(20);
    expect((await api(`/judge-trials/${third}`)).status).toBe(404);
    expect(sql().query("SELECT count(*) n FROM evaluation_rubric_trials").get()).toEqual({ n: 0 });
    expect(rows().every(row => row.status === "settled")).toBe(true);
  });
});

describe("a request that left without a recorded answer", () => {
  const restart = async () => { await extensions.close(); service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await boot(); };
  const score: RubricRule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite?", threshold: .5 };
  test.each([["requirements", rule()], ["a score", score]] as Array<[string, RubricRule]>)("cancelling says that it was sent and counts it: %s", async (_name, asked) => {
    const gate = Promise.withResolvers<Response>(); reply = () => gate.promise;
    const finished = graded(dataset([[asked], [asked], [asked], [asked], [asked]])); await until(() => sent.length === 4);
    const [{ id }] = store.listExperiments(), saved = store.getExperiment(id).results[0].checks[0];
    // It is stored before the request leaves, because a killed daemon stores nothing afterwards.
    expect(saved).toMatchObject({ sent: true, usage: { costUsd: null } });
    const cancelled = service.cancel(id); await finished;
    expect(cancelled.summary.judgeSpend).toMatchObject({ calls: 4, costUnavailableCalls: 4, costUsd: null });
    expect(cancelled.results[0].checks[0]).toMatchObject({ status: "inconclusive", sent: true, usage: { costUnavailableReason: "The request was sent, and no answer was recorded" } });
    expect(cancelled.results[4].checks[0].sent).toBeUndefined(); expect(cancelled.results[4].checks[0].usage).toBeUndefined();
    expect(service.getExperiment(id)).toEqual(cancelled);
  });
  test("a restart says the same", async () => {
    reply = () => new Promise<Response>(() => {}); void graded(dataset([[rule()]])); await until(() => sent.length === 1);
    const [{ id }] = store.listExperiments(), { data } = sql().query("SELECT data FROM evaluation_experiments WHERE id=?").get(id) as { data: string };
    await extensions.close(); service.close();
    // A killed daemon leaves the row as it was.
    sql().query("UPDATE evaluation_experiments SET data=?,status='running',completed_checks=0,completed_at=NULL WHERE id=?").run(data, id);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await boot();
    const after = service.getExperiment(id);
    expect(after).toMatchObject({ status: "completed", verdict: "inconclusive", summary: { judgeSpend: { calls: 1, costUnavailableCalls: 1 } } });
    expect(after.results[0].checks[0]).toMatchObject({ sent: true, reason: "Interrupted by daemon restart" });
  });
  test("a request that cannot be recorded is not sent", async () => {
    const revision = dataset([[rule()]]), { experiment, finished } = service.enqueue({ name: "Gone", revision, origin: { derivedFrom: { experimentId: "source", mode: "rules", removedCases: [] } }, judgeConsent: LIMIT, results: [pendingCase(revision.cases[0], "run", snapshot())] });
    sql().query("CREATE TRIGGER refuse_open BEFORE UPDATE ON evaluation_experiments WHEN NEW.data LIKE '%\"sent\":true%' BEGIN SELECT RAISE(ABORT,'disk'); END").run();
    try { await finished; } finally { sql().query("DROP TRIGGER refuse_open").run(); }
    expect(sent).toHaveLength(0); expect(rows()).toMatchObject([{ charged: 0, known: 1 }]);
    expect(service.getExperiment(experiment.id).results[0].checks[0].sent).toBeUndefined();
  });
  test("a trial that is killed counts the calls that were open", async () => {
    reply = () => openai(answers("yes", "yes")); const experiment = await graded(dataset(Array.from({ length: 5 }, () => [rule()])));
    for (const { caseId } of experiment.results) service.addReview(experiment.id, { caseId, rating: "pass" });
    sent.length = 0; reply = () => sent.length === 1 ? openai(answers("yes", "yes")) : new Promise<Response>(() => {});
    const { id } = (await api<JudgeTrial>("/judge-trials", { rule: rule(), experimentIds: [experiment.id], judgeConsent: LIMIT, operationKey: "killed" })).body; await until(() => sent.length === 4);
    const { record } = sql().query("SELECT record FROM evaluation_rubric_trials WHERE id=?").get(id) as { record: string };
    await extensions.close(); sql().query("UPDATE evaluation_rubric_trials SET status='running',record=? WHERE id=?").run(record, id); await restart();
    const trial = (await api<JudgeTrial>(`/judge-trials/${id}`)).body;
    expect(trial).toMatchObject({ status: "interrupted", costUnknownCalls: 3, after: { agree: 1, inconclusive: 4 } });
    expect(trial.cases.map(item => item.reason).filter(reason => reason === "The request was sent, and no answer was recorded")).toHaveLength(3);
    expect(trial.cases.map(item => item.reason).filter(reason => reason === "Stopped before this case")).toHaveLength(1);
  });
});

test("a result that is taken back keeps its cost and drops its answers", async () => {
  const experiment = await graded(dataset([[rule()]]));
  expect(experiment.results[0].checks[0].requirements).toHaveLength(2);
  expect(takeBack(experiment, () => true)).toBe(true);
  expect(experiment.results[0].checks[0]).toMatchObject({ status: "inconclusive", actual: null, sent: true, usage: { model: "gpt-6-luna" } }); expect(experiment.results[0].checks[0].requirements).toBeUndefined();
});

describe("before permission", () => {
  test("a trial names every case without a system prompt, also when two share a name", async () => {
    const revision = dataset([[rule()]]), bare = () => snapshot("bare", { context: context([]) }), ids: string[] = [];
    for (const run of [() => snapshot(), bare, bare]) { const experiment = await graded(revision, {}, run); service.addReview(experiment.id, { caseId: experiment.results[0].caseId, rating: "pass" }); ids.push(experiment.id); }
    expect((await api<JudgeTrialPreview>("/judge-trials/preview", { rule: rule(), experimentIds: ids })).body).toMatchObject({ eligible: 3, withoutSystemPrompt: ["Case 1", "Case 1"] });
  });
  test("without a saved key the estimate says that nothing is sent, and a trial is refused", async () => {
    const experiment = await graded(dataset([[rule()]])); service.addReview(experiment.id, { caseId: experiment.results[0].caseId, rating: "pass" }); sent.length = 0;
    delete process.env.OPENAI_API_KEY;
    try {
      const [{ snapshot: run, case: item }] = experiment.results;
      expect(estimateJudges([{ ...experiment.results[0], snapshot: run, case: item }])).toMatchObject({ calls: 0, maximumCostUsd: 0, targets: [], notSent: [{ check: 0, reason: "Model judge provider key is not configured" }] });
      const selection = { rule: rule(), experimentIds: [experiment.id] };
      expect(await api("/judge-trials/preview", selection)).toMatchObject({ status: 200, body: { eligible: 1, calls: 0, blocked: "Model judge provider key is not configured" } });
      expect(await api("/judge-trials", { ...selection, judgeConsent: LIMIT, operationKey: "no-key" })).toMatchObject({ status: 400, body: { error: "Model judge provider key is not configured" } });
    } finally { process.env.OPENAI_API_KEY = "synthetic-lane-b-key"; }
    expect(sent).toHaveLength(0); expect(await api("/judge-trials")).toMatchObject({ body: [] });
  });
  test("a score check lists what it really sends", () => {
    expect(judgeInputs({ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite?", threshold: .5 }, "rubric:2")).toEqual(["request", "messages", "response", "requirements"]);
  });
  test("a start without permission names the limit that the check needs", () => {
    const revision = dataset([[rule()]]);
    expect(() => service.enqueue({ name: "Run", revision, results: [pendingCase(revision.cases[0], "run", snapshot())], origin: { derivedFrom: { experimentId: "e", mode: "rules", removedCases: [] } } })).toThrow("needs judgeConsent");
  });
});

describe("runs with a gap in the recording", () => {
  const crash = (id = "crash") => snapshot(id, { output: { value: null, spanId: null, source: "unavailable", complete: false }, ending: "failed", nothingHidden: true });
  const no = () => openai(answers("no", "unknown"));
  test("an experiment asks, and only a failure stands", async () => {
    reply = no; expect((await graded(dataset([[rule()]]), {}, () => crash())).results[0].checks[0]).toMatchObject({ status: "fail", sent: true });
    reply = () => openai(answers("yes", "yes")); expect((await graded(dataset([[rule()]]), {}, () => crash())).results[0].checks[0]).toMatchObject({ status: "inconclusive", sent: true });
    expect(sent).toHaveLength(2); expect(rows()).toHaveLength(2);
  });
  test("the call limit holds for them as well", async () => {
    reply = no; const { results } = await graded(dataset([[rule()], [rule()]]), { judgeConsent: { maxCalls: 1, maxCostUsd: 1 } }, index => crash(`crash-${index}`));
    expect(sent).toHaveLength(1); expect(results.map(item => item.checks[0].reason).filter(reason => reason === "Call limit reached before this check")).toHaveLength(1);
  });
  test("a failure is reused for the same gap, and no answer about a whole run is", async () => {
    const revision = dataset([[rule()]]); await graded(revision); reply = no;
    const first = await graded(revision, { reuseJudgeResults: true }, () => crash()), again = await graded(revision, { reuseJudgeResults: true }, () => crash("other"));
    expect(sent).toHaveLength(2); expect(first.results[0].checks[0].reusedFrom).toBeUndefined();
    expect(again.results[0].checks[0]).toMatchObject({ status: "fail", reusedFrom: { experimentId: first.id }, reason: first.results[0].checks[0].reason });
  });
  test("a result saved when such a run was refused stays readable, is not reused, and is judged only if it was checked for hidden values", async () => {
    const revision = dataset([[rule()]]), old = await graded(revision, {}, () => crash()), reason = "Model judge requires complete, readable input and output evidence";
    const { usage: _usage, sent: _sent, requirements: _requirements, judgeKey: _judgeKey, ...check } = old.results[0].checks[0]; sent.length = 0;
    old.results[0].checks = [{ ...check, status: "inconclusive", score: null, actual: null, reason }]; old.results[0].status = "inconclusive";
    sql().query("UPDATE evaluation_experiments SET data=? WHERE id=?").run(JSON.stringify(old), old.id); sql().query("DELETE FROM evaluation_judge_index WHERE experiment_id=?").run(old.id);
    expect((await api<Experiment>(`/experiments/${old.id}`)).body.results[0].checks[0]).toMatchObject({ status: "inconclusive", reason, evaluatorVersion: "rubric:3" }); expect(service.report(old.id)).toBeDefined();
    const save = () => sql().query("UPDATE evaluation_experiments SET data=? WHERE id=?").run(JSON.stringify(old), old.id);
    // Nobody looked for hidden values in a run that was saved before, so it is not sent now either.
    delete old.results[0].snapshot.nothingHidden; save(); expect(() => planRegrade(old.id, undefined, "unfinished")).toThrow("Every check of this experiment finished."); expect(planRegrade(old.id).judge).toMatchObject({ maximumCostUsd: 0, cannotPass: [] });
    old.results[0].snapshot.nothingHidden = true; save();
    const plan = planRegrade(old.id, undefined, "unfinished"); expect(plan.judge).toMatchObject({ calls: 1, cannotPass: [{ caseName: "Case 1", check: 0 }] }); expect(plan.judge.maximumCostUsd).toBeGreaterThan(0);
    reply = no; const again = startRegrade(service, old.id, { name: "Again", version: revision.version, mode: "unfinished", judgeConsent: LIMIT, reuseJudgeResults: true });
    await until(() => service.getExperiment(again.id).status === "completed");
    expect(sent).toHaveLength(1); expect(service.getExperiment(again.id).results[0].checks[0]).toMatchObject({ status: "fail" });
  });
});

describe("the estimate", () => {
  test("lists what is sent, what is not and the most it can cost, and sends nothing", async () => {
    const revision = dataset([[rule()], [rule()], [rule({ provider: "local", model: "llama" })]]);
    sql().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('trace','trace',1,10)").run();
    sql().query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES('trace','root','agent','AGENT_ROOT','OK',?,'Done',1,10,'{}')").run(INPUT);
    // A step whose input and result were never recorded.
    sql().query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES('trace','step','root','lookup_order','TOOL_CALL','OK',2,3,'{}')").run();
    const ask = () => api<JudgeEstimate>("/judges/estimate", { datasetId: revision.datasetId, version: revision.version, assignments: revision.cases.map(item => ({ caseId: item.id, runId: "trace" })) });
    const { body } = await ask();
    // The judge is told what the step lacks, so both hosted checks are asked and counted. The local judge is not set up.
    expect(body).toMatchObject({ calls: 2, targets: [{ provider: "openai", calls: 2 }] }); expect(body.maximumCostUsd).toBeGreaterThan(0); expect(body.notSent).toMatchObject([{ caseName: "Case 3", check: 0 }]);
    expect(body.cannotPass).toMatchObject([1, 2].map(index => ({ caseName: `Case ${index}`, check: 0, reason: expect.stringContaining("No model call was recorded for the agent") })));
    const lossy = await api<Experiment>("/experiments", { datasetId: revision.datasetId, name: "Lossy", assignments: revision.cases.map(item => ({ caseId: item.id, runId: "trace" })), judgeConsent: { maxCalls: body.calls, maxCostUsd: body.maximumCostUsd } });
    await until(() => service.getExperiment(lossy.body.id).status === "completed");
    expect(rows().reduce((sum, row) => sum + row.reserved, 0)).toBe(Math.round(body.maximumCostUsd! * 1_000_000));
    // The judge met every requirement, and the run still does not pass.
    expect(service.getExperiment(lossy.body.id).results.map(item => item.checks[0])).toMatchObject([{ status: "inconclusive", requirements: [{ met: "yes" }, { met: "yes" }] }, { status: "inconclusive" }, { status: "inconclusive" }]);
    firstRow += 2;
    const plain = dataset([[rule({ evidence: {} })]]);
    const second = (await api<JudgeEstimate>("/judges/estimate", { datasetId: plain.datasetId, version: plain.version, assignments: [{ caseId: plain.cases[0].id, runId: "trace" }] })).body;
    expect(second).toMatchObject({ calls: 1, notSent: [], withoutSystemPrompt: ["Case 1"], targets: [{ provider: "openai", model: "gpt-6-luna", calls: 1, sends: ["systemPrompt", "messages", "response", "requirements"] }] });
    expect(second.maximumCostUsd).toBeGreaterThan(0); expect(second.maximumCostUsd).toBeLessThan(.02);
    const started = await api<Experiment>("/experiments", { datasetId: plain.datasetId, name: "Run", assignments: [{ caseId: plain.cases[0].id, runId: "trace" }], judgeConsent: LIMIT });
    await until(() => service.getExperiment(started.body.id).status === "completed");
    // The promised ceiling is exactly what was held.
    expect(rows()[0].reserved).toBe(Math.round(second.maximumCostUsd! * 1_000_000));
  });
});
