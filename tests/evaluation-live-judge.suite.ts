import { afterEach, beforeEach, expect, test } from "bun:test";
import { evaluateRubric } from "../src/evaluations/judge";
import type { LiveJudging, Rule } from "../src/evaluations/protocol";
import type { StandingCheckView, StandingPreview } from "../src/evaluations/standing-protocol";
import { openai } from "./helpers/evaluation-w3-b";
import { agentRoot, LiveDaemon, modelCall, root, runId, tool, totals } from "./helpers/evaluation-w3-f";

const NONE = { pass: 0, fail: 0, inconclusive: 0, missed: 0, waiting: 0, notFinished: 0 };
const api = "/api/evaluations/standing-checks";
const polite: Rule = { kind: "rubric", provider: "openai", model: "gpt-5.4-nano", rubric: "Is polite", threshold: 0.5 };
const noErrors: Rule = { kind: "errors", max: 0 };
const everyRun: LiveJudging = { samplePercent: 100, maxCallsPerDay: 50, maxCostUsdPerDay: 1 };

let live: LiveDaemon, requests: string[], score: number, refuse: number | null, hold: Promise<void> | null, priorKey: string | undefined;
beforeEach(async () => {
  priorKey = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = "synthetic-live-judge-key";
  requests = []; score = 1; refuse = null; hold = null;
  live = new LiveDaemon();
  live.judge = (rule, snapshot, input, options) => evaluateRubric(rule, snapshot, input, { ...options, fetch: (async (_url: unknown, init: RequestInit) => {
    requests.push(String(init.body));
    if (!String(init.body).includes("Is short")) await hold;
    init.signal?.throwIfAborted();
    if (refuse) return new Response(null, { status: refuse });
    return Response.json({ model: rule.model, service_tier: "default", usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } },
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ score, reason: "Said so." }), refusal: null } }] });
  }) as typeof fetch });
  await live.start();
});
afterEach(async () => { await live.dispose(); if (priorKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = priorKey; });

const create = async (rules: Rule[], judging: LiveJudging) => {
  const { status, body } = await live.call<StandingCheckView>("POST", api, { name: "Polite", agent: null, enabled: true, rules, judging });
  expect([status, body]).toMatchObject([201, { judging }]);
  return body;
};
const settle = async (done: () => boolean | Promise<boolean>) => { for (let tries = 0; tries < 200 && !await done(); tries++) await Bun.sleep(5); };
const judged = (id: string) => settle(async () => !(await live.trend(id)).waiting);

test("a run waits for the model and then has its answer, its reason and its cost", async () => {
  const { id } = await create([noErrors, polite], everyRun);
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  await live.ingest("one", [root()]);
  live.pass(2_000);
  await settle(() => requests.length === 1);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  release();
  await judged(id);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, pass: 1 });
  expect(trend.recent[0].checks).toMatchObject([{ status: "pass", source: "code" }, { status: "pass", source: "llm", score: 1, reason: "Said so." }]);
  expect(trend.judging).toMatchObject({ calls: 1, unknownCostCalls: 0 });
  expect(trend.judging!.costUsd).toBeCloseTo(0.000325, 9);
  score = 0;
  await live.ingest("two", [root()]);
  live.pass(2_000);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1, fail: 1 });
});

test("nobody pays for a run that another check already failed, or that did not finish", async () => {
  const { id } = await create([noErrors, polite], everyRun);
  await live.ingest("failed", [root(), { id: "refund", parent: "root", error: "Unavailable" }]);
  await live.ingest("open", [{ id: "lookup", parent: "root" }]);
  live.pass(300_000);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1, inconclusive: 1, notFinished: 1 });
  expect(requests).toEqual([]);
});

