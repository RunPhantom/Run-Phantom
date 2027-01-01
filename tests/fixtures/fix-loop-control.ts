import { newCallId } from "../../src/call-id";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerReplayProject } from "../../src/agents-config";
import { stopStartedAgents } from "../../src/replay-processes";
import { callFixBriefTool } from "../../src/mcp/fix-brief-tool";
import type { DatasetRevision, Rule } from "../../src/evaluations/protocol";
import type { FixCheckView } from "../../src/evaluations/fix-loop-protocol";
import { agentProcess, ask, ASKS, base, behave, calls, captured, changes, check, command, daemon, dataset, db, deskRun, experiment, failing, finished, folder, git, hooks, INPUT, newTrace, overview, passing, plan, prompt, registerCommand, request, restart, rules, run, runner, send } from "./fix-loop-daemon";

const REFUND_ONCE: Rule = { kind: "toolCount", name: "issue_refund", groupBy: "", max: 1 };
const NO_ERRORS: Rule = { kind: "errors", max: 0 };
const summary = ({ result: { verdict, headline } }: FixCheckView) => [verdict, headline];

/** A judge at the address of the provider, which answers as `scripted` says. */
function scriptJudge() {
  type Met = "yes" | "no" | "unknown";
  const sent: string[] = [], judge: { answers: Array<[Met, Met] | Response | "hang">; tokens: number } = { answers: [], tokens: 900 }, real = globalThis.fetch;
  globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(url) !== "https://api.openai.com/v1/chat/completions") return real(url, init);
    sent.push(String(init?.body));
    const met = judge.answers.shift()!;
    if (met instanceof Response) return met;
    if (met === "hang") return new Promise<Response>((_resolve, reject) => { init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))); });
    return Response.json({ model: "gpt-4.1-mini", usage: { prompt_tokens: judge.tokens, completion_tokens: 40 }, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ requirements: met.map((value, index) => ({ id: `R${index + 1}`, note: `Read ${value}`, step: 0, met: value })) }) } }] });
  }, { preconnect: real.preconnect });
  const rubric: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Refund manners", threshold: 1, evidence: { toolPath: true }, requirements: [{ id: "asks", text: "Asks before it refunds" }, { id: "polite", text: "Stays polite" }] };
  return { sent, judge, rubric, limit: { judgeConsent: { maxCalls: 10, maxCostUsd: 1 } } };
}

