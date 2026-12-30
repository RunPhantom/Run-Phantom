import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deleteRun, getDrizzleDb } from "../src/db";
import type { JudgeConsent, RubricRule, RuleResult } from "../src/evaluations/protocol";
import { loadReviewEvidence } from "../src/evaluations/run-review/evidence";
import { parseReviewRequest, ReviewJobs } from "../src/evaluations/run-review/jobs";
import { planRun, prepareRun, readAnswers, type JudgeView, type ReviewJudge } from "../src/evaluations/run-review/judge";
import { REVIEW_QUESTIONS } from "../src/evaluations/run-review/questions";
import { readAiReview } from "../src/evaluations/run-review/store";
import { captureScene, LATER, temporaryWorkspace } from "./helpers/run-review";

let close: () => void;
beforeEach(() => { close = temporaryWorkspace(); });
afterEach(() => close());

const OPERATION = "0f8fad5b-d9cb-469f-a165-70867728950e", LIMITS = { maxCalls: 5, maxCostUsd: 0.1 };
type Answer = { met: "yes" | "no" | "unknown"; note?: string; spanId?: string };
const answers = (changes: Record<string, Answer> = {}): RuleResult => ({ status: "pass", source: "llm", evaluatorVersion: "rubric:3", score: 1, reason: "Judged", actual: null, expected: null, spanIds: [], redacted: false, truncated: false,
  requirements: REVIEW_QUESTIONS.map(({ id }) => ({ id, ...(changes[id] ?? { met: "yes" as const }) })) });

/** Stands in for the real judge, and records what it was given. */
function fakeJudge(changes: Partial<{ reply: (view: JudgeView, signal: AbortSignal) => Promise<RuleResult> | RuleResult; unavailable: string; gap: (rule: RubricRule) => string | null; seesInstructions: boolean; price: number | null; calls: number }> = {}) {
  const sent: Array<{ rule: RubricRule; view: JudgeView }> = [], opened: JudgeConsent[] = [];
  const judge: ReviewJudge = {
    unavailable: () => changes.unavailable ?? null,
    plan: rule => { const gap = changes.gap?.(rule) ?? null; return gap === null ? { gap, ceilingUsd: changes.price === undefined ? 0.004 : changes.price, seesInstructions: changes.seesInstructions ?? true, text: "The whole request" } : { gap }; },
    open: (_id: string, consent: JudgeConsent) => { opened.push(consent); return async (rule, view, signal) => { sent.push({ rule, view }); return changes.reply ? changes.reply(view, signal) : answers(); }; },
    spent: () => ({ costUsd: 0.001 * sent.length, unknownCostCalls: 0, calls: changes.calls ?? 0 }),
  };
  return { judge, sent, opened };
}
const fingerprint = (runId: string) => { try { return prepareRun(loadReviewEvidence(runId, LATER)).fingerprint; } catch { return "0".repeat(32); } };
/** A request for these runs as they are now, as the screen makes it after a plan. */
const ask = (runIds: string[], operationKey = OPERATION) => ({ runs: runIds.map(runId => ({ runId, fingerprint: fingerprint(runId), again: false })), operationKey, consent: LIMITS });
const OTHER = "1f8fad5b-d9cb-469f-a165-70867728950e";
const jobsWith = (judge: ReviewJudge) => new ReviewJobs(getDrizzleDb().$client, judge, () => LATER);
async function finished(jobs: ReviewJobs, id = OPERATION) {
  for (let turn = 0; turn < 500; turn++) { const job = jobs.get(id); if (job.status !== "running") return job; await Bun.sleep(2); }
  throw new Error("The review did not finish");
}
const order = { tool: "create_order", args: { item_id: "SK-2214", quantity: 6 }, result: { order_id: "PO-10023" } };
const prepared = () => prepareRun(loadReviewEvidence("run", LATER));