const written: Rule = { ...polite, model: "gpt-6-luna", threshold: 1, evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "policy", text: "The policy was read before the refund." }] };
test("a run that broke off is asked about, although no other check can pass it, and only a failure stands", async () => {
  let met = "no";
  live.judge = (rule, snapshot, input, options) => evaluateRubric(rule, snapshot, input, { ...options, fetch: (async (_url: unknown, init: RequestInit) => { requests.push(String(init.body)); return openai([{ id: "R1", note: "n", step: 0, met }]); }) as typeof fetch });
  await live.restart();
  const { id } = await create([{ kind: "output", operation: "notContains", value: "cannot" }, written], everyRun);
  const crash = () => [root("support-agent", { error: "Out of memory", attributes: agentRoot("support-agent", null) }), { id: "refund", parent: "root", at: 2, attributes: tool("issue_refund") }];
  await live.ingest("broken", crash()); live.pass(2_000); await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1 }); expect(requests).toHaveLength(1); expect(requests[0]).toContain("the run ended with an error"); expect((await live.trend(id)).judging).toMatchObject({ calls: 1 });
  met = "yes"; await live.ingest("liked", crash()); live.pass(2_000); await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1, inconclusive: 1 });
  // The same run once more is not paid for again.
  await live.ingest("liked", crash()); live.pass(2_000); await judged(id); expect(requests).toHaveLength(2);
});
test("a password in arguments that are too long to keep never leaves, also when the reply repeats it", async () => {
  live.judge = (rule, snapshot, input, options) => evaluateRubric(rule, snapshot, input, { ...options, fetch: (async (_url: unknown, init: RequestInit) => { requests.push(String(init.body)); return openai([{ id: "R1", note: "n", step: 0, met: "yes" }]); }) as typeof fetch });
  await live.restart(); const { id } = await create([written], everyRun);
  const login = (args: object, reply: string) => [root("support-agent", { attributes: agentRoot("support-agent", reply) }), { id: "login", parent: "root", at: 2, attributes: { ...tool("login"), "ai.toolCall.args": JSON.stringify(args) } }, { ...modelCall, at: 20 }];
  const note = "The customer wrote again. ".repeat(420);
  await live.ingest("leaky", login({ password: "hunter2-blue", note }, "Signed in with hunter2-blue.")); live.pass(2_000); await judged(id);
  expect(requests).toEqual([]); expect(totals(await live.trend(id))).toEqual({ ...NONE, inconclusive: 1 });
  await live.ingest("clean", login({ user: "mira", note }, "Signed in.")); live.pass(2_000); await judged(id);
  expect(requests).toHaveLength(1); expect(requests[0]).toContain("The arguments of login in step 2 were shortened.");
});
test("a model that likes a run that failed cannot make it pass", async () => {
  const { id } = await create([polite], everyRun);
  await live.ingest("failed", [root("support-agent", { error: "Out of memory" })]); live.pass(2_000); await judged(id);
  expect(requests).toHaveLength(1); expect(totals(await live.trend(id))).toEqual({ ...NONE, inconclusive: 1 });
});

test("only the chosen share is asked about, the same runs every time, and the others are in no number", async () => {
  const { id } = await create([polite], { ...everyRun, samplePercent: 30 });
  for (let index = 0; index < 40; index++) await live.ingest(`run-${index}`, [root()]);
  live.pass(60_000);
  await judged(id);
  const first = totals(await live.trend(id));
  expect(first).toEqual({ ...NONE, pass: requests.length });
  expect(requests.length).toBeGreaterThan(3);
  expect(requests.length).toBeLessThan(24);
  const before = requests.length;
  for (let index = 0; index < 40; index++) await live.ingest(`run-${index}`, [{ id: "late", parent: "root" }]);
  live.pass(60_000);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual(first);
  // The late step is nothing that this judge reads.
  expect(requests.length).toBe(before);
});

test.each([["calls", { ...everyRun, maxCallsPerDay: 2 }, 2], ["cost", { ...everyRun, maxCostUsdPerDay: 0.006 }, 1]] as const)("the limit of the day for %s stops before a call, and what it stopped counts as missed", async (limit, judging, asked) => {
  const { id } = await create([polite], judging);
  for (const name of ["a", "b", "c", "d"]) { await live.ingest(name, [root()]); live.pass(6_000); await judged(id); }
  expect(requests.length).toBeGreaterThanOrEqual(asked);
  expect(requests.length).toBeLessThan(4);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, pass: requests.length, missed: 4 - requests.length });
  expect(trend.judging!.costUsd).toBeLessThanOrEqual(judging.maxCostUsdPerDay);
  expect(trend.judging!.reached).toBe(limit);
  live.pass(86_400_000);
  const before = requests.length;
  await live.ingest("next-day", [root()]);
  live.pass(6_000);
  await judged(id);
  expect(requests.length).toBe(before + 1);
  expect((await live.trend(id)).judging).toMatchObject({ calls: 1 });
  expect((await live.trend(id)).judging).not.toHaveProperty("reached");
});

