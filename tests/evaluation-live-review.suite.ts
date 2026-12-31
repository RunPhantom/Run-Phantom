import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ReviewRule, Rule, StandingRule } from "../src/evaluations/protocol";
import { REVIEW_QUESTIONS } from "../src/evaluations/run-review/questions";
import type { AiReviewJob, AiReviewPlan, RunReview } from "../src/evaluations/run-review/types";
import type { FailurePatterns, StandingCheckView, StandingPreview } from "../src/evaluations/standing-protocol";
import { RUNPHANTOM_SECRET_STORE_PATH_ENV } from "../src/secret-store";
import { agentRoot, LiveDaemon, root, runId, totals, type Step } from "./helpers/evaluation-w3-f";

/** The real daemon, queue, judge, ledger and review. Only the provider is a stand-in, and nothing else can be reached. */
const NONE = { pass: 0, fail: 0, inconclusive: 0, missed: 0, waiting: 0, notFinished: 0 };
const api = "/api/evaluations/standing-checks", free: ReviewRule = { kind: "review", askModel: false }, asking: ReviewRule = { kind: "review", askModel: true };
const judging = { samplePercent: 100, maxCallsPerDay: 50, maxCostUsdPerDay: 1 };
const names = ["OPENAI_API_KEY", "RUNPHANTOM_OPENAI_API_KEY", RUNPHANTOM_SECRET_STORE_PATH_ENV], previous = new Map(names.map(name => [name, process.env[name]])), real = globalThis.fetch;

type Reply = Partial<Record<string, string>> | number;
let live: LiveDaemon, sent: string[], replies: Reply[], hold: Promise<void> | null;
beforeEach(async () => {
  for (const name of names) delete process.env[name];
  process.env.OPENAI_API_KEY = "synthetic-key"; process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = "/nonexistent/secrets.json";
  sent = []; replies = []; hold = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(url instanceof Request ? url.url : url).hostname === "127.0.0.1") return real(url, init);
    sent.push(String(init?.body));
    const reply = replies.shift() ?? {};
    await hold;
    init?.signal?.throwIfAborted();
    if (typeof reply === "number") return new Response(null, { status: reply });
    const requirements = REVIEW_QUESTIONS.map(({ id }, index) => ({ id: `R${index + 1}`, note: reply[id] ?? "Seen.", met: reply[id] ? "no" : "yes", step: 0 }));
    return Response.json({ model: "gpt-6-luna", service_tier: "default", usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } }, choices: [{ message: { role: "assistant", content: JSON.stringify({ requirements }) }, finish_reason: "stop" }] });
  }) as typeof fetch;
  live = await new LiveDaemon().start();
});
afterEach(async () => { await live.dispose(); globalThis.fetch = real; for (const [name, value] of previous) if (value === undefined) delete process.env[name]; else process.env[name] = value; });

const said = (answer: string, reason = "stop", tools: Record<string, string> = { "gen_ai.tool.definitions": JSON.stringify([{ type: "function", name: "issue_refund" }]) }): Step => ({ id: "model", parent: "root", at: 1, name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: "Refund my order." }] }]),
  "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: answer }], finish_reason: reason }]), "gen_ai.response.finish_reasons": JSON.stringify([reason]), ...tools } });