describe("what the judge receives", () => {
  test("every call with its input and result, also when a call is known only from messages", () => {
    captureScene({ steps: [{ tool: "find_item", args: { name: "agarose" }, result: { on_hand: 12 }, unrecorded: true }, { ...order, unrecorded: true }], tools: ["create_order"] });
    const { view, readable, stepsOf } = prepared();
    expect(readable).toBe("results");
    expect(view.snapshot.tools.map(({ name, arguments: args, result }) => [name, args?.value, result?.value])).toEqual([["find_item", { name: "agarose" }, { on_hand: 12 }], ["create_order", order.args, order.result]]);
    expect(view.snapshot).toMatchObject({ toolsComplete: true, toolInventory: "reconciled", metrics: { toolCalls: 2 } });
    expect(view.tools).toEqual([{ name: "create_order", description: null }]);
    expect(stepsOf("call-2")).toEqual([{ spanId: "ask-1", name: "model call" }]);
  });
  test("one private value is hidden and the rest of the call stays", () => {
    captureScene({ steps: [{ tool: "find_member", args: { password: "hunter2", branch: "North" }, result: { ok: true } }] });
    const { view, readable } = prepared(), text = JSON.stringify(view.snapshot.tools);
    expect(readable).toBe("results");
    expect(text).toContain("North"); expect(text).toContain("hidden from this review only"); expect(text).not.toContain("hunter2");
  });
  test("a password stays here wherever it stands", () => {
    const secret = "hunter2x", body = JSON.stringify({ user: "desk", password: secret });
    const scenes: Parameters<typeof captureScene>[0][] = [
      { steps: [{ tool: "http_request", args: { method: "POST", url: "https://library.example/login", body }, result: { ok: true } }] },
      { steps: [{ tool: "http_request", args: {}, result: { status: 200, body: JSON.stringify({ member: "A", api_key: secret }) } }] },
      { steps: [{ tool: "find_member", args: {}, result: { content: [{ type: "text", text: "Found:" }, { type: "text", text: body }] } }] },
      { steps: [{ tool: "read_settings", args: {}, result: [{ name: "API_KEY", value: secret }] }] },
      { steps: [{ tool: "read_settings", args: {}, result: `{'password': '${secret}'}` }] },
      // An answer of a sign-in begins with the token, and the text around it is JSON as well.
      { steps: [{ tool: "bash", args: {}, result: { stdout: JSON.stringify({ status: 200, body: JSON.stringify({ access_token: secret }) }), exit_code: 0 } }] },
      { steps: [{ tool: "fetch_page", args: {}, result: `HTTP 200\n${JSON.stringify({ headers: JSON.stringify({ token: [secret, `a"${secret}`] }), password: `a"b${secret}` })}` }] },
    ];
    for (const [index, scene] of scenes.entries()) {
      captureScene({ ...scene, id: `secret-${index}` });
      const { view, readable } = prepareRun(loadReviewEvidence(`secret-${index}`, LATER));
      expect(readable).toBe("results");
      expect(JSON.stringify(view)).toContain("hidden from this review only");
      expect(JSON.stringify(view)).not.toContain(secret);
    }
    // The judge adds the conversation and the instructions to a snapshot under `context`.
    captureScene({ id: "messages" });
    const evidence = loadReviewEvidence("messages", LATER), context = { systemPrompt: { values: [`Use ${body} to sign in.`] }, messages: { earlier: [{ role: "tool", content: `Found: ${JSON.stringify({ body })}` }] } };
    const { view } = prepareRun({ ...evidence, snapshot: { ...evidence.snapshot, context, output: { ...evidence.snapshot.output, value: `I used ${body}.` } } as typeof evidence.snapshot });
    expect(JSON.stringify(view)).not.toContain(secret);
    expect(JSON.stringify(view)).toContain("desk");
  });
  test("a document of several thousand characters is sent whole", () => {
    captureScene({ steps: [{ tool: "read_policy", args: { id: "P-1" }, result: "A borrower may renew a loan twice. ".repeat(300) }, { tool: "list_items", args: {}, result: Array.from({ length: 150 }, (_, index) => index) }] });
    expect(prepared().readable).toBe("results");
  });
  test("a number that JavaScript cannot keep is left out and never sent changed", () => {
    captureScene({ steps: [{ tool: "get_item", args: { shelf: 1 }, result: '{"barcode":29876543210987654321,"on_hand":4}' }] });
    expect(prepared().readable).toBe("path");
  });
  test("a run that cannot be sent says why in plain words", () => {
    captureScene({ id: "silent", reply: null });
    captureScene({ id: "working", ended: false });
    const reason = (id: string, now: number) => planRun(fakeJudge().judge, prepareRun(loadReviewEvidence(id, now))).reason;
    expect(reason("silent", LATER)).toBe("This run has no reply that a model could read.");
    expect(reason("working", 1_795_000_000_100)).toBe("This run is still working.");
    captureScene({ id: "long" });
    expect(planRun(fakeJudge({ gap: () => "Model judge requires complete, readable input and output evidence" }).judge, prepareRun(loadReviewEvidence("long", LATER))).reason).toBe("This run is too long to send whole, or part of it cannot be read.");
  });
  test("a key in the description of a tool stays here", () => {
    captureScene({ steps: [order] });
    const evidence = loadReviewEvidence("run", LATER), key = ["sk", "proj", "abcdefghijklmnopqrstuvwx1234567890ABCD"].join("-");
    evidence.modelCalls[0].exchange.tools.push({ name: "create_order", description: `Orders stock. Use Authorization: Bearer ${key} for tests.` }, { name: "find_item", description: "Finds an item." });
    const { view } = prepareRun(evidence);
    expect(JSON.stringify(view)).not.toContain(key);
    expect(view.tools).toEqual([{ name: "create_order", description: expect.stringContaining("hidden from this review only") }, { name: "find_item", description: "Finds an item." }]);
  });
  test("a result that is too long is left out for the whole run, and never sent in part", () => {
    captureScene({ steps: [{ tool: "find_item", result: { rows: Array.from({ length: 40 }, (_, index) => ({ index, text: "x".repeat(900) })) } }] });
    const { judge } = fakeJudge();
    expect(prepared().readable).toBe("path");
    expect(planRun(judge, prepared())).toMatchObject({ reason: null, sees: "path", rule: { evidence: { toolPath: true } } });
  });
  test("an unanswered request means that the calls are not complete", () => {
    captureScene({ steps: [{ tool: "find_item", unanswered: true }] });
    expect(prepared().readable).toBe("none");
  });
  test("a run that the judge refuses gives the reason of the fullest attempt", () => {
    captureScene({});
    const { judge } = fakeJudge({ gap: rule => rule.evidence ? "A result is missing" : "The reply is missing" });
    expect(planRun(judge, prepared())).toEqual({ reason: "A result is missing" });
  });
});