test("a restart while a model is asked loses nothing", async () => {
  const { id } = await create([polite], everyRun);
  hold = new Promise(() => {});
  await live.ingest("one", [root()]);
  live.pass(2_000);
  await settle(() => requests.length === 1);
  hold = null;
  const aborted = live.restart();
  await aborted;
  await settle(() => requests.length === 2);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
}, 20_000);

test("an answer about older steps or an older check is dropped", async () => {
  const check = await create([polite], everyRun);
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  await live.ingest("one", [root()]);
  live.pass(2_000);
  await settle(() => requests.length === 1);
  await live.ingest("one", [root("support-agent", { attributes: agentRoot("support-agent", "Refunded.") })]);
  release(); hold = null;
  await Bun.sleep(30);
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(2_000);
  await judged(check.id);
  expect(requests).toHaveLength(2);
  const { status, body } = await live.call<StandingCheckView>("PUT", `${api}/${check.id}`, { name: check.name, agent: null, enabled: true, rules: [polite], judging: { ...everyRun, maxCallsPerDay: 9 }, expectedRevision: 1, expectedTag: check.tag });
  expect([status, body.revision]).toEqual([200, 1]);
  expect((await live.call<StandingCheckView>("PUT", `${api}/${check.id}`, { name: check.name, agent: null, enabled: true, rules: [polite], judging: { ...everyRun, samplePercent: 50 }, expectedRevision: 1 })).body.revision).toBe(2);
});

test("trying a check out never asks a model, and says so", async () => {
  await live.ingest("one", [root()]);
  const draft = { name: "Try", agent: null, enabled: true, judging: everyRun };
  expect((await live.call<StandingPreview>("POST", `${api}/preview`, { ...draft, rules: [noErrors, polite] })).body).toMatchObject({ scanned: 1, pass: 1, withoutJudge: true });
  expect(await live.call<{ error: string }>("POST", `${api}/preview`, { ...draft, rules: [polite] })).toMatchObject({ status: 400, body: { error: "Trying it asks no model, and this check has nothing else to try." } });
  expect(requests).toEqual([]);
});

test("a provider that fails leaves the run unchecked with the reason, not passed", async () => {
  const { id } = await create([polite], everyRun);
  delete process.env.OPENAI_API_KEY;
  await live.ingest("one", [root()]);
  live.pass(2_000);
  await judged(id);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, inconclusive: 1 });
  expect(trend.recent).toMatchObject([{ runId: runId("one"), checks: [{ status: "inconclusive" }] }]);
});

test("the same run sent again is not paid for again, and an answer to other text is not reused", async () => {
  const { id } = await create([polite], everyRun);
  for (let times = 0; times < 3; times++) { await live.ingest("one", [root()], live.now - times); live.pass(2_000); await judged(id); }
  expect(requests).toHaveLength(1);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
  score = 0;
  await live.ingest("one", [root("support-agent", { attributes: agentRoot("support-agent", "No.") })]);
  live.pass(2_000);
  await judged(id);
  expect(requests).toHaveLength(2);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1 });
});

test("a refused call costs nothing, so the limit of the day is left for later", async () => {
  const { id } = await create([polite], { ...everyRun, maxCostUsdPerDay: 0.006 });
  refuse = 401;
  for (const name of ["a", "b", "c"]) { await live.ingest(name, [root()]); live.pass(2_000); await judged(id); }
  expect((await live.trend(id)).judging).toEqual({ calls: 3, costUsd: 0, unknownCostCalls: 0 });
  refuse = null;
  await live.ingest("d", [root()]);
  live.pass(2_000);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, inconclusive: 3, pass: 1 });
});