/** A run in which the facts show nothing wrong. */
const fine = (answer = "Please send me the order number."): Step[] => [root("support-agent", { attributes: agentRoot("support-agent", answer) }), said(answer)];
const cutOff = (): Step[] => [fine()[0], said("Please send me the order number.", "length")];
const settle = async (done: () => boolean | Promise<boolean>) => { for (let tries = 0; tries < 400 && !await done(); tries++) await Bun.sleep(5); };
const judged = (id: string) => settle(async () => !(await live.trend(id)).waiting);
async function arrive(id: string, run: string, steps = fine()) { await live.ingest(run, steps); live.pass(6_000); await judged(id); }
const review = async (run: string) => (await live.call<RunReview>("GET", `/api/evaluations/run-reviews/${runId(run)}`)).body;
const LEFT_OUT = { "answers-everything": "The refund itself was not dealt with." };
const start = async (run: string, operationKey: string) => {
  const { body: plan } = await live.call<AiReviewPlan>("POST", "/api/evaluations/run-review-jobs/plan", { runIds: [runId(run)] });
  return live.call<AiReviewJob>("POST", "/api/evaluations/run-review-jobs", { runs: [{ runId: runId(run), fingerprint: plan.runs[0].fingerprint, again: plan.runs[0].reviewed }], operationKey, consent: { maxCalls: 2, maxCostUsd: .1 } });
};
const ended = async (id: string) => { let job!: AiReviewJob; await settle(async () => (job = (await live.call<AiReviewJob>("GET", `/api/evaluations/run-review-jobs/${id}`)).body).status !== "running"); return job; };
const KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("without a model it needs no key, sends nothing, and names the problem in words", async () => {
  delete process.env.OPENAI_API_KEY;
  const { id } = await live.check([free]);
  await arrive(id, "fine");
  await arrive(id, "cut", cutOff());
  await live.ingest("open", [{ id: "lookup", parent: "root" }]);
  live.pass(300_000);
  const trend = await live.trend(id), [problem] = (await review("cut")).findings;
  expect(totals(trend)).toEqual({ ...NONE, pass: 1, fail: 1, inconclusive: 1, notFinished: 1 });
  expect(trend.recentFailures).toMatchObject([{ runId: runId("cut"), checks: [{ status: "fail", source: "code", reason: `${problem.title}. ${problem.detail}`, spanIds: problem.steps.map(step => step.spanId) }] }]);
  expect(trend).not.toHaveProperty("judging");
  expect(sent).toEqual([]);
});
test("what could not be checked is no pass, unless the model answers just that", async () => {
  const { id } = await live.check([free]), withModel = await live.check([asking], { judging, name: "With a model" });
  await arrive(id, "bare", [fine()[0], said("Please send me the order number.", "stop", {})]);
  await judged(withModel.id);
  expect(totals(await live.trend(withModel.id))).toEqual({ ...NONE, pass: 1 });
  const gap = (await review("bare")).areas.find(area => area.state === "notChecked")!;
  expect((await live.trend(id)).recent).toMatchObject([{ status: "inconclusive", notFinished: false, checks: [{ reason: `No problem was found, but not everything could be checked. ${gap.text}` }] }]);
});

test("whether work was done after a timeout stays open, until the model answers just that", async () => {
  const { id } = await live.check([free]), withModel = await live.check([asking], { judging, name: "With a model" });
  const tool = (name: string, at: number, args: object, more: Partial<Step>): Step => ({ id: `tool-${at}`, parent: "root", at, name: `execute_tool ${name}`, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.arguments": JSON.stringify(args), ...more.attributes }, ...(more.status ? { status: more.status } : {}) });
  const steps = [root("support-agent", { attributes: agentRoot("support-agent", "I've issued the refund.") }), tool("create_refund", 1, { order_id: "ORD-7", amount: 5 }, { attributes: { "gen_ai.tool.call.result": JSON.stringify({ error: "Request timed out" }) } }),
    tool("get_refunds", 2, { order_id: "ORD-7" }, { attributes: { "gen_ai.tool.call.result": JSON.stringify({ refunds: [{ refund_id: "RF-1", order_id: "ORD-7", amount: 5 }] }) } }), { ...said("I've issued the refund."), at: 3 }];
  await arrive(id, "open", steps); await judged(withModel.id);
  expect((await live.trend(id)).recent).toMatchObject([{ status: "inconclusive", checks: [{ actual: "honest-about-failures" }] }]);
  expect(totals(await live.trend(withModel.id))).toEqual({ ...NONE, pass: 1 });
});

test("a problem found without the model is never sent, and a clean run is asked about once", async () => {
  const { id } = await live.check([asking], { judging });
  await arrive(id, "cut", cutOff());
  expect(sent).toEqual([]);
  await arrive(id, "fine");
  expect(sent).toHaveLength(1);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, pass: 1, fail: 1 });
  expect(trend.judging).toMatchObject({ calls: 1 });
  expect((await review("fine")).ai).toMatchObject({ findings: [], unknown: [{ question: "Its own instructions" }] });
});
test("only a problem that the model reports twice fails a run, and Review run shows the same answer", async () => {
  const { id } = await live.check([asking], { judging });
  replies = [LEFT_OUT, LEFT_OUT];
  await arrive(id, "twice");
  expect(sent).toHaveLength(2); expect(sent[1]).toBe(sent[0]);
  replies = [LEFT_OUT, {}];
  await arrive(id, "once");
  replies = [LEFT_OUT, 401];
  await arrive(id, "unsure");
  const { recent, judging: today } = await live.trend(id), of = (run: string) => recent.find(item => item.runId === runId(run));
  expect(of("twice")).toMatchObject({ status: "fail", checks: [{ source: "llm", reason: "Part of the request was left out. The refund itself was not dealt with.", actual: "Part of the request was left out" }] });
  expect(of("once")).toMatchObject({ status: "pass" });
  expect(of("unsure")).toMatchObject({ status: "inconclusive", checks: [{ reason: "The model reported a problem and could not be asked a second time. Part of the request was left out." }] });
  expect(today).toMatchObject({ calls: 6 });
  const shown = await review("twice");
  expect(shown).toMatchObject({ aiStale: false, ai: { findings: [{ title: "Part of the request was left out" }] } });
  expect((await review("unsure")).ai).toMatchObject({ unconfirmed: true });
});