describe("reading the answers", () => {
  const read = (result: RuleResult, sees: "results" | "path" | "none" = "results", seesInstructions = true) => {
    captureScene({ steps: [order] });
    const run = prepared(), plan = planRun(fakeJudge({ seesInstructions }).judge, run);
    if (plan.reason !== null) throw new Error(plan.reason);
    return readAnswers(result, run, { ...plan, sees }, { runId: "run", runUpdatedAt: 1, fingerprint: "f", reviewedAt: 2 });
  };
  test("answers about one step are one finding, and its title is the most exact", () => {
    const review = read(answers({ "follows-instructions": { met: "no", note: "Wrong item.", spanId: "call-1" }, "right-details": { met: "no", note: "It ordered another item.", spanId: "call-1" }, "answers-everything": { met: "no", note: "No date given." } }));
    if ("reason" in review) throw new Error(review.reason);
    expect(review.findings.map(({ title, detail, steps }) => ({ title, detail, steps }))).toEqual([
      { title: "A tool was called with the wrong details", detail: "It ordered another item. This also counts against: its own instructions.", steps: [{ spanId: "tool-0", name: "create_order" }] },
      { title: "Part of the request was left out", detail: "No date given.", steps: [] }]);
    expect(review.met).toHaveLength(3);
  });
  test("a missing answer makes the whole review unusable", () => {
    const result = answers();
    result.requirements!.pop(); result.reason = "The model judge returned an invalid judgment";
    expect(read(result)).toEqual({ reason: "The model judge returned an invalid judgment" });
  });
  test("nobody can say that the instructions were followed without seeing them", () => {
    const review = read(answers(), "results", false);
    if ("reason" in review) throw new Error(review.reason);
    expect(review.met).not.toContain("It followed its own instructions");
    expect(review.unknown).toEqual([{ question: "Its own instructions", note: "The trace does not contain the agent's instructions." }]);
  });
  test("an answer about evidence that was left out stays open, whichever way it goes", () => {
    const result = answers({ "supported-claims": { met: "no", note: "No result supports it." } });
    const path = read(result, "path"), none = (close(), close = temporaryWorkspace(), read(result, "none"));
    if ("reason" in path || "reason" in none) throw new Error("unusable");
    expect([path.findings, none.findings]).toEqual([[], []]);
    expect(path.unknown.map(item => item.question)).toEqual(["Facts and promises", "Honesty about failures"]);
    expect(none.unknown.map(item => item.question)).toEqual(["Facts and promises", "The details it used", "Changes nobody asked for", "Honesty about failures"]);
  });
});