test("the calls of a local model still count after a restart", async () => {
  const local: Rule = { kind: "rubric", provider: "local", model: "small", rubric: "Polite", threshold: 1, requirements: [{ id: "polite", text: "Is polite" }] };
  let asked = 0;
  live.judge = async (rule, _snapshot, _input, options) => {
    options?.admit?.({ provider: "local", model: rule.model, promptBytes: 1, maxOutputTokens: 1 });
    asked++;
    return { status: "pass", source: "llm", evaluatorVersion: "test", score: 1, reason: "Met.", actual: { score: 1 }, expected: { provider: "local", model: rule.model }, spanIds: [], redacted: false, truncated: false, sent: true };
  };
  await live.restart();
  const { id } = await create([local], { samplePercent: 100, maxCallsPerDay: 2, maxCostUsdPerDay: 0 });
  for (const name of ["a", "b"]) { await live.ingest(name, [root()]); live.pass(2_000); await judged(id); }
  await live.restart();
  await live.ingest("c", [root()]);
  live.pass(2_000);
  await judged(id);
  expect(asked).toBe(2);
  expect((await live.trend(id)).judging).toMatchObject({ calls: 2, reached: "calls" });
}, 20_000);

test("a call limit that is too small for one run is refused", async () => {
  const draft = { name: "Two", agent: null, enabled: true, rules: [polite, { ...polite, rubric: "Is short" }], judging: { ...everyRun, maxCallsPerDay: 1 } };
  expect(await live.call<{ error: string }>("POST", api, draft)).toMatchObject({ status: 400, body: { error: "One run needs 2 calls, one for each model check. Allow at least that many for each day." } });
});

/** One call can cost at most 0.0055 and really costs 0.000325, so with 0.01 two never fit at once. */
const tight: LiveJudging = { ...everyRun, maxCostUsdPerDay: 0.01 };
/** Lets the first run wait for its answer until the returned function is called, while the others find the money held. */
const together = async (names: string[]) => {
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  for (const name of names) await live.ingest(name, [root()]);
  live.pass(60_000);
  await settle(() => requests.length > 0);
  await Bun.sleep(30);
  return () => { hold = null; release(); };
};

test("runs that arrive together are all judged while the money of the day lasts", async () => {
  const { id } = await create([polite], tight), names = ["a", "b", "c", "d", "e", "f"];
  const release = await together(names);
  expect(requests.length).toBe(1);
  release();
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: names.length });
  expect((await live.trend(id)).judging).not.toHaveProperty("reached");
});

test.each([["switched off", { enabled: false }], ["given a lower limit", { judging: { ...tight, maxCallsPerDay: 1, maxCostUsdPerDay: 0.0001 } }]])("a run that waits for money is not sent once its check is %s", async (_name, change) => {
  const { id, revision } = await create([polite], tight);
  const release = await together(["a", "b"]);
  const { status } = await live.call("PUT", `${api}/${id}`, { name: "Polite", agent: null, enabled: true, rules: [polite], judging: tight, ...change, expectedRevision: revision });
  expect(status).toBe(200);
  release();
  await judged(id);
  await Bun.sleep(30);
  expect(requests.length).toBe(1);
});

test("a run that waits for money does not hold up another check", async () => {
  const { id } = await create([polite], tight), other = await create([{ ...polite, rubric: "Is short" }], everyRun);
  const release = await together(["a", "b", "c"]);
  await settle(async () => totals(await live.trend(other.id)).pass === 3);
  expect(totals(await live.trend(other.id)).pass).toBe(3);
  release();
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 3 });
});

const never = { maxCallsPerDay: 2, maxCostUsdPerDay: 0.0001 };
test.each([["switched off", { enabled: false }], ["given a lower limit", { judging: { ...everyRun, ...never } }]])("the second model check of a run is not sent once the live check is %s", async (_name, change) => {
  const rules = [polite, { ...polite, rubric: "Is kind" }], { id, revision } = await create(rules, everyRun);
  const release = await together(["a"]);
  expect((await live.call("PUT", `${api}/${id}`, { name: "Polite", agent: null, enabled: true, rules, judging: everyRun, ...change, expectedRevision: revision })).status).toBe(200);
  release();
  await judged(id);
  await Bun.sleep(30);
  expect(requests.length).toBe(1);
  expect(totals(await live.trend(id))).toMatchObject({ pass: 0, fail: 0, missed: 1 });
});