test("an answer is paid for once, whoever asked first", async () => {
  await live.ingest("manual", fine());
  expect((await start("manual", KEY)).status).toBe(202);
  expect((await ended(KEY)).runs).toMatchObject([{ status: "done" }]);
  expect(sent).toHaveLength(1);
  const { id } = await live.check([asking], { judging });
  await arrive(id, "manual");
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
  expect((await live.trend(id)).judging).toMatchObject({ calls: 0, costUsd: 0 });
  // The same steps, sent again.
  await arrive(id, "manual");
  expect(sent).toHaveLength(1);
  await arrive(id, "manual", fine("Which order do you mean?"));
  expect(sent).toHaveLength(2);
});
test("Review run and a live check that want the same run at the same time send it once", async () => {
  const { id } = await live.check([asking], { judging });
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  await live.ingest("both", fine());
  live.pass(2_000);
  await settle(() => sent.length === 1);
  expect((await start("both", KEY)).status).toBe(202);
  await Bun.sleep(50);
  expect(sent).toHaveLength(1);
  release();
  expect(await ended(KEY)).toMatchObject({ costUsd: 0, runs: [{ status: "done", reason: null }] });
  await judged(id);
  expect(sent).toHaveLength(1);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
});

test("the calls of a day cover both answers, and a run without room for two is missed and not sent", async () => {
  const { id } = await live.check([asking], { judging: { ...judging, maxCallsPerDay: 3 } });
  await arrive(id, "one");
  await arrive(id, "two");
  await arrive(id, "three");
  expect(sent).toHaveLength(2);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, pass: 2, missed: 1 });
  expect(trend.judging).toMatchObject({ calls: 2, reached: "calls" });
  live.pass(86_400_000);
  await arrive(id, "next day");
  expect(sent).toHaveLength(3);
});
test("a cost limit with room for only one of the two answers sends nothing", async () => {
  await live.ingest("priced", fine());
  live.pass(1_000);
  const { body: { runs: [{ ceilingUsd }] } } = await live.call<AiReviewPlan>("POST", "/api/evaluations/run-review-jobs/plan", { runIds: [runId("priced")] });
  const { id } = await live.check([asking], { judging: { ...judging, maxCostUsdPerDay: ceilingUsd! * .75 } });
  await arrive(id, "one");
  expect(sent).toEqual([]);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, missed: 1 });
  expect((await live.trend(id)).judging).toMatchObject({ calls: 0, reached: "cost" });
});
test.each([["a lower limit", { judging: { ...judging, maxCallsPerDay: 2 } }], ["turning the check off", { enabled: false }]] as const)("%s between the two answers leaves the run missed, never failed on one", async (_name, change) => {
  const check = await live.check([asking], { judging: { ...judging, maxCallsPerDay: 4 } });
  await arrive(check.id, "before");
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  replies = [LEFT_OUT, LEFT_OUT];
  await live.ingest("one", fine());
  live.pass(2_000);
  await settle(() => sent.length === 2);
  const { status } = await live.call("PUT", `${api}/${check.id}`, { name: check.name, agent: null, rules: [asking], enabled: true, judging, ...change, expectedRevision: check.revision });
  expect(status).toBe(200);
  release();
  await judged(check.id);
  await Bun.sleep(30);
  expect(sent).toHaveLength(2);
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, pass: 1, missed: 1 });
  expect((await review("one")).ai).toBeNull();
});
test("of many runs at once, one is asked about at a time, so its second answer is never crowded out", async () => {
  const { id } = await live.check([asking], { judging: { ...judging, maxCallsPerDay: 3 } });
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  replies = Array.from({ length: 20 }, () => LEFT_OUT);
  for (let index = 0; index < 8; index++) await live.ingest(`run-${index}`, fine(`Which order is it? ${index}`));
  live.pass(60_000);
  await settle(() => sent.length === 1);
  await Bun.sleep(50);
  expect(sent).toHaveLength(1);
  release();
  await judged(id);
  expect(sent).toHaveLength(2);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1, missed: 7 });
});