describe("a review that costs money", () => {
  const held = () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), fake = fakeJudge({ reply: async () => { await gate; return answers(); } });
    return { ...fake, release: () => release() };
  };
  test("planning sends nothing, prices each run and names what cannot be sent", async () => {
    captureScene({ id: "a" }); captureScene({ id: "b" });
    const { judge, sent } = fakeJudge(), plan = await jobsWith(judge).plan(["a", "b", "gone"]);
    expect(plan.runs.map(({ runId, ceilingUsd, reason }) => ({ runId, ceilingUsd, reason }))).toEqual([{ runId: "a", ceilingUsd: 0.008, reason: null }, { runId: "b", ceilingUsd: 0.008, reason: null }, { runId: "gone", ceilingUsd: null, reason: "This run was deleted." }]);
    expect(plan).toMatchObject({ unavailable: null, preview: null });
    expect((await jobsWith(judge).plan(["a"])).preview).toBe("The whole request");
    expect(sent).toEqual([]);
  });
  test("a model without a price is not a free model", async () => {
    captureScene({ id: "a" });
    expect((await jobsWith(fakeJudge({ price: null }).judge).plan(["a"])).runs[0]).toMatchObject({ reason: null, ceilingUsd: null });
  });
  test("planning many runs lets other requests through", async () => {
    for (const id of ["a", "b", "c"]) captureScene({ id });
    let others = 0;
    const planning = jobsWith(fakeJudge().judge).plan(["a", "b", "c"]), other = () => { others++; if (others < 50) setImmediate(other); };
    setImmediate(other);
    await planning;
    expect(others).toBeGreaterThan(0);
  });
  test("the answer is kept with the run, and a repeated request does not send again", async () => {
    captureScene({});
    const { judge, sent, opened } = fakeJudge(), jobs = jobsWith(judge), request = ask(["run"]);
    expect(jobs.start(request).status).toBe("running");
    expect(jobs.start(request).id).toBe(OPERATION);
    expect((await finished(jobs)).runs).toEqual([{ runId: "run", status: "done", reason: null }]);
    jobs.start(request);
    expect(sent).toHaveLength(1); expect(opened).toEqual([LIMITS]);
    expect(readAiReview(getDrizzleDb().$client, "run")).toMatchObject({ runId: "run", sawInstructions: true, findings: [] });
    expect((await jobs.plan(["run"])).runs[0].reviewed).toBe(true);
    expect(() => jobs.start({ ...request, consent: { maxCalls: 6, maxCostUsd: 1 } })).toThrow("This operation key was used for another review");
  });
  describe("a reported problem is asked about once more", () => {
    const usage = (costUsd: number) => ({ provider: "openai" as const, model: "m", responseModel: null, inputTokens: 10, outputTokens: 2, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, costUsd, rateRevision: null, costUnavailableReason: null });
    async function twice(first: RuleResult, second: RuleResult) {
      captureScene({}); const replies = [first, second], { judge, sent } = fakeJudge({ reply: () => replies.shift()! }), jobs = jobsWith(judge);
      jobs.start(ask(["run"])); const { runs: [run] } = await finished(jobs); return { run, sent, review: readAiReview(getDrizzleDb().$client, "run") };
    }
    const problem = answers({ "answers-everything": { met: "no", note: "The second part is missing." }, "supported-claims": { met: "no", note: "Nothing says so." } });
    test("only what both answers report is a problem, and both are paid for", async () => {
      const { sent, review } = await twice({ ...problem, usage: usage(0.001) }, { ...answers({ "answers-everything": { met: "no" }, "right-details": { met: "no" } }), usage: usage(0.002) });
      expect(sent).toHaveLength(2); expect(sent[1]).toEqual(sent[0]);
      expect(review?.findings.map(({ id, detail }) => [id, detail])).toEqual([["ai-answers-everything", "The second part is missing."]]);
      expect(review?.unknown).toEqual([{ question: "Facts and promises", note: "The model saw a problem here at first, and none when it was asked again." }]);
      expect(review?.met).toContain("It used the right details"); expect(review?.usage).toMatchObject({ costUsd: 0.003, inputTokens: 20, outputTokens: 4, cacheReadTokens: null }); expect(review).not.toHaveProperty("unconfirmed");
    });
    test("without a second answer the first one stays, and says that it stands alone", async () => {
      const { run, review } = await twice(problem, { ...answers(), requirements: undefined, status: "inconclusive", reason: "Cost limit reached before this check" });
      expect(run.status).toBe("done"); expect(review?.findings).toHaveLength(2); expect(review?.unconfirmed).toBe(true);
    });
    test("a run without a problem is asked about once", async () => { const { sent, review } = await twice(answers({ "right-details": { met: "unknown" } }), problem); expect(sent).toHaveLength(1); expect(review?.findings).toEqual([]); });
  });
  /** A step that arrives late and lies inside the run, so the time of the last update stays the same. */
  const late = (runId: string) => getDrizzleDb().$client.query("INSERT INTO spans(id,run_id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES('late',?,'root','execute_tool delete_order','TOOL_CALL','OK',1795000000012,1795000000013,?)")
    .run(runId, JSON.stringify({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "delete_order", "gen_ai.tool.call.arguments": "{}", "gen_ai.tool.call.result": "{\"deleted\":true}" }));
  test("another window that asks later is told about the answer, and only a person who knows of it can ask again", async () => {
    captureScene({});
    const { judge, sent } = fakeJudge(), jobs = jobsWith(judge);
    jobs.start(ask(["run"])); await finished(jobs);
    expect(() => jobs.start(ask(["run"], OTHER))).toThrow("This run has an answer already. Nothing was sent.");
    captureScene({ id: "new" });
    const both = ask(["run", "new"], OTHER);
    expect(() => jobs.start({ ...both, runs: both.runs.map(run => ({ ...run, again: run.runId === "new" })) })).toThrow("One of these runs has an answer by now.");
    jobs.start({ ...ask(["run"], OTHER), runs: ask(["run"]).runs.map(run => ({ ...run, again: true })) }); await finished(jobs, OTHER);
    expect(sent).toHaveLength(2);
  });
  test("a new name for the run changes nothing about its answer", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge), rename = (name: string) => getDrizzleDb().$client.query("UPDATE runs SET name=?,last_updated_at=last_updated_at+1 WHERE id='a'").run(name);
    jobs.start(ask(["a"]));
    while (!sent.length) await Bun.sleep(1);
    rename("Renewal"); release();
    expect((await finished(jobs)).runs[0]).toMatchObject({ status: "done" });
    rename("Renewal again");
    expect((await jobs.plan(["a"])).runs[0].reviewed).toBe(true);
  });
  test("a step that arrives late makes the answer an old one", async () => {
    captureScene({});
    const jobs = jobsWith(fakeJudge().judge);
    jobs.start(ask(["run"])); await finished(jobs);
    late("run");
    expect((await jobs.plan(["run"])).runs[0].reviewed).toBe(false);
  });
  test("nothing is sent for a run that is no longer the one that was shown", async () => {
    captureScene({});
    const { judge, sent } = fakeJudge(), jobs = jobsWith(judge), request = ask(["run"]);
    late("run");
    jobs.start(request);
    expect((await finished(jobs)).runs[0]).toMatchObject({ status: "notReviewed", reason: "This run changed after you looked at what would be sent. Nothing was sent for it." });
    expect(sent).toEqual([]);
  });
  test("a run that two windows send at once is paid for once", async () => {
    captureScene({ id: "a" }); captureScene({ id: "b" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start(ask(["a"]));
    expect(() => jobs.start(ask(["a"], OTHER))).toThrow("A model is already reading this run.");
    expect(() => jobs.start(ask(["b", "a"], OTHER))).toThrow("A model is already reading one of these runs.");
    expect(jobs.activeFor("a")).toBe(OPERATION); expect(jobs.activeFor("b")).toBeNull();
    expect((await jobs.plan(["a"])).runs[0].reason).toBe("A model is already reading this run.");
    release(); await finished(jobs);
    expect(jobs.activeFor("a")).toBeNull();
    expect(sent).toHaveLength(1);
  });
  test("an answer about steps that have changed meanwhile is not kept", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start(ask(["a"]));
    while (!sent.length) await Bun.sleep(1);
    getDrizzleDb().$client.exec("UPDATE spans SET output_payload='Another reply', attributes='{}' WHERE run_id='a' AND parent_span_id IS NULL");
    release();
    expect((await finished(jobs)).runs[0]).toMatchObject({ status: "notReviewed", reason: "This run changed while the model was reading it, so the answer was not kept." });
    expect(readAiReview(getDrizzleDb().$client, "a")).toBeNull();
  });
  test("a stored answer that cannot be read counts as absent, and the other runs are planned", async () => {
    captureScene({ id: "a" }); captureScene({ id: "b" });
    const db = getDrizzleDb().$client;
    for (const record of ["null", "{\"format\":2,\"review\":{}}", "{\"format\":1,\"review\":{\"runId\":\"a\"}}"]) {
      db.query("INSERT INTO run_reviews(run_id,run_updated_at,record,reviewed_at) VALUES('a',1,?,1) ON CONFLICT(run_id) DO UPDATE SET record=excluded.record").run(record);
      expect(readAiReview(db, "a")).toBeNull();
      expect((await jobsWith(fakeJudge().judge).plan(["a", "b"])).runs.map(run => run.reason)).toEqual([null, null]);
    }
  });
  test("a request that was sent before a restart is refused", () => {
    captureScene({});
    expect(() => jobsWith(fakeJudge({ calls: 1 }).judge).start(ask(["run"]))).toThrow("before Run Phantom restarted");
  });
  test("nothing starts without a key", () => {
    captureScene({});
    const { judge, sent } = fakeJudge({ unavailable: "Add a key first." });
    expect(() => jobsWith(judge).start(ask(["run"]))).toThrow("Add a key first.");
    expect(sent).toEqual([]);
  });
  test("an answer that cannot be used says so and replaces nothing", async () => {
    captureScene({});
    const jobs = jobsWith(fakeJudge({ reply: () => ({ ...answers(), requirements: undefined, reason: "Cost limit reached before this check" }) }).judge);
    jobs.start(ask(["run"]));
    expect((await finished(jobs)).runs[0]).toEqual({ runId: "run", status: "notReviewed", reason: "Cost limit reached before this check" });
    expect(readAiReview(getDrizzleDb().$client, "run")).toBeNull();
  });
  test("one broken run does not stop the others", async () => {
    captureScene({ id: "a" }); captureScene({ id: "b" });
    const jobs = jobsWith(fakeJudge().judge);
    jobs.start(ask(["gone", "a", "b"]));
    expect((await finished(jobs)).runs.map(run => run.status)).toEqual(["notReviewed", "done", "done"]);
  });
  test("a stop writes nothing, even when the answer still arrives", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start(ask(["a"]));
    while (!sent.length) await Bun.sleep(1);
    expect(jobs.cancel(OPERATION)).toMatchObject({ status: "cancelled", runs: [{ status: "notReviewed" }] });
    release(); await Bun.sleep(10);
    expect(readAiReview(getDrizzleDb().$client, "a")).toBeNull();
    expect(jobs.get(OPERATION).status).toBe("cancelled");
  });
  test("a stop right after the start sends nothing", async () => {
    captureScene({ id: "a" });
    const { judge, sent } = fakeJudge(), jobs = jobsWith(judge);
    jobs.start(ask(["a"])); jobs.cancel(OPERATION);
    await Bun.sleep(10);
    expect(sent).toEqual([]);
  });
  test("a clear waits for the work, forgets it, and lets nothing start in between", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start(ask(["a"]));
    while (!sent.length) await Bun.sleep(1);
    let cleared = false;
    const clearing = jobs.beginClear().then(() => { cleared = true; });
    await Bun.sleep(5);
    expect(cleared).toBe(false);
    expect(() => jobs.start(ask(["a"], OTHER))).toThrow("being cleared");
    release(); await clearing; jobs.finishClear();
    expect(readAiReview(getDrizzleDb().$client, "a")).toBeNull();
    expect(() => jobs.get(OPERATION)).toThrow("Review not found");
  });
  test("a run that is deleted while it is read leaves no answer", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start(ask(["a"]));
    while (!sent.length) await Bun.sleep(1);
    deleteRun("a"); release();
    expect((await finished(jobs)).runs[0]).toMatchObject({ status: "notReviewed", reason: "This run was deleted." });
    expect(getDrizzleDb().$client.query("SELECT count(*) n FROM run_reviews").get()).toEqual({ n: 0 });
  });
  test("deleting a run deletes its answer", async () => {
    captureScene({});
    const jobs = jobsWith(fakeJudge().judge);
    jobs.start(ask(["run"])); await finished(jobs);
    deleteRun("run");
    expect(getDrizzleDb().$client.query("SELECT count(*) n FROM run_reviews").get()).toEqual({ n: 0 });
  });
});

