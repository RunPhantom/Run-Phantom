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

/** Stands in for the judge that lane B owns, and records what it was given. */
function fakeJudge(changes: Partial<{ reply: (view: JudgeView, signal: AbortSignal) => Promise<RuleResult> | RuleResult; unavailable: string; gap: (rule: RubricRule) => string | null; seesInstructions: boolean; price: number | null; calls: number }> = {}) {
  const sent: Array<{ rule: RubricRule; view: JudgeView }> = [], opened: JudgeConsent[] = [];
  const judge: ReviewJudge = {
    unavailable: () => changes.unavailable ?? null,
    plan: rule => { const gap = changes.gap?.(rule) ?? null; return gap === null ? { gap, ceilingUsd: changes.price === undefined ? 0.004 : changes.price, seesInstructions: changes.seesInstructions ?? true } : { gap }; },
    open: (_id: string, consent: JudgeConsent) => { opened.push(consent); return async (rule, view, signal) => { sent.push({ rule, view }); return changes.reply ? changes.reply(view, signal) : answers(); }; },
    spent: () => ({ costUsd: 0.001 * sent.length, unknownCostCalls: 0, calls: changes.calls ?? 0 }),
  };
  return { judge, sent, opened };
}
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
    return readAnswers(result, run, { ...plan, sees }, { runId: "run", runUpdatedAt: 1, reviewedAt: 2 });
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
  test("planning sends nothing and names what cannot be sent", () => {
    captureScene({ id: "a" }); captureScene({ id: "b" });
    const { judge, sent } = fakeJudge();
    const plan = jobsWith(judge).plan(["a", "b", "gone"]);
    expect(plan).toMatchObject({ calls: 2, maximumCostUsd: 0.008, unavailable: null });
    expect(plan.runs[2]).toMatchObject({ runId: "gone", reason: "This run was deleted." });
    expect(sent).toEqual([]);
  });
  test("one model without a price leaves the total unknown and not zero", () => {
    captureScene({ id: "a" });
    expect(jobsWith(fakeJudge({ price: null }).judge).plan(["a"]).maximumCostUsd).toBeNull();
  });
  test("the answer is kept with the run, and a repeated request does not send again", async () => {
    captureScene({});
    const { judge, sent, opened } = fakeJudge(), jobs = jobsWith(judge), request = { runIds: ["run"], operationKey: OPERATION, consent: LIMITS };
    expect(jobs.start(request).status).toBe("running");
    expect(jobs.start(request).id).toBe(OPERATION);
    expect((await finished(jobs)).runs).toEqual([{ runId: "run", status: "done", reason: null }]);
    jobs.start(request);
    expect(sent).toHaveLength(1); expect(opened).toEqual([LIMITS]);
    expect(readAiReview(getDrizzleDb().$client, "run")).toMatchObject({ runId: "run", sawInstructions: true, findings: [] });
    expect(jobs.plan(["run"]).runs[0].reviewed).toBe(true);
    getDrizzleDb().$client.exec("UPDATE runs SET last_updated_at=last_updated_at+1");
    expect(jobs.plan(["run"]).runs[0].reviewed).toBe(false);
    expect(() => jobs.start({ ...request, consent: { maxCalls: 6, maxCostUsd: 1 } })).toThrow("This operation key was used for another review");
  });
  test("a request that was sent before a restart is refused", () => {
    captureScene({});
    expect(() => jobsWith(fakeJudge({ calls: 1 }).judge).start({ runIds: ["run"], operationKey: OPERATION, consent: LIMITS })).toThrow("before Run Phantom restarted");
  });
  test("nothing starts without a key", () => {
    captureScene({});
    const { judge, sent } = fakeJudge({ unavailable: "Add a key first." });
    expect(() => jobsWith(judge).start({ runIds: ["run"], operationKey: OPERATION, consent: LIMITS })).toThrow("Add a key first.");
    expect(sent).toEqual([]);
  });
  test("an answer that cannot be used says so and replaces nothing", async () => {
    captureScene({});
    const jobs = jobsWith(fakeJudge({ reply: () => ({ ...answers(), requirements: undefined, reason: "Cost limit reached before this check" }) }).judge);
    jobs.start({ runIds: ["run"], operationKey: OPERATION, consent: LIMITS });
    expect((await finished(jobs)).runs[0]).toEqual({ runId: "run", status: "notReviewed", reason: "Cost limit reached before this check" });
    expect(readAiReview(getDrizzleDb().$client, "run")).toBeNull();
  });
  test("one broken run does not stop the others", async () => {
    captureScene({ id: "a" }); captureScene({ id: "b" });
    const jobs = jobsWith(fakeJudge().judge);
    jobs.start({ runIds: ["gone", "a", "b"], operationKey: OPERATION, consent: LIMITS });
    expect((await finished(jobs)).runs.map(run => run.status)).toEqual(["notReviewed", "done", "done"]);
  });
  const held = () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), fake = fakeJudge({ reply: async () => { await gate; return answers(); } });
    return { ...fake, release: () => release() };
  };
  test("a stop writes nothing, even when the answer still arrives", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start({ runIds: ["a"], operationKey: OPERATION, consent: LIMITS });
    while (!sent.length) await Bun.sleep(1);
    expect(jobs.cancel(OPERATION)).toMatchObject({ status: "cancelled", runs: [{ status: "notReviewed" }] });
    release(); await Bun.sleep(10);
    expect(readAiReview(getDrizzleDb().$client, "a")).toBeNull();
    expect(jobs.get(OPERATION).status).toBe("cancelled");
  });
  test("a clear waits for the work, forgets it, and lets nothing start in between", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start({ runIds: ["a"], operationKey: OPERATION, consent: LIMITS });
    while (!sent.length) await Bun.sleep(1);
    let cleared = false;
    const clearing = jobs.beginClear().then(() => { cleared = true; });
    await Bun.sleep(5);
    expect(cleared).toBe(false);
    expect(() => jobs.start({ runIds: ["a"], operationKey: "1f8fad5b-d9cb-469f-a165-70867728950e", consent: LIMITS })).toThrow("being cleared");
    release(); await clearing; jobs.finishClear();
    expect(readAiReview(getDrizzleDb().$client, "a")).toBeNull();
    expect(() => jobs.get(OPERATION)).toThrow("Review not found");
  });
  test("a run that is deleted while it is read leaves no answer", async () => {
    captureScene({ id: "a" });
    const { judge, sent, release } = held(), jobs = jobsWith(judge);
    jobs.start({ runIds: ["a"], operationKey: OPERATION, consent: LIMITS });
    while (!sent.length) await Bun.sleep(1);
    deleteRun("a"); release();
    expect((await finished(jobs)).runs[0]).toMatchObject({ status: "notReviewed", reason: "This run was deleted." });
    expect(getDrizzleDb().$client.query("SELECT count(*) n FROM run_reviews").get()).toEqual({ n: 0 });
  });
  test("deleting a run deletes its answer", async () => {
    captureScene({});
    const jobs = jobsWith(fakeJudge().judge);
    jobs.start({ runIds: ["run"], operationKey: OPERATION, consent: LIMITS }); await finished(jobs);
    deleteRun("run");
    expect(getDrizzleDb().$client.query("SELECT count(*) n FROM run_reviews").get()).toEqual({ n: 0 });
  });
});

test("a request needs both limits, known fields and different runs", () => {
  const good = { runIds: ["a"], operationKey: OPERATION, consent: LIMITS };
  expect(parseReviewRequest(good)).toEqual(good);
  for (const bad of [{ ...good, consent: undefined }, { ...good, consent: { maxCalls: 1 } }, { ...good, consent: { maxCalls: 0, maxCostUsd: 1 } }, { ...good, consent: { maxCalls: 1, maxCostUsd: 6 } }, { ...good, consent: { maxCalls: 1, maxCostUsd: -1 } },
    { ...good, runIds: [] }, { ...good, runIds: ["a", "a"] }, { ...good, runIds: Array.from({ length: 51 }, (_, index) => `r${index}`) }, { ...good, operationKey: "x" }, { ...good, model: "gpt" }]) expect(() => parseReviewRequest(bad)).toThrow();
});