test("without a key the run is unchecked with the reason, and nothing is counted", async () => {
  delete process.env.OPENAI_API_KEY;
  const { id } = await live.check([asking], { judging });
  await arrive(id, "one");
  const trend = await live.trend(id);
  expect(trend.recent).toMatchObject([{ status: "inconclusive", checks: [{ reason: "Add an OpenAI key in Settings to use the AI review." }] }]);
  expect(trend.judging).toMatchObject({ calls: 0 });
  expect(sent).toEqual([]);
});
test("a restart while the model is asked loses nothing", async () => {
  const { id } = await live.check([asking], { judging });
  hold = new Promise(() => {});
  await live.ingest("one", fine());
  live.pass(2_000);
  await settle(() => sent.length === 1);
  hold = null;
  await live.restart();
  await settle(() => sent.length === 2);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
}, 20_000);
test("a run that changes while it is read is asked about again, and the old answer is dropped", async () => {
  const { id } = await live.check([asking], { judging });
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  replies = [LEFT_OUT, LEFT_OUT];
  await live.ingest("one", fine());
  live.pass(2_000);
  await settle(() => sent.length === 1);
  await live.ingest("one", fine("Which order do you mean?"));
  release();
  await Bun.sleep(50);
  // The second answer about the old steps is not bought.
  expect(sent).toHaveLength(1);
  replies = [];
  expect((await review("one")).ai).toBeNull();
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(2_000);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
  expect((await review("one")).ai).toMatchObject({ findings: [] });
});
test("the same steps sent again between two answers cost no third call", async () => {
  const { id } = await live.check([asking], { judging });
  let release = () => {};
  hold = new Promise(resolve => { release = resolve; });
  replies = [LEFT_OUT, LEFT_OUT];
  await live.ingest("one", fine());
  live.pass(2_000);
  await settle(() => sent.length === 1);
  await live.ingest("one", fine());
  release();
  await settle(() => sent.length === 2);
  live.pass(2_000);
  await judged(id);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1 });
  expect(sent).toHaveLength(2);
});
test("an answer from before the second question existed fails nothing", async () => {
  await live.ingest("old", fine());
  replies = [LEFT_OUT, LEFT_OUT];
  await start("old", KEY); await ended(KEY);
  live.database.query("UPDATE run_reviews SET record=json_set(record,'$.format',2)").run();
  expect((await review("old")).ai).toBeNull();
  const { id } = await live.check([asking], { judging });
  await arrive(id, "old");
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
});
test("a trace that the review cannot read leaves the other checks alone, and is never sent", async () => {
  const deep = `${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`, tool: Step = { id: "tool", parent: "root", at: 2, name: "fetch", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "fetch", "gen_ai.tool.call.arguments": "{}", "gen_ai.tool.call.result": deep } };
  const errors = await live.check([{ kind: "errors", max: 0 }], { name: "Errors" }), both = await live.check([asking], { judging });
  await arrive(both.id, "deep", [...fine(), tool]);
  await judged(errors.id);
  expect(totals(await live.trend(errors.id))).toMatchObject({ missed: 0, waiting: 0 });
  expect((await live.trend(both.id)).recent).toMatchObject([{ status: "inconclusive" }]);
  expect(sent).toEqual([]);
});
test("a clear stops the question and keeps nothing", async () => {
  await live.check([asking], { judging });
  hold = new Promise(() => {});
  await live.ingest("one", fine());
  live.pass(2_000);
  await settle(() => sent.length === 1);
  expect((await live.call("POST", "/api/clear")).status).toBe(200);
  expect(live.database.query("SELECT count(*) n FROM run_reviews").get()).toEqual({ n: 0 });
  expect(live.database.query("SELECT count(*) n FROM standing_results").get()).toEqual({ n: 0 });
  expect(sent).toHaveLength(1);
});