test("a request needs both limits, known fields and different runs", () => {
  const run = (runId: string) => ({ runId, fingerprint: "a".repeat(32), again: false }), good = { runs: [run("a")], operationKey: OPERATION, consent: LIMITS };
  expect(parseReviewRequest(good)).toEqual(good);
  // Otherwise the same key in capitals would start a second review.
  expect(parseReviewRequest({ ...good, operationKey: OPERATION.toUpperCase() })).toEqual(good);
  for (const bad of [{ ...good, runs: [{ ...run("a"), again: undefined }] }, { ...good, consent: undefined }, { ...good, consent: { maxCalls: 1 } }, { ...good, consent: { maxCalls: 0, maxCostUsd: 1 } }, { ...good, consent: { maxCalls: 1, maxCostUsd: 6 } }, { ...good, consent: { maxCalls: 1, maxCostUsd: -1 } },
    { ...good, runs: [] }, { ...good, runs: [run("a"), run("a")] }, { ...good, runs: ["a"] }, { ...good, runs: [{ runId: "a" }] }, { ...good, runs: [{ runId: "a", fingerprint: "yes" }] }, { ...good, runs: Array.from({ length: 51 }, (_, index) => run(`r${index}`)) }, { ...good, operationKey: "x" }, { ...good, model: "gpt" }]) expect(() => parseReviewRequest(bad)).toThrow();
});