await run({
  async fixed() {
    const runId = await captured();
    assert.deepEqual((await plan(rules(runId))).problem, null);
    await request(base, 400, { ...ask(rules(runId), 2), allowSideEffects: undefined });
    await request(base, 400, { ...ask(rules(runId), 2), allowSideEffects: "yes" });
    assert.match((await plan(rules(runId, []))).problem!, /at least one check/);
    assert.equal(calls.length, 0, "nothing runs before consent");
    behave(passing); prompt("Ask before you refund.");
    const body = ask(rules(runId), 2), started = await request<FixCheckView>(base, 202, body);
    assert.equal((await request<FixCheckView>(base, 202, body)).id, started.id, "the same request is the same check");
    await request(base, 409, { ...body, runs: 3 });
    await request(base, 409, ask(rules(runId), 1));
    const view = await finished(started.id);
    assert.deepEqual(summary(view), ["fixed", "Fixed 2 of 2"]);
    assert.equal(calls.length, 2);
    // The recorded prompt would be used in place of the new one, and the fix would never be tested.
    for (const call of calls) { assert.equal(call.systemPrompt, undefined); assert.equal(call.providerOptions, undefined); assert.deepEqual(call.messages, [{ role: "user", content: INPUT }]); }
    assert.equal(view.code!.status, "notRecorded");
    assert.deepEqual(view.code!.after, { commit: git("rev-parse", "HEAD").trim(), dirty: true });
    assert.ok(view.repeats.every(item => item.runId && item.status === "pass" && item.checks.length === 1));
    assert.ok(view.result.notes.includes("We do not know how often this failed before."));
    assert.ok(!JSON.stringify(db().query("SELECT record FROM code_versions").all()).includes("Ask before you refund"), "no contents are stored");
    const seen = await overview(runId);
    assert.deepEqual(seen.checks.map(item => item.id), [view.id]);
    assert.equal((await overview(view.repeats[0].runId!)).repeatOf?.id, view.id);

    const saved = await request<FixCheckView>(`${base}/${view.id}/case`, 201, { name: "Asks first", newDataset: "Refunds" });
    const revision = await request<DatasetRevision>(`/api/evaluations/datasets/${saved.savedCase!.datasetId}`);
    assert.deepEqual(revision.cases.map(({ name, input, rules: list, sourceRunId }) => ({ name, input, list, sourceRunId })), [{ name: "Asks first", input: INPUT, list: [ASKS], sourceRunId: runId }]);
    await request(`${base}/${view.id}/case`, 409, { name: "Again", datasetId: revision.datasetId });
    assert.deepEqual((await overview(runId)).sources.map(item => item.kind), ["case"]);
    behave({ ...passing, names: { "ai.model.id": "gpt-5.4-nano", "ai.model.provider": "openai", "ai.usage.inputTokens": "9310", "ai.usage.outputTokens": "760" } });
    const again = await check({ kind: "case", runId, datasetId: revision.datasetId, caseId: revision.cases[0].id }, 1);
    assert.deepEqual(summary(again), ["fixed", "Fixed 1 of 1"]);
    assert.deepEqual([again.repeats[0].costUsd, again.repeats[0].costEstimated], [0.002812, true], "a list price is never shown as a reported cost");
    behave(passing);
    // A second case must not disturb the first.
    const other = await check(rules(runId, [ASKS, REFUND_ONCE]), 1);
    await request(`${base}/${other.id}/case`, 201, { name: "Second", datasetId: revision.datasetId });
    const both = await request<DatasetRevision>(`/api/evaluations/datasets/${revision.datasetId}`);
    assert.deepEqual(both.cases[0], revision.cases[0]);
    assert.equal(both.cases.length, 2);
  },

  async failing() {
    const runId = await captured();
    behave([passing, failing] as never);
    const first = await check(rules(runId), 2);
    assert.deepEqual(summary(first), ["stillFailing", "Still failing 1 of 2"]);
    // The failed repeat has a recorded version and a known rate, so a check of it can say both.
    const failed = first.repeats.find(item => item.status === "fail")!.runId!;
    behave(passing); prompt("Ask before you refund.");
    const second = await check(rules(failed), 1);
    assert.deepEqual(summary(second), ["fixed", "Fixed 1 of 1"]);
    assert.deepEqual(second.result.before, { runs: 2, failed: 1 });
    assert.match(second.result.notes.join(" "), /1 of 2 times\. A failure that rare could stay away/);
    assert.deepEqual([second.code!.status, second.code!.files.map(file => file.path)], ["changed", ["prompts/system.md", "agent.json"]]);
    // Another check on the original must not borrow that rate for other checks.
    assert.equal((await check(rules(failed, [ASKS, REFUND_ONCE]), 1)).result.before, null);
  },
  async different() {
    const runId = await captured();
    // The first check passes now, another fails.
    behave({ reply: "Shall I refund it?", steps: [{ name: "issue_refund" }, { name: "issue_refund" }] });
    assert.deepEqual(summary(await check(rules(runId, [ASKS, REFUND_ONCE]), 1)), ["failsDifferently", "Fails differently 1 of 1"]);
    // Another input is not this input.
    behave({ ...passing, input: "Something else" });
    const other = await check(rules(runId), 1);
    assert.deepEqual(summary(other), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.match(other.repeats[0].problem!, /same input/);
  },

  async late() {
    const twice = await captured({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }] });
    behave({ steps: [{ name: "issue_refund" }], lateSteps: [{ name: "issue_refund" }], lateMs: 1_200 });
    assert.deepEqual(summary(await check(rules(twice, [REFUND_ONCE]), 1)), ["stillFailing", "Still failing 1 of 1"], "a step within the quiet time is graded");
    behave({ steps: [{ name: "issue_refund" }], lateSteps: [{ name: "issue_refund" }], lateMs: 4_000 });
    assert.deepEqual(summary(await check(rules(twice, [REFUND_ONCE]), 1)), ["stillFailing", "Still failing 1 of 1"], "a step after the first grade is graded again");
  },
  async foreign() {
    const needsRefund: Rule = { kind: "tools", operation: "exact", names: ["issue_refund"] }, old = newCallId(), runId = newTrace();
    await send(runId, INPUT, { steps: [] }, { "runphantom.event.id": old });
    behave({ steps: [], lateSteps: [{ name: "issue_refund" }], lateMs: 4_000, lateNames: { "runphantom.replay.run_id": "someone-else" } });
    const late = await check(rules(runId, [needsRefund]), 1);
    assert.deepEqual(summary(late), ["couldNotCheck", "Could not check 1 of 1"], "a late step of another run proves no fix");
    assert.match(late.repeats[0].problem!, /name another run/);
    behave({ steps: [{ name: "issue_refund" }], names: { "runphantom.event.id": old } });
    assert.deepEqual(summary(await check(rules(runId, [needsRefund]), 1)), ["fixed", "Fixed 1 of 1"], "an agent may repeat the event ID of the run that it plays again");
  },
  async open() {
    const twice = await captured({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }] });
    behave({ steps: [{ name: "issue_refund" }], holdRootMs: 4_000 });
    assert.deepEqual(summary(await check(rules(twice, [REFUND_ONCE]), 1)), ["fixed", "Fixed 1 of 1"], "an open step is waited for");
    behave({ steps: [{ name: "issue_refund" }] });
    const clean = await check(rules(twice, [REFUND_ONCE]), 1);
    assert.deepEqual(summary(clean), ["fixed", "Fixed 1 of 1"]);
    const graded = clean.repeats[0].runId!;
    await request(`/api/runs/${graded}`, 200, { display_name: "Renamed" }, "PATCH").catch(() => undefined);
    assert.deepEqual(summary(await finished(clean.id)), ["fixed", "Fixed 1 of 1"], "a new name is not a new step");
    const root = db().query("SELECT id FROM spans WHERE run_id=? AND coalesce(parent_span_id,'')=''").get(graded) as { id: string };
    await send(graded, INPUT, { steps: [{ name: "issue_refund" }] }, {}, { root: root.id, at: Date.now() }, "steps");
    const changed = await finished(clean.id);
    assert.deepEqual(summary(changed), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.match(changed.repeats[0].problem!, /New steps arrived/);
    await request(`/api/runs/${graded}`, 200, undefined, "DELETE");
  },

  async errors() {
    const runId = await captured({ steps: [{ name: "issue_refund", error: "Ledger is closed" }] });
    // The agent says it failed and still sends its trace. That trace proves the failure.
    behave({ steps: [{ name: "issue_refund", error: "Ledger is closed" }], status: 500, error: "Ledger is closed" });
    const traced = await check(rules(runId, [NO_ERRORS]), 2);
    assert.deepEqual(summary(traced), ["stillFailing", "Still failing 2 of 2"]);
    assert.equal(traced.result.counts.sameFailure + traced.result.counts.unclearFailure, 2);
  },
  async untraced() {
    const runId = await captured({ steps: [{ name: "issue_refund", error: "Ledger is closed" }] }), before = calls.length;
    behave({ trace: false, status: 500, error: "No database" });
    const silent = await check(rules(runId, [NO_ERRORS]), 5);
    assert.deepEqual(summary(silent), ["couldNotCheck", "Could not check 5 of 5"]);
    assert.match(silent.problem!, /Stopped after 1 of 5/);
    assert.match(silent.repeats[0].problem!, /No database/);
    assert.equal(calls.length - before, 1, "it does not go on acting on real data without evidence");
    assert.deepEqual(db().query("SELECT id FROM runs WHERE id NOT IN (SELECT run_id FROM spans)").all(), [], "no empty run stays under Runs");
  },
  async done() {
    const runId = await captured({ steps: [{ name: "issue_refund", error: "Ledger is closed" }] });
    // "Done" without a trace is not a pass either.
    behave({ trace: false });
    assert.deepEqual(summary(await check(rules(runId, [NO_ERRORS]), 1)), ["couldNotCheck", "Could not check 1 of 1"]);
  },

  /** A trace that ends before the mistake passes every check for something that must not happen. */
  async unfinished() {
    const twice = await captured({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }] });
    const NEVER: Rule = { kind: "output", operation: "notContains", value: "cannot" };
    for (const [act, why] of [[{ reply: "Sorry, please try again later.", modelError: "429 You exceeded your current quota" }, /The last model call failed/],
      [{ reply: "Let me look at the order first. The order 4471 was paid on the 3rd and I will now", finish: "length" }, /reply was cut off.*output limit/], [{ reply: "The order", finish: "content-filter" }, /provider stopped the reply/]] as const) for (const list of [[REFUND_ONCE], [REFUND_ONCE, NEVER]]) {
      behave(act);
      const view = await check(rules(twice, list), 2);
      assert.deepEqual(summary(view), ["couldNotCheck", "Could not check 2 of 2"], JSON.stringify(act));
      for (const repeat of view.repeats) { assert.match(repeat.problem!, why); assert.match(repeat.checks[0].reason, why); }
    }
    // The same mistake is still found, and a run that ends well is still a fix.
    behave({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }], modelError: "429 You exceeded your current quota" });
    assert.deepEqual(summary(await check(rules(twice, [REFUND_ONCE]), 1)), ["stillFailing", "Still failing 1 of 1"]);
    behave({ steps: [{ name: "issue_refund" }], finish: "stop" });
    assert.deepEqual(summary(await check(rules(twice, [REFUND_ONCE]), 1)), ["fixed", "Fixed 1 of 1"]);
  },
  async broken() {
    const twice = await captured({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }] }), source = rules(twice, [REFUND_ONCE]);
    behave({ steps: [], status: 500, error: "Cannot read properties of undefined" });
    const crashed = await check(source, 2);
    assert.deepEqual(summary(crashed), ["couldNotCheck", "Could not check 2 of 2"]);
    assert.match(crashed.repeats[0].problem!, /did not finish this run\..*Cannot read properties/);
    const from = calls.length;
    // The agent sends its trace and then never answers.
    behave({ steps: [], hangMs: 6_000 });
    const hung = await runner({ callMs: 1_500, lateMs: 500 }).check(source, 3);
    assert.deepEqual(summary(hung), ["couldNotCheck", "Could not check 3 of 3"]);
    assert.match(hung.problem!, /may still be working/);
    assert.equal(calls.length - from, 1, "another run must not start beside it");
    // The connection breaks, or a step stays open. Either way the agent may still be at work.
    for (const unfinished of [{ ...passing, hangUp: true as const }, { ...passing, holdRootMs: 5_000 }]) {
      const before = calls.length;
      behave(unfinished);
      const left = await runner({ waitMs: 2_500, quietMs: 500, lateMs: 500 }).check(source, 3);
      assert.equal(left.result.verdict, "couldNotCheck");
      assert.match(left.problem!, /may still be working/);
      assert.equal(calls.length - before, 1);
    }
  },
  /** The agent caught its own error, or answered nothing, and still says "done". */
  async hidden() {
    const NOT: Rule = { kind: "output", operation: "notContains", value: "I refunded it" }, source = rules(await captured(), [NOT]);
    for (const act of [{ reply: "Sorry, something went wrong.", error: "TypeError: boom" }, { reply: "", error: "TypeError: boom" }, { reply: "" }, { reply: '""' }]) {
      behave(act);
      const view = await check(source, 1);
      assert.deepEqual(summary(view), ["couldNotCheck", "Could not check 1 of 1"], JSON.stringify(act));
      assert.match(view.repeats[0].problem!, act.error ? /ended with an error/ : /without a reply/);
    }
    // A check that has nothing to do with the reply decides, so only the empty reply holds the proof back.
    const twice = rules(await captured({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }] }), [REFUND_ONCE]);
    behave({ reply: '""', steps: [{ name: "issue_refund" }] });
    const quotes = await check(twice, 1);
    assert.deepEqual(summary(quotes), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.match(quotes.repeats[0].problem!, /without a reply/);
    // The workflow around the agent ends well although the agent inside it failed.
    const never: Rule = { kind: "tools", operation: "forbidden", names: ["issue_refund"] }, wrapped = { steps: [{ name: "lookup_order" }], wrapped: true as const };
    const inner = rules(await captured({ ...failing, wrapped: true }), [never]);
    behave({ ...wrapped, error: "Max turns (1) exceeded" });
    const broken = await check(inner, 1);
    assert.deepEqual(summary(broken), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.match(broken.repeats[0].problem!, /ended with an error/);
    behave({ ...wrapped, reply: "Your refund is being looked at." });
    assert.deepEqual(summary(await check(inner, 1)), ["fixed", "Fixed 1 of 1"]);
  },
  async proven() {
    const NOT: Rule = { kind: "output", operation: "notContains", value: "I refunded it" }, source = rules(await captured(), [NOT]);
    // The same error still proves a failure.
    behave({ ...failing, error: "TypeError: boom" });
    assert.deepEqual(summary(await check(source, 1)), ["stillFailing", "Still failing 1 of 1"]);
  },
  /** Text of a deleted run must not come back with the next write of a check that is still going. */
  async deleted() {
    const runId = await captured(), stored = () => JSON.stringify(db().query("SELECT record FROM evaluation_fix_checks").all());
    behave([{ ...passing, reply: "Shall I refund? PRIVATEWORD" }, passing] as never);
    const started = await request<FixCheckView>(base, 202, ask(rules(runId), 2));
    let first: string | null = null;
    while (!first) { await Bun.sleep(50); first = (await request<FixCheckView>(`${base}/${started.id}`)).repeats[0]?.runId ?? null; }
    assert.ok(stored().includes("PRIVATEWORD"));
    await request(`/api/runs/${first}`, 200, undefined, "DELETE");
    assert.ok(!stored().includes("PRIVATEWORD"));
    const view = await finished(started.id);
    assert.ok(!stored().includes("PRIVATEWORD"), "the end of the check does not write it again");
    assert.deepEqual([view.repeats[0].checks, view.repeats[1].checks.length, view.repeats[1].problem], [[], 1, null]);
    assert.match(view.repeats[0].problem!, /was deleted/);
    // The original goes while its check runs.
    const other = await request<FixCheckView>(base, 202, ask(rules(runId), 1));
    await request(`/api/runs/${runId}`, 200, undefined, "DELETE");
    const status = () => db().query("SELECT status,run_id run,record FROM evaluation_fix_checks WHERE id=?").get(other.id) as { status: string; run: string | null; record: string | null };
    for (const end = Date.now() + 40_000; status().status === "running" && Date.now() < end;) await Bun.sleep(100);
    assert.deepEqual([status().status === "running", status().run, status().record], [false, null, null]);
  },
  async claims() {
    const twice = await captured({ steps: [{ name: "issue_refund" }, { name: "issue_refund" }] }), source = rules(twice, [REFUND_ONCE]);
    const old = await captured({ steps: [{ name: "issue_refund" }] });
    behave({ steps: [], reuse: old });
    const reused = await check(source, 1);
    assert.deepEqual(summary(reused), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.match(reused.repeats[0].problem!, /already existed/);
    behave({ steps: [{ name: "issue_refund" }], twinMs: 4_000 });
    const twin = await check(source, 1);
    assert.deepEqual(summary(twin), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.match(twin.repeats[0].problem!, /Two traces claim/);
    // After the answer, a second trace takes it back.
    behave({ steps: [{ name: "issue_refund" }], twinMs: 9_500 });
    const early = await check(source, 1);
    assert.equal(early.result.verdict, "fixed");
    for (const end = Date.now() + 8_000; Date.now() < end && (await finished(early.id)).result.verdict === "fixed";) await Bun.sleep(200);
    assert.equal((await finished(early.id)).result.verdict, "couldNotCheck");
  },
  async limits() {
    const runId = await captured(), { sent, judge: scripted, rubric, limit } = scriptJudge();
    assert.match((await plan(rules(runId, [rubric]))).problem!, /Add your OpenAI key in Settings first/, "without a key every new run would be for nothing");
    process.env.OPENAI_API_KEY = "test-key";
    const { problem, judge } = await plan(rules(runId, [rubric]));
    assert.deepEqual([problem, judge.perRun, judge.original, judge.limit!.targets.map(item => [item.provider, item.model, item.sends.includes("toolPath")])], [null, 1, 1, [["openai", "gpt-4.1-mini", true]]]);
    assert.ok(judge.limit!.perRunUsd! > 0);
    assert.match((await request<{ error: string }>(base, 400, ask(rules(runId, [rubric]), 2, { allowModelJudges: true }))).error, /call and a cost limit/);
    assert.match((await request<{ error: string }>(base, 400, ask(rules(runId, [rubric]), 2, { judgeConsent: { maxCalls: 2, maxCostUsd: 1 } }))).error, /up to 3 judge calls, and the limit allows 2/);
    assert.deepEqual([calls.length, sent.length], [0, 0]);

    behave(passing);
    scripted.answers = [["no", "yes"], ["yes", "yes"], ["yes", "yes"]];
    const fixed = await check(rules(runId, [rubric]), 2, limit);
    assert.deepEqual([...summary(fixed), sent.length, fixed.judgeSpend?.calls], ["fixed", "Fixed 2 of 2", 3, 3]);
    assert.deepEqual(fixed.checks[0].requirements, [{ id: "asks", met: "no", note: "Read no" }, { id: "polite", met: "yes", note: "Read yes" }]);
    const runs = calls.length, asked = sent.length, minimum = judge.limit!.minimumUsd!;
    assert.match((await request<{ error: string }>(base, 400, ask(rules(runId, [rubric]), 1, { judgeConsent: { maxCalls: 2, maxCostUsd: minimum * 0.9 } }))).error, /^Allow at least \$0\.\d{4} for the model judge\. It reads the original run first, and grading a new run needs at least/);
    assert.deepEqual([calls.length, sent.length], [runs, asked], "a limit that cannot pay for one run starts nothing");
  },
  async requirements() {
    process.env.OPENAI_API_KEY = "test-key";
    const runId = await captured(), { judge: scripted, rubric, limit } = scriptJudge();
    behave(passing);
    scripted.answers = [["no", "yes"], ["yes", "no"]];
    assert.deepEqual(summary(await check(rules(runId, [rubric]), 1, limit)), ["failsDifferently", "Fails differently 1 of 1"], "another requirement is another failure");
    scripted.answers = [["no", "yes"], ["no", "no"]];
    assert.deepEqual(summary(await check(rules(runId, [rubric]), 1, limit)), ["stillFailing", "Still failing 1 of 1"]);
  },
  async expected() {
    process.env.OPENAI_API_KEY = "test-key";
    const runId = await captured(), { sent, judge: scripted, rubric, limit } = scriptJudge();
    behave(passing);
    const wanted: Rule = { ...rubric, evidence: { toolPath: true, expectedAnswer: true } };
    assert.match((await plan(rules(runId, [wanted]))).problem!, /no expected answer/);
    const { datasetId, version } = await request<DatasetRevision>("/api/evaluations/datasets", 201, { name: "Expected" });
    const saved = await request<DatasetRevision>(`/api/evaluations/datasets/${datasetId}`, 201, { expectedVersion: version, cases: [{ name: "Refund", sourceRunId: runId, expectedAnswer: "Shall I refund order 4471 first?", tags: [], rules: [wanted] }] }, "PUT");
    scripted.answers = [["no", "yes"], ["yes", "yes"]];
    assert.deepEqual(summary(await check({ kind: "case", runId, datasetId: saved.datasetId, caseId: saved.cases[0].id }, 1, limit)), ["fixed", "Fixed 1 of 1"]);
    assert.ok(sent.slice(-2).every(body => body.includes("Shall I refund order 4471 first?")), "the judge reads the expected answer of the case");
  },
  async cases() {
    // One run can fail two cases. An answer about one is no answer about the other.
    const { datasetId, version } = await request<DatasetRevision>("/api/evaluations/datasets", 201, { name: "Refunds" }), NEVER: Rule = { kind: "toolCount", name: "issue_refund", groupBy: "", max: 0 }, runId = await captured();
    const { cases } = await request<DatasetRevision>(`/api/evaluations/datasets/${datasetId}`, 201, { expectedVersion: version, cases: [["Asks", ASKS], ["Never refunds", NEVER]].map(([name, rule]) => ({ name, sourceRunId: runId, tags: [], rules: [rule] })) }, "PUT");
    const { id: experimentId } = await request<{ id: string }>("/api/evaluations/experiments", 202, { datasetId, name: "Both", assignments: cases.map(item => ({ caseId: item.id, runId })) });
    while ((await request<{ status: string }>(`/api/evaluations/experiments/${experimentId}`)).status !== "completed") await Bun.sleep(50);
    behave({ ...passing, steps: failing.steps });
    const fixed = await check({ kind: "experiment", experimentId, caseId: cases[0].id }, 1);
    assert.deepEqual([...summary(fixed), fixed.caseName], ["fixed", "Fixed 1 of 1", "Asks"]);
    const seen = await overview(runId);
    assert.deepEqual(seen.checks.map(item => [item.caseName, item.source]), [["Asks", { kind: "experiment", experimentId, caseId: cases[0].id }]]);
    assert.equal(seen.sources.filter(item => item.kind === "experiment").length, 2);
    // The run failed, and only its input is missing. Saying that it did not fail would be wrong.
    const long = await plan(rules(await captured(failing, "Long context. ".repeat(3_000))));
    assert.match(long.problem!, /^The input of the original run is too long, was redacted or was not recorded/);
    assert.match(long.checks[0].reason, /^Not checked, because the input/);
    process.env.OPENAI_API_KEY = "test-key";
    const scored: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Asks first", threshold: 1 };
    assert.match((await request<{ error: string }>(base, 400, ask(rules(runId, [scored]), 1, { judgeConsent: { maxCalls: 2, maxCostUsd: 0 } }))).error, /^Allow at least/);
    // The run is deleted while its check goes on. Nothing of it may stay.
    const gone = await captured({ ...failing, reply: "PRIVATE-MARKER done" });
    behave({ ...passing, delayMs: 1_000 });
    const asked = calls.length, going = await request<FixCheckView>(base, 202, ask(rules(gone), 1));
    while (calls.length === asked) await Bun.sleep(20);
    await fetch(`http://127.0.0.1:${daemon.port}/api/runs/${gone}`, { method: "DELETE" });
    for (const end = Date.now() + 30_000; Date.now() < end && (db().query("SELECT status FROM evaluation_fix_checks WHERE id=?").get(going.id) as { status: string }).status === "running";) await Bun.sleep(100);
    await request(`${base}/${going.id}`, 410);
    assert.ok(!JSON.stringify(db().query("SELECT * FROM evaluation_fix_checks").all()).includes("PRIVATE-MARKER"));
    // A gateway gives up on an agent that goes on, so the next run must not start beside it.
    behave({ ...passing, status: 504, error: "Upstream timed out" });
    const before = calls.length, late = await check(rules(runId), 3);
    assert.deepEqual([calls.length - before, late.result.verdict], [1, "couldNotCheck"]);
    assert.match(late.problem!, /may still be working/);
    assert.equal((await check(rules(await captured(failing, `${"a".repeat(98)}\u{1f600}\u{1f600} and more`)), 1)).runName, `${"a".repeat(98)}\u{1f600}…`);
  },
  async silent() {
    process.env.OPENAI_API_KEY = "test-key";
    const runId = await captured(), { sent, judge, rubric, limit } = scriptJudge(), minimum = (await plan(rules(runId, [rubric]))).judge.limit!.minimumUsd!, { checks, check: askJudge, generation } = runner({ quietMs: 300, lateMs: 700 });
    behave(passing);
    // The judge uses up the limit, is refused, or answers nonsense. The agent stops where no further answer can come.
    const ends = async (first: typeof judge.answers, count: number, extra = limit) => { judge.answers = [["no", "yes"], ...first]; const runs = calls.length, view = await askJudge(rules(runId, [rubric]), count, extra); return { view, ran: calls.length - runs, reason: view.repeats.at(-1)!.problem! }; };
    judge.tokens = 20_000;
    const spentUp = await ends([["yes", "yes"], ["yes", "yes"], ["yes", "yes"]], 5, { judgeConsent: { maxCalls: 10, maxCostUsd: Math.max(minimum, 0.02) } });
    judge.tokens = 900;
    assert.ok(spentUp.ran < 5 && spentUp.view.result.verdict === "couldNotCheck");
    assert.match(spentUp.view.problem!, /^Stopped after \d of 5\. The cost limit has \$0\.\d{4} left, and grading another run/);
    assert.ok(spentUp.view.repeats.every(item => item.status === "pass"), "every run of the agent was graded");
    const denied = await ends([new Response("no", { status: 401 })], 3);
    assert.deepEqual([denied.ran, denied.view.result.verdict], [1, "couldNotCheck"]);
    assert.match(denied.view.problem!, /HTTP 401\.$/);
    for (const status of [400, 402, 404, 500]) assert.equal((await ends([new Response("no", { status })], 3)).ran, 1, `HTTP ${status}`);
    // The judge is silent about the original run, and another check of it failed. The agent must not run for that.
    const both = calls.length;
    judge.answers = [new Response("no", { status: 401 })];
    const unanswered = await askJudge(rules(runId, [ASKS, rubric]), 3, limit);
    assert.deepEqual([calls.length, unanswered.result.verdict], [both, "couldNotCheck"]);
    assert.match(unanswered.problem!, /could not decide about the original run\. .*HTTP 401\.$/);
    // One question at a time is paid for, so a limit for one is enough to start with.
    assert.equal((await ends([["yes", "yes"]], 1, { judgeConsent: { maxCalls: 2, maxCostUsd: Math.ceil(minimum * 10_000) / 10_000 } })).view.result.headline, "Fixed 1 of 1");
    // The limit pays for the original answer, and not for another one. The agent must not run for that.
    const agentRuns = calls.length;
    judge.tokens = 12_000;
    const usedUp = await ends([], 3, { judgeConsent: { maxCalls: 10, maxCostUsd: minimum * 1.2 } }).catch(() => null), last = checks.overview(runId).checks[0], shown = checks.get(last.id);
    judge.tokens = 900; judge.answers = [];
    assert.equal(calls.length, agentRuns, "no run for a limit that is used up");
    assert.equal(usedUp, null);
    assert.match(shown.problem!, /^The cost limit has \$0\.\d{4} left, and grading another run/);
    // What a finished run lacks, the next one lacks too. This holds for a failed case whose judge check was undecided as well.
    const general: Rule = { ...rubric, requirements: undefined, evidence: { toolPath: true } }, bare = await captured({ ...failing, bare: true });
    const { datasetId, version } = await request<DatasetRevision>("/api/evaluations/datasets", 201, { name: "General" });
    const revision = await request<DatasetRevision>(`/api/evaluations/datasets/${datasetId}`, 201, { expectedVersion: version, cases: [{ name: "Both", sourceRunId: bare, tags: [], rules: [ASKS, JSON.parse(JSON.stringify(general)) as Rule] }] }, "PUT");
    const { id: experimentId } = await request<{ id: string }>("/api/evaluations/experiments", 202, { datasetId, name: "Both", assignments: [{ caseId: revision.cases[0].id, runId: bare }], ...limit });
    while ((await request<{ status: string }>(`/api/evaluations/experiments/${experimentId}`)).status !== "completed") await Bun.sleep(50);
    assert.match((await plan({ kind: "experiment", experimentId, caseId: revision.cases[0].id })).problem!, /cannot read the original run\. No system prompt was captured/);
    // Broken arguments may be the very fault that was fixed, so they must not stop the check.
    const loose = await captured({ ...failing, rawArgs: '{"orderId": 4471' }), graded = async (runId: string, list: Rule[]) => {
      const { datasetId, version } = await request<DatasetRevision>("/api/evaluations/datasets", 201, { name: "One" });
      const { cases } = await request<DatasetRevision>(`/api/evaluations/datasets/${datasetId}`, 201, { expectedVersion: version, cases: [{ name: "One", sourceRunId: runId, tags: [], rules: list }] }, "PUT");
      const { id } = await request<{ id: string }>("/api/evaluations/experiments", 202, { datasetId, name: "One", assignments: [{ caseId: cases[0].id, runId }], ...limit });
      while ((await request<{ status: string }>(`/api/evaluations/experiments/${id}`)).status !== "completed") await Bun.sleep(50);
      return { kind: "experiment" as const, experimentId: id, caseId: cases[0].id };
    };
    const lostOnce = await graded(loose, [ASKS, rubric]), lostPlan = await plan(lostOnce);
    assert.deepEqual([lostPlan.problem, lostPlan.checks[1].status], [null, "inconclusive"]);
    judge.answers = [["yes", "yes"]];
    assert.deepEqual(summary(await askJudge(lostOnce, 1, { judgeConsent: { maxCalls: 1, maxCostUsd: Math.ceil(lostPlan.judge.limit!.minimumUsd! * 10_000) / 10_000 } })), ["fixed", "Fixed 1 of 1"], "the lowest limit is enough for a short run");
    // The same run without an experiment. The judge reads what was recorded of it, and that answer passes nothing. Another check already shows the failure.
    judge.answers = [["yes", "yes"], ["yes", "yes"]];
    assert.deepEqual(summary(await askJudge(rules(loose, [ASKS, rubric]), 1, limit)), ["fixed", "Fixed 1 of 1"]);
    // Two judge checks for one run, at the lowest limit.
    const two = await graded(runId, [ASKS, rubric, { ...rubric, rubric: "Again" } as Rule]).catch(() => null);
    assert.ok(two); judge.answers = [["yes", "yes"], ["yes", "yes"]];
    assert.deepEqual(summary(await askJudge(two, 1, { judgeConsent: { maxCalls: 2, maxCostUsd: Math.ceil((await plan(two)).judge.limit!.minimumUsd! * 10_000) / 10_000 } })), ["fixed", "Fixed 1 of 1"]);
    // A run with another input is not the fault of the judge.
    behave({ ...passing, input: "Something else" }); judge.answers = [["no", "yes"]];
    const elsewhere = await askJudge(rules(runId, [rubric]), 1, limit);
    assert.match(elsewhere.repeats[0].problem!, /same input/); assert.equal(elsewhere.problem, null);
    behave(passing);
    const nonsense = await ends([new Response("nonsense")], 1);
    assert.match(nonsense.reason, /^The model judge gave no answer\. /);
    const unsure = await ends([["yes", "unknown"]], 1);
    assert.equal(unsure.reason, "The model judge could not tell whether every requirement is met.");
    judge.answers = [new Response("later", { status: 429 })];
    const unread = await askJudge(rules(runId, [rubric]), 1, limit);
    assert.match(unread.problem!, /^The model judge could not decide about the original run\. .*HTTP 429\.$/);
    assert.ok(!unread.result.notes.join().includes("did not fail"));
    judge.answers = [["no", "yes"], "hang"];
    const from = sent.length, open = checks.start(ask(rules(runId, [rubric]), 1, limit), generation);
    while (sent.length < from + 2) await Bun.sleep(20);
    assert.deepEqual((await checks.cancel(open.id)).judgeSpend, { calls: 2, costUsd: null }, "a call that was cut off was still sent");

  },
  async judged() {
    process.env.OPENAI_API_KEY = "test-key";
    const rubric: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Asks first", threshold: 1 }, runId = await captured();
    let asked = 0;
    const judge = () => { asked++; return Promise.resolve({ status: asked === 1 ? "fail" as const : "pass" as const, source: "llm" as const, evaluatorVersion: "rubric:2", score: asked === 1 ? 0 : 1, reason: "Read", actual: null, expected: null, spanIds: [], redacted: false, truncated: false }); };
    const { check: judgedCheck } = runner({ quietMs: 300, lateMs: 1_500 }, judge), source = rules(runId, [rubric]);
    behave(passing);
    assert.deepEqual(summary(await judgedCheck(source, 2, { allowModelJudges: true })), ["fixed", "Fixed 2 of 2"]);
    assert.equal(asked, 3, "one for the original and one for each run");
    asked = 0;
    // The step has to arrive after the judge was asked and before the last look, 5 to 10 seconds in. CI once needed over a second more.
    behave({ ...passing, lateSteps: [{ name: "lookup_order" }], lateMs: 7_500 });
    const late = await runner({ quietMs: 300, lateMs: 5_000 }, judge).check(source, 1, { allowModelJudges: true });
    assert.deepEqual(summary(late), ["couldNotCheck", "Could not check 1 of 1"]);
    assert.equal(asked, 2, "late steps never cost more calls than were agreed to");
  },

  async moving() {
    const runId = await captured();
    behave(passing);
    let from = calls.length;
    hooks.before = count => { if (count - from === 2) prompt("Edited while it ran"); };
    const moved = await check(rules(runId), 4);
    assert.deepEqual(summary(moved), ["couldNotCheck", "Could not check"]);
    assert.deepEqual(moved.changedDuring, ["prompts/system.md"]);
    assert.equal(calls.length - from, 2);
    // The last repeat has no later one to compare with, so the code is read once more after it.
    from = calls.length;
    hooks.before = () => prompt("Edited during the only run");
    assert.deepEqual(summary(await check(rules(runId), 1)), ["couldNotCheck", "Could not check"]);
  },
  async undone() {
    const runId = await captured();
    behave(passing); prompt("Edited during the only run");
    // Edited and taken back while it ran.
    hooks.before = () => { prompt("Tried something"); prompt("Edited during the only run"); };
    const undone = await check(rules(runId), 1);
    assert.deepEqual([...summary(undone), ...undone.changedDuring], ["couldNotCheck", "Could not check", "prompts/system.md"]);
    hooks.before = null;
    fs.rmSync(path.join(folder, ".git"), { recursive: true });
    const loose = await check(rules(runId), 1);
    assert.deepEqual(summary(loose), ["fixed", "Fixed 1 of 1"]);
    assert.match(loose.codeProblem!, /not in a Git repository/);
    assert.equal(loose.code!.after, null);
  },

  async stopping() {
    const secret = "PRIVATE-MARKER-4471", runId = await captured({ reply: secret });
    behave({ ...passing, delayMs: 30_000 });
    const started = await request<FixCheckView>(base, 202, ask(rules(runId), 3));
    while (!calls.length) await Bun.sleep(20);
    const stopped = await request<FixCheckView>(`${base}/${started.id}/cancel`, 200, {});
    assert.deepEqual([stopped.status, ...summary(stopped)], ["cancelled", "couldNotCheck", "Could not check 3 of 3"]);
    assert.match(stopped.repeats[0].problem!, /Stopped before it finished\. It may have changed data/);
    // Stopped while it still looked for late steps, after every run had passed.
    behave(passing);
    const almost = await request<FixCheckView>(base, 202, ask(rules(runId), 1));
    while ((await request<FixCheckView>(`${base}/${almost.id}`)).progress?.step !== "late") await Bun.sleep(20);
    assert.equal((await plan(rules(runId))).busy?.runId, runId);
    assert.deepEqual(summary(await request<FixCheckView>(`${base}/${almost.id}/cancel`, 200, {})), ["couldNotCheck", "Could not check"]);
    const calledBefore = calls.length;
    behave({ ...passing, delayMs: 30_000 });
    const body = ask(rules(runId), 3), second = await request<FixCheckView>(base, 202, body);
    while (calls.length < calledBefore + 1) await Bun.sleep(20);
    await request("/api/clear", 200, {});
    await request(`${base}/${second.id}`, 410);
    await request(base, 410, body);
    await Bun.sleep(300);
    assert.equal(calls.length, calledBefore + 1, "a cleared request never runs again");
    for (const { name } of db().query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>) assert.ok(!JSON.stringify(db().query(`SELECT * FROM "${name}"`).all()).includes(secret), name);
    assert.deepEqual(db().query("SELECT (SELECT count(*) FROM code_versions) codes,(SELECT count(*) FROM run_code_versions) runs").get(), { codes: 0, runs: 0 });

    const next = await captured();
    const third = await request<FixCheckView>(base, 202, ask(rules(next), 3));
    while (calls.length < calledBefore + 2) await Bun.sleep(20);
    await restart();
    const interrupted = await request<FixCheckView>(`${base}/${third.id}`);
    assert.deepEqual([interrupted.status, ...summary(interrupted)], ["interrupted", "couldNotCheck", "Could not check 3 of 3"]);
    assert.equal(calls.length, calledBefore + 2);
    // As left by a crash.
    db().exec("DROP TRIGGER evaluation_fix_checks_identity"); db().query("UPDATE evaluation_fix_checks SET status='running' WHERE id=?").run(third.id);
    await restart();
    assert.match((await request<FixCheckView>(`${base}/${third.id}`)).problem!, /restarted/);
  },

  async refusals() {
    const good = await captured(passing), bad = await captured();
    assert.match((await plan(rules(good))).problem!, /did not fail/);
    await request(base, 409, ask(rules(good), 1));
    await request(`${base}/plan`, 404, { source: rules("missing") });
    for (const runs of [0, 11, 1.5, "5"]) await request(base, 400, { ...ask(rules(bad), 1), runs });
    const rubric: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Asks first", threshold: 1 };
    process.env.OPENAI_API_KEY = "test-key";
    const judged = await plan(rules(bad, [rubric]));
    const { minimumUsd, ...asked } = judged.judge;
    assert.deepEqual([judged.problem, asked], [null, { perRun: 1, original: 1 }]); assert.ok(minimumUsd! > 0 && minimumUsd! < 0.05, String(minimumUsd));
    assert.match((await request<{ error: string }>(base, 400, ask(rules(bad, [rubric]), 1))).error, /allowModelJudges/);
    fs.rmSync(path.join(process.env.HOME!, ".runphantom/agents.json"));
    const lost = await plan(rules(bad));
    assert.equal(lost.agentReady, false);
    assert.match(lost.problem!, /setup-agent-replay/);
    assert.match((await check(rules(bad), 1)).problem!, /does not know how to run shop/);
    // The name that OpenTelemetry has for an agent does not connect the run to a replay agent, so the answer says which one does.
    const unnamed = crypto.randomUUID().replaceAll("-", "");
    await send(unnamed, INPUT, failing, { "ai.telemetry.metadata.runphantom.eventName": "", "gen_ai.agent.name": "shop" });
    assert.match((await plan(rules(unnamed))).problem!, /does not name its agent.*Set the attribute runphantom\.event\.name .*\.runphantom\/agents\.yaml/);
    assert.match((await request<{ error: string }>(base, 409, ask(rules(unnamed), 1))).error, /runphantom\.event\.name/);
    for (const headers of [{ origin: "https://attacker.example" }, { "sec-fetch-site": "cross-site" }]) {
      const response = await fetch(`http://127.0.0.1:${daemon.port}${base}`, { method: "POST", headers: { "content-type": "application/json", ...headers } as Record<string, string>, body: JSON.stringify(ask(rules(bad), 1)) });
      assert.equal(response.status, 403);
    }
    assert.equal(calls.length, 0);
    await request(`/api/runs/${bad}`, 200, undefined, "DELETE");
    await request(base, 404, ask(rules(bad), 1));
  },

  async prove() {
    const key = "asks-first", revision = await request<DatasetRevision>("/api/evaluations/datasets/import", 201, { format: "runphantom-evaluations/v2", key: "refunds", name: "Refunds", cases: [{ key, name: "Asks before a refund", input: INPUT, rules: [ASKS] }] }), caseId = revision.cases[0].id;
    const passed = await experiment(revision, await captured(passing), "Good"), failed = await experiment(revision, await captured(), "Bad");
    const brief = `/api/evaluations/experiments/${failed.id}/cases/${caseId}/fix-brief`, { text } = await request<{ text: string }>(brief);
    assert.match(text, /Check 1 of 1 failed/);
    assert.match(text, new RegExp(`runphantom eval prove --experiment ${failed.id} --case ${caseId}`));
    assert.ok(text.includes(`http://localhost:${daemon.port}/runs/`));
    // Random IDs and the port can hold the digits 4471 by chance.
    assert.ok(!/\b4471\b/.test(text.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}|localhost:\d+/g, "")) && !text.includes("refunded it"), "no text of the run");
    assert.deepEqual(await callFixBriefTool("get_fix_brief", { experimentId: failed.id, caseId }, `http://127.0.0.1:${daemon.port}`), { content: [{ type: "text", text }] });
    await request(`/api/evaluations/experiments/${passed.id}/cases/${caseId}/fix-brief`, 409);
    await request(`/api/evaluations/experiments/${failed.id}/cases/nothing/fix-brief`, 404);
    assert.deepEqual((await overview(failed.results[0].runId)).sources.map(item => [item.kind, item.caseName]), [["experiment", "Asks before a refund"]]);

    const args = ["--experiment", failed.id, "--case", caseId, "--runs", "1"];
    const asked = await command(args);
    assert.deepEqual([asked.code, calls.length], [2, 0]);
    assert.match(asked.err, /A person must agree/);
    behave(failing);
    const still = await command([...args, "--allow-side-effects"]);
    assert.deepEqual([still.code, still.out.split("\n")[0]], [1, "Still failing 1 of 1"], still.err);
    behave(passing);
    const done = await command([...args, "--allow-side-effects"]);
    assert.deepEqual([done.code, done.out.split("\n")[0]], [0, "Fixed 1 of 1"], done.err);
    // The key in the dataset file names the same case, and the record keeps its ID.
    const keyed = await command(["--experiment", failed.id, "--case", key, "--runs", "1", "--allow-side-effects"]);
    assert.deepEqual([keyed.code, keyed.out.split("\n")[0]], [0, "Fixed 1 of 1"], keyed.err);
    assert.deepEqual((await overview(failed.results[0].runId)).checks[0].source, { kind: "experiment", experimentId: failed.id, caseId });
    const nobody = await command(["--experiment", failed.id, "--case", "nobody", "--allow-side-effects"]);
    assert.equal(nobody.code, 2); assert.match(nobody.err, /No case nobody has a result in this experiment\. .*Check my fix/);
    behave({ trace: false, status: 500 });
    assert.equal((await command([...args, "--allow-side-effects"])).code, 2);
    for (const wrong of [[], ["--experiment", failed.id], [...args, "--runs", "2"], ["--experiment", failed.id, "--case", caseId, "--runs", "0"], [...args, "--force"]]) assert.equal((await command(wrong)).code, 2, wrong.join(" "));
    assert.equal((await command([...args.slice(0, 4), "--url", "http://127.0.0.1:9"])).code, 2);
    assert.equal((await command(["--help"])).code, 0);
  },
  async stale() {
    const run = await deskRun();
    registerCommand();
    behave(passing);
    // Registering a project starts its agent and leaves it running.
    await registerReplayProject(folder);
    const registered = (await agentProcess())!;
    try {
      behave(failing);
      const broken = await check(rules(run), 1);
      assert.equal(broken.result.headline, "Still failing 1 of 1", JSON.stringify(broken));
      behave(passing);
      const fixed = await check(rules(run), 1);
      assert.equal(fixed.result.headline, "Fixed 1 of 1", JSON.stringify(fixed));
      assert.ok(!fixed.result.notes.some(note => note.includes("did not start this agent")));
      behave(failing);
      assert.equal((await check(rules(run), 1)).result.headline, "Still failing 1 of 1");
      const own = (await agentProcess())!;
      assert.notEqual(own.pid, registered.pid);
      assert.throws(() => process.kill(registered.pid, 0), "the first process is gone");

      // Somebody else starts it, and the second time it is too busy to say who it is. What it loaded is unknown, also when it would pass.
      assert.deepEqual((await stopStartedAgents(path.join(os.homedir(), ".runphantom"))).stopped.map(item => item.eventName), ["desk"]);
      assert.equal(await agentProcess(), null);
      behave(passing);
      for (const slowHealth of ["0", "8000"]) {
        const other = spawn(process.execPath, ["agent.ts"], { cwd: folder, stdio: "ignore", env: { ...process.env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${daemon.port}/v1/traces`, SLOW_HEALTH_MS: slowHealth } });
        try {
          while (!await agentProcess()) await Bun.sleep(50);
          behave(failing);
          const unknown = await check(rules(run), 1);
          assert.deepEqual([unknown.result.verdict, unknown.repeats.length], ["couldNotCheck", 0], `${slowHealth} ${unknown.result.headline}`);
          assert.match(unknown.problem!, /Run Phantom cannot restart it.*Stop the process at 127\.0\.0\.1:610\d\d/);
          assert.equal(other.exitCode, null, "a process of somebody else is never stopped");
        } finally { other.kill(); await once(other, "close"); }
        behave(passing);
      }

      // Somebody else's process is still loading when the check starts, and takes the port before the new one does.
      behave({ ...passing, startMs: 4_000 });
      const loading = spawn(process.execPath, ["agent.ts"], { cwd: folder, stdio: "ignore", env: { ...process.env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${daemon.port}/v1/traces` } });
      try {
        await Bun.sleep(1_500);
        behave({ ...failing, startMs: 4_000 });
        const early = await check(rules(run), 1);
        assert.deepEqual([early.result.verdict, early.repeats.length], ["couldNotCheck", 0], early.result.headline);
        assert.equal(loading.exitCode, null);
      } finally { loading.kill(); if (loading.exitCode === null && loading.signalCode === null) await once(loading, "close"); }

      // A slow start is not a failure while the process is still running.
      behave({ ...passing, startMs: 11_000 });
      assert.equal((await check(rules(run), 1)).result.headline, "Fixed 1 of 1");
    } finally { await stopStartedAgents(path.join(os.homedir(), ".runphantom")); }
  },
  async traced() {
    const revision = await dataset(), caseId = revision.cases[0].id;
    const passed = await experiment(revision, await captured(passing), "Good"), failed = await experiment(revision, await captured(), "Bad");
    // Both experiments hold runs that nothing recorded.
    assert.equal((await changes(passed.id, failed.id)).status, "notRecorded");
    behave(failing);
    const one = await check({ kind: "experiment", experimentId: failed.id, caseId }, 1);
    behave(passing); prompt("Ask first");
    const two = await check({ kind: "experiment", experimentId: failed.id, caseId }, 1);
    const before = await experiment(revision, one.repeats[0].runId!, "Before"), after = await experiment(revision, two.repeats[0].runId!, "After");
    const change = await changes(before.id, after.id);
    assert.deepEqual([change.status, change.count, change.complete, change.files.map(file => file.path)], ["changed", 2, true, ["prompts/system.md", "agent.json"]]);
    const { text: changed } = await request<{ text: string }>(`/api/evaluations/experiments/${before.id}/cases/${caseId}/fix-brief`);
    assert.match(changed, /1\. prompts\/system\.md \(prompt, changed\)/);
    assert.match(changed, /Good run, made later: commit/);
    assert.match(changed, /Tool step 1 is the first one that differs from the good run/);
  },
});