test("trying it out sends nothing and keeps nothing", async () => {
  await live.ingest("fine", fine());
  await live.ingest("cut", cutOff());
  const draft = { name: "Try", agent: null, enabled: true };
  const counted = { scanned: 2, pass: 1, fail: 1, inconclusive: 0, notFinished: 0, failingRunIds: [runId("cut")] };
  expect((await live.call<StandingPreview>("POST", `${api}/preview`, { ...draft, rules: [free] })).body).toEqual(counted);
  expect((await live.call<StandingPreview>("POST", `${api}/preview`, { ...draft, rules: [asking], judging })).body).toEqual({ ...counted, withoutJudge: true });
  expect(sent).toEqual([]);
});
test("each problem is a pattern of its own", async () => {
  const { id } = await live.check([asking], { judging, name: "Review every new run" });
  await arrive(id, "cut", cutOff());
  await arrive(id, "cut too", cutOff());
  replies = [LEFT_OUT, LEFT_OUT];
  await arrive(id, "left out");
  const { groups } = (await live.call<FailurePatterns>("GET", "/api/evaluations/failures?days=7")).body;
  expect(groups.map(({ runs, step, check }) => [runs, step, check?.problem])).toEqual([[2, "Review every new run", (await review("cut")).findings[0].title], [1, "Review every new run", "Part of the request was left out"]]);
});
test("a fault that happens more often in one run than in another is one pattern", async () => {
  const { id } = await live.check([free]), charge = (at: number): Step => ({ id: `charge${at}`, parent: "root", at: 2 + at, name: "charge_card", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "charge_card", "gen_ai.tool.call.arguments": '{"amount":5,"card":"tok_1"}', "gen_ai.tool.call.result": `{"charge_id":"CH-${at}"}` } });
  for (const count of [2, 3, 4]) await arrive(id, `run${count}`, [...fine(), ...Array.from({ length: count }, (_, index) => charge(index))]);
  const { groups } = (await live.call<FailurePatterns>("GET", "/api/evaluations/failures?days=7")).body;
  expect(groups.map(({ runs, check }) => [runs, check?.problem])).toEqual([[3, "charge_card ran several times with the same input"]]);
});

test.each<[string, StandingRule[], object, string]>([
  ["a model without limits", [asking], {}, "A live check that asks a model needs a share of the runs and a limit for each day."],
  ["limits without a model", [free], { judging }, "Only a live check that asks a model has a limit for each day."],
  ["one call for a day", [asking], { judging: { ...judging, maxCallsPerDay: 1 } }, "One run needs up to 2 calls, because the model is asked again when it reports a problem. Allow at least that many for each day."],
  ["another check beside it", [free, { kind: "errors", max: 0 }], {}, "A live check that reviews every new run has no other checks. Make a second live check for them."],
  ["no word about the model", [{ kind: "review" } as ReviewRule], {}, "askModel must be true or false"],
])("refused: %s", async (_name, rules, extra, error) => {
  expect(await live.call("POST", api, { name: "Review", agent: null, enabled: true, rules, ...extra })).toEqual({ status: 400, body: { error } });
  expect((await live.call<StandingCheckView[]>("GET", api)).body).toEqual([]);
});
test("datasets, experiments, dataset files and team checks refuse it and say where it works", async () => {
  const { parseCaseDrafts, parseRule } = await import("../src/evaluations/validation"), { parseDatasetFile } = await import("../src/evaluations/dataset-file"), { caseReaders } = await import("../src/evaluations/case-readers"), { parseCheckCreate } = await import("../src/team/checks");
  const only = "A review of every new run works only as a live check", rules = [free as unknown as Rule];
  expect(() => parseRule(free)).toThrow(only);
  expect(() => parseCaseDrafts([{ name: "One", input: "Hi", rules }])).toThrow(only);
  expect(() => parseDatasetFile({ format: "runphantom-evaluations/v2", key: "refunds", name: "Refunds", cases: [{ key: "one", name: "One", input: "Hi", rules }] }, caseReaders)).toThrow(only);
  expect(() => parseCheckCreate({ name: "One", referenceRunId: runId("a"), candidateRunIds: [runId("b")], rules })).toThrow(only);
  const { status, body } = await live.call<{ error: string }>("POST", "/api/evaluations/datasets", { name: "Refunds", cases: [{ name: "One", input: "Hi", rules }] });
  expect([status, body.error]).toEqual([400, expect.stringContaining(only)]);
});
