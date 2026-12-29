import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { StandingCheckView, StandingPreview } from "../src/evaluations/standing-protocol";
import { STANDING_LIMITS } from "../src/evaluations/standing-protocol";
import { agentRoot, LiveDaemon, model, modelCall, root, runId, tool, totals } from "./helpers/evaluation-w3-f";

let live: LiveDaemon;
beforeEach(async () => { live = await new LiveDaemon().start(); });
afterEach(async () => { await live.dispose(); });
const NONE = { pass: 0, fail: 0, inconclusive: 0, missed: 0, waiting: 0, notFinished: 0 };
const noErrors = [{ kind: "errors" as const, max: 0 }];
const api = "/api/evaluations/standing-checks";

test("a captured run is checked two seconds after its last step, never inside the request that delivered it", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("one", [root()]);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(1_999);
  await live.ingest("one", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  live.pass(1_999);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(1);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, pass: 1 });
  expect(trend.recent).toMatchObject([{ runId: runId("one"), status: "pass", notFinished: false, checks: [{ status: "pass", evaluatorVersion: "code:2" }] }]);
});

test("a late failing step turns a recorded pass into a fail, and the old pass is not shown while it waits", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("late", [root()]);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
  // It ended before the root did, so neither the end of the run nor its update time moves.
  await live.ingest("late", [{ id: "refund", parent: "root", error: "Refund service unavailable", attributes: tool("issue_refund") }]);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(2_000);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, fail: 1 });
  expect(trend.recentFailures.map(run => run.runId)).toEqual([runId("late")]);
});

test("steps that arrived while the daemon was stopping are found again after a restart", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("late", [root()]);
  live.pass(2_000);
  await live.ingest("late", [{ id: "refund", parent: "root", error: "Unavailable", attributes: tool("issue_refund") }]);
  await live.ingest("new", [root()]);
  await live.restart();
  live.pass(0);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1, fail: 1 });
});

test("an unfinished run waits, is then not finished, and is never a pass", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("open", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  live.pass(299_999);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(1);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, inconclusive: 1, notFinished: 1 });
  await live.ingest("open", [root()]);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
});

test("a crashed run with no reply fails the checks that do not need one", async () => {
  const errors = await live.check(noErrors), reply = await live.check([{ kind: "output", operation: "notContains", value: "sorry" }], { name: "Never apologises" });
  await live.ingest("crash", [root("support-agent", { error: "Process exited", attributes: agentRoot("support-agent", null) })]);
  live.pass(2_000);
  expect(totals(await live.trend(errors.id))).toEqual({ ...NONE, fail: 1 });
  expect(totals(await live.trend(reply.id))).toEqual({ ...NONE, inconclusive: 1 });
});

test("a text that must not appear is found in what the agent wrote before a tool call", async () => {
  const never = await live.check([{ kind: "output", operation: "notContains", value: "money back" }], { name: "Never promises" });
  const before = (content: string) => ({ id: "before", parent: "root", name: "chat", at: 1, ms: 2, attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content }, { type: "tool_call", id: "call_1", name: "lookup", arguments: {} }] }]) } });
  const lookup = { id: "lookup", parent: "root", at: 4, ms: 2, attributes: { ...tool("lookup"), "ai.toolCall.id": "call_1" } }, last = { ...model(), at: 7 };
  await live.ingest("promised", [root(), before("You get your money back."), lookup, last]); live.pass(2_000);
  await live.ingest("clean", [root(), before("I will look."), lookup, last]); live.pass(2_000);
  expect(totals(await live.trend(never.id))).toEqual({ ...NONE, pass: 1, fail: 1 });
});

test("a run whose model call failed or that crashed at the second attempt is never a pass", async () => {
  const never = await live.check([{ kind: "tools", operation: "forbidden", names: ["refund"] }], { name: "Never refunds" });
  await live.ingest("limited", [root(), { ...model(), error: "429 You exceeded your current quota" }]);
  live.pass(2_000);
  await live.ingest("again", [root(), model(), root("support-agent", { id: "second", at: 200, error: "Process exited" })]);
  live.pass(2_000);
  expect(totals(await live.trend(never.id))).toEqual({ ...NONE, inconclusive: 2 });
  await live.ingest("good", [root(), model()]);
  live.pass(2_000);
  expect(totals(await live.trend(never.id))).toEqual({ ...NONE, inconclusive: 2, pass: 1 });
});

test("runs that do not fit in the queue are counted as missed, and their old result goes with them", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("old", [root()]);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
  live.pass(10);
  for (let batch = 0; batch < 10; batch++) {
    await live.call("POST", "/v1/traces", { resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: 101 }, (_, index) => ({ traceId: runId(`b${batch}-${index}`), spanId: runId(`s${index}`).slice(-16), name: "Answer", kind: 1,
      startTimeUnixNano: String(BigInt(live.now) * 1_000_000n), endTimeUnixNano: String(BigInt(live.now + 5) * 1_000_000n), status: { code: 1 }, attributes: [{ key: "gen_ai.agent.name", value: { stringValue: "support-agent" } }] })) }] }] });
  }
  live.database.query("UPDATE run_arrivals SET last_at=? WHERE checked_writes=0").run(live.now);
  await live.ingest("old", [{ id: "refund", parent: "root", error: "Unavailable", attributes: tool("issue_refund") }], live.now - 10);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, missed: 11, waiting: STANDING_LIMITS.MAX_QUEUE });
  expect(trend.days.at(-1)).toMatchObject({ pass: 0, missed: 11 });
}, 30_000);

test("after a restart the newest 100 runs are checked and the rest are missed", async () => {
  const { id } = await live.check(noErrors);
  for (let index = 0; index < 103; index++) await live.ingest(`r${index}`, [root()], live.now + index);
  await live.restart();
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 100, missed: 3 });
});

test("a deleted run leaves the trend", async () => {
  const { id } = await live.check(noErrors);
  const run = await live.ingest("gone", [root()]);
  live.pass(2_000);
  expect((await live.call("DELETE", `/api/runs/${run}`)).status).toBe(200);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual(NONE);
  expect(trend.retained).toBe(0);
});

test("changing what is checked starts a new trend, a new name does not, and a pause shows as a new start", async () => {
  const check = await live.check(noErrors);
  await live.ingest("one", [root()]);
  live.pass(2_000);
  const change = async (from: StandingCheckView, changes: object) => live.call<StandingCheckView>("PUT", `${api}/${check.id}`, { name: from.name, agent: from.agent, rules: from.rules, enabled: from.enabled, expectedRevision: from.revision, ...changes });
  const renamed = (await change(check, { name: "Clean run" })).body;
  expect(renamed).toMatchObject({ name: "Clean run", revision: 1, updatedAt: check.updatedAt });
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, pass: 1 });
  live.pass(1_000);
  const changed = (await change(renamed, { rules: [{ kind: "errors", max: 1 }] })).body;
  expect(changed.revision).toBe(2);
  expect(await live.trend(check.id)).toMatchObject({ revision: 2, earlier: 1, changedAt: live.now, recent: [], missed: 0 });
  expect((await change(renamed, {})).status).toBe(409);

  live.pass(1_000);
  await live.ingest("two", [root()]);
  live.pass(2_000);
  const off = (await change(changed, { enabled: false })).body;
  expect(off).toMatchObject({ enabled: false, revision: 2 });
  live.pass(1_000);
  await live.ingest("while-off", [root()]);
  live.pass(5_000);
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, pass: 1 });
  expect((await change(off, { enabled: true })).body.revision).toBe(3);
  expect(await live.trend(check.id)).toMatchObject({ revision: 3, missed: 0, earlier: 2 });
});

test("samples and Playground runs are left out, and a check on one agent ignores the others", async () => {
  const all = await live.check(noErrors), support = await live.check(noErrors, { name: "Support", agent: "support-agent" });
  await live.ingest("support", [root()]);
  await live.ingest("code", [root("code-agent", { error: "Broken" })]);
  await live.ingest("playground", [root("playground", { error: "Broken", attributes: { ...agentRoot("playground"), "runphantom.playground": true } })]);
  live.database.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('demo_x','Sample',?,?)").run(live.now, live.now);
  live.database.query("INSERT INTO spans(id,run_id,name,status,start_time_ms,end_time_ms) VALUES('a','demo_x','Sample','ERROR',?,?)").run(live.now, live.now);
  live.pass(3_000);
  expect(totals(await live.trend(all.id))).toEqual({ ...NONE, pass: 1, fail: 1 });
  expect(totals(await live.trend(support.id))).toEqual({ ...NONE, pass: 1 });
});

test("an unfinished run without an agent is reported to a check on one agent, not hidden", async () => {
  const { id } = await live.check(noErrors, { agent: "support-agent" });
  await live.ingest("lost", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  live.pass(300_000);
  expect(await live.trend(id)).toMatchObject({ unknownAgent: 1, missed: 0, waiting: 0 });
});

test("a model check, an eleventh check and a wrong draft are refused", async () => {
  const rubric = { kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Is polite", threshold: 1 };
  for (const [body, message] of [
    [{ name: "x", agent: null, enabled: true, rules: [rubric] }, "a limit for each day"], [{ name: "x", agent: null, enabled: true, rules: [rubric], judging: { samplePercent: 0, maxCallsPerDay: 1, maxCostUsdPerDay: 1 } }, "1 to 100 percent"],
    [{ name: "x", agent: null, enabled: true, rules: [{ ...rubric, model: "nobody-knows-this" }], judging: { samplePercent: 1, maxCallsPerDay: 1, maxCostUsdPerDay: 1 } }, "No price is known"],
    [{ name: "x", agent: null, enabled: true, rules: [{ ...rubric, evidence: { expectedAnswer: true } }], judging: { samplePercent: 1, maxCallsPerDay: 1, maxCostUsdPerDay: 1 } }, "no expected answer"],
    [{ name: "x", agent: null, enabled: true, rules: noErrors, judging: { samplePercent: 1, maxCallsPerDay: 1, maxCostUsdPerDay: 1 } }, "Only a live check that asks a model"], [{ name: "x", agent: null, enabled: true, rules: [] }, "rules"],
    [{ name: " ", agent: null, enabled: true, rules: noErrors }, "name"], [{ name: "x", agent: "", enabled: true, rules: noErrors }, "agent"],
    [{ name: "x", agent: null, enabled: "yes", rules: noErrors }, "enabled"], [{ name: "x", agent: null, enabled: true, rules: noErrors, extra: 1 }, "unsupported"],
  ] as const) {
    const { status, body: reply } = await live.call<{ error: string }>("POST", api, body);
    expect(status).toBe(400); expect(reply.error).toContain(message);
    expect((await live.call("POST", `${api}/preview`, body)).status).toBe(400);
  }
  for (let index = 0; index < 10; index++) await live.check(noErrors, { name: `Check ${index}` });
  expect((await live.call("POST", api, { name: "x", agent: null, enabled: true, rules: noErrors })).status).toBe(409);
  for (const query of ["days=0", "days=31", "days=7&days=8", "timeZone=Nowhere", "limit=1"]) {
    expect((await live.call("GET", `${api}/${(await live.call<StandingCheckView[]>("GET", api)).body[0].id}/trend?${query}`)).status, query).toBe(400);
  }
  expect((await live.call("DELETE", `${api}/missing`)).status).toBe(404);
});

test("a preview reports the last 100 runs and stores nothing", async () => {
  for (let index = 0; index < 101; index++) await live.ingest(`p${index}`, [root("support-agent", index === 100 ? { error: "Broken" } : {})], live.now + index);
  await live.ingest("open", [{ id: "lookup", parent: "root", attributes: tool("lookup") }], live.now + 200);
  const { body } = await live.call<StandingPreview>("POST", `${api}/preview`, { name: "x", agent: null, enabled: true, rules: noErrors });
  expect(body).toEqual({ scanned: 100, pass: 98, fail: 1, inconclusive: 0, notFinished: 1, failingRunIds: [runId("p100")] });
  expect((await live.call<StandingCheckView[]>("GET", api)).body).toEqual([]);
  expect(live.database.query("SELECT count(*) n FROM standing_results").get()).toEqual({ n: 0 });
});

test("a clear stops queued work and leaves nothing behind", async () => {
  const { id } = await live.check([{ kind: "output", operation: "contains", value: "MARKER-4471" }]);
  await live.ingest("one", [root("support-agent", { attributes: agentRoot("support-agent", "MARKER-4471") })]);
  live.pass(2_000);
  await live.ingest("two", [root()]);
  expect((await live.call("POST", "/api/clear")).status).toBe(200);
  live.pass(10_000);
  for (const table of ["standing_checks", "standing_results", "failure_marks"]) expect(live.database.query(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 });
  expect((await live.call("GET", `${api}/${id}/trend`)).status).toBe(404);
  const again = await live.check(noErrors);
  await live.ingest("three", [root()]);
  live.pass(2_000);
  expect(totals(await live.trend(again.id))).toEqual({ ...NONE, pass: 1 });
});

test("a check keeps at most 5,000 results, and dropped ones are not called missed", async () => {
  const { id } = await live.check(noErrors);
  live.database.transaction(() => {
    const run = live.database.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'Answer',?,?)"), span = live.database.query("INSERT INTO spans(id,run_id,name,status,start_time_ms,end_time_ms) VALUES('a',?,'Answer','OK',?,?)");
    const result = live.database.query("INSERT INTO standing_results(check_id,revision,run_id,run_updated_at,status,record,checked_at) VALUES(?,1,?,?,'pass','{\"writes\":1,\"checks\":[]}',?)");
    for (let index = 0; index < 5_000; index++) { const at = live.now + index; run.run(`bulk-${index}`, at, at); span.run(`bulk-${index}`, at, at); result.run(id, `bulk-${index}`, at, at); }
  })();
  live.database.exec("UPDATE run_arrivals SET checked_writes=writes");
  live.now += 6_000;
  await live.ingest("next", [root()]);
  live.pass(2_000);
  const trend = await live.trend(id);
  expect(trend.retained).toBe(4_900);
  expect(totals(trend)).toEqual({ ...NONE, pass: 4_900 });
});

test("while runs arrive, only one queued run is checked before the daemon gets its time back", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("one", [root()]);
  await live.ingest("two", [root()]);
  live.pass(1_999);
  await live.ingest("three", [root()]);
  live.pass(1);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1, waiting: 2 });
  live.pass(20_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 3 });
});

test("a run that cannot be checked ends as missed, not as its old result", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("one", [root()]);
  live.pass(2_000);
  await live.ingest("one", [{ id: "late", parent: "root", error: "Unavailable" }]);
  live.database.exec("CREATE TRIGGER refuse BEFORE INSERT ON standing_results BEGIN SELECT RAISE(ABORT,'disk problem'); END");
  const error = spyOn(console, "error").mockImplementation(() => {});
  try { live.pass(20_000); expect(error).toHaveBeenCalledTimes(3); } finally { error.mockRestore(); }
  expect(totals(await live.trend(id))).toEqual({ ...NONE, missed: 1 });
});

const put = async (check: StandingCheckView, changes: object) => live.call<StandingCheckView>("PUT", `${api}/${check.id}`, { name: check.name, agent: check.agent, rules: check.rules, enabled: check.enabled, expectedRevision: check.revision, expectedTag: check.tag, ...changes });
const lateFailure = [{ id: "late", parent: "root", error: "Unavailable", attributes: tool("issue_refund") }];
const HOUR = 3_600_000;

test("a check that is off never keeps a pass for a run that failed later, not even after a restart", async () => {
  const check = await live.check(noErrors);
  await live.ingest("one", [root()]);
  live.pass(2_000);
  await put(check, { enabled: false });
  live.pass(1_000);
  await live.ingest("one", lateFailure);
  live.pass(10_000);
  for (const step of ["now", "after a restart"]) {
    const trend = await live.trend(check.id);
    expect(totals(trend), step).toEqual(NONE);
    expect(trend, step).toMatchObject({ outdated: 1, recent: [] });
    await live.restart();
  }
});

test("a check that is off keeps its results when another check looks at the run again", async () => {
  await live.check(noErrors);
  const off = await live.check(noErrors, { name: "Off" });
  await live.ingest("bad", [root(), { id: "tool", parent: "root", error: "Broken" }]);
  await live.ingest("other", [root()]);
  live.pass(3_000);
  await put(off, { enabled: false });
  await live.ingest("bad", [{ id: "harmless", parent: "root", attributes: tool("lookup") }]);
  live.pass(3_000);
  const trend = await live.trend(off.id);
  expect(totals(trend)).toEqual({ ...NONE, pass: 1 });
  // The failure is not repeated as fact, but it does not vanish either.
  expect(trend).toMatchObject({ outdated: 1, retained: 2 });
});

test("runs that a check was still waiting for count as missed when it is turned off", async () => {
  const check = await live.check(noErrors);
  await live.check(noErrors, { name: "Stays on" });
  await live.ingest("bad", [root("support-agent", { error: "Broken" })]);
  await live.ingest("open", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  live.pass(500);
  await put(check, { enabled: false });
  live.pass(400_000);
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, missed: 2 });
});

test("runs lost to a full queue or a stop are counted even when the clock of the agent is wrong", async () => {
  const { id } = await live.check(noErrors);
  live.pass(1_000);
  await live.ingest("behind", [root("support-agent", { error: "Broken" })], live.now - HOUR);
  await live.ingest("ahead", [root("support-agent", { error: "Broken" })], live.now + HOUR);
  await live.stop();
  await live.start();
  live.pass(0);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 2 });
  await live.ingest("long-ago", [root()], live.now - 40 * 24 * HOUR);
  live.pass(2_000);
  expect(await live.trend(id)).toMatchObject({ datedEarlier: 1 });
});

test("many runs of another agent do not push missed runs out of the count", async () => {
  const { id } = await live.check(noErrors, { agent: "support-agent" });
  live.database.transaction(() => {
    const run = live.database.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'Answer',?,?)"), span = live.database.query("INSERT INTO spans(id,run_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES('a',?,'Answer','AGENT_ROOT','OK',?,?,?)");
    for (let index = 0; index < 6_300; index++) { const at = live.now + index; run.run(`bulk-${index}`, at, at); span.run(`bulk-${index}`, at, at, JSON.stringify({ "gen_ai.agent.name": index < 300 ? "support-agent" : "code-agent" })); }
  })();
  live.database.query("UPDATE run_arrivals SET last_at=?").run(live.now);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, missed: 300 });
  const preview = (await live.call<StandingPreview>("POST", `${api}/preview`, { name: "x", agent: "support-agent", enabled: true, rules: noErrors })).body;
  expect(preview).toMatchObject({ scanned: 100, pass: 100 });
});

test("a step sent again with other text of the same length is noticed", async () => {
  const { id } = await live.check([{ kind: "output", operation: "contains", value: "approved" }]), alpha = await live.check(noErrors, { agent: "alpha-bot" }), bravo = await live.check(noErrors, { agent: "bravo-bot" });
  await live.ingest("same", [root("alpha-bot", { attributes: agentRoot("alpha-bot", "refund approved") })]);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
  await live.ingest("same", [root("bravo-bot", { attributes: agentRoot("bravo-bot", "refund declined") })]);
  await live.restart();
  live.pass(0);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1 });
  expect(totals(await live.trend(alpha.id))).toEqual(NONE);
  expect(totals(await live.trend(bravo.id))).toEqual({ ...NONE, pass: 1 });
});

test("after a restart, a run whose clock is ahead still gets only five minutes", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("open", [{ id: "lookup", parent: "root", attributes: tool("lookup") }], live.now + HOUR);
  await live.restart();
  live.pass(300_000);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, inconclusive: 1, notFinished: 1 });
});

test("a save from an old window does not undo a rename or a pause", async () => {
  const check = await live.check(noErrors);
  expect((await put(check, { enabled: false })).status).toBe(200);
  expect((await put(check, { name: "Mine" })).status).toBe(409);
  expect((await live.call<StandingCheckView[]>("GET", api)).body).toMatchObject([{ name: "No step fails", enabled: false }]);
});

test("a Playground run is left out however long its prompt is", async () => {
  const { id } = await live.check(noErrors);
  await live.ingest("huge", [root("playground", { attributes: { ...agentRoot("playground"), "runphantom.playground": true, "runphantom.input": "x".repeat(300_000) } })]);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual(NONE);
});

test("a live event after the last step asks for another look instead of leaving the run missed", async () => {
  const { id } = await live.check(noErrors);
  const run = await live.ingest("one", [root()]);
  live.pass(2_000);
  expect((await live.call("POST", "/v1/live", { traceId: run, type: "text_delta", content: "more" })).status).toBe(200);
  live.arrived([run]);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, waiting: 1 });
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1 });
});

test("an import that replaces the steps of a run replaces its result", async () => {
  const { id } = await live.check(noErrors);
  const run = await live.ingest("one", [root()]);
  live.pass(2_000);
  const file = (await live.call<{ spans: Array<{ status: string }> }>("GET", `/api/runs/${run}/export`)).body;
  file.spans[0].status = "ERROR";
  expect((await live.call("POST", "/api/import-run", file)).status).toBeLessThan(300);
  live.arrived([run]);
  live.pass(2_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, fail: 1 });
});

test("a new name for a run does not ask for another check", async () => {
  const { id } = await live.check(noErrors);
  const run = await live.ingest("one", [root()]);
  live.pass(2_000);
  expect((await live.call("PATCH", `/api/runs/${run}`, { name: "Renamed" })).status).toBe(200);
  const trend = await live.trend(id);
  expect(totals(trend)).toEqual({ ...NONE, pass: 1 });
  expect(trend.recent[0].runName).toBe("Renamed");
});

test("turning a check off never costs real results, however many runs it missed", async () => {
  const { id, ...check } = await live.check(noErrors);
  await live.ingest("bad", [root("support-agent", { error: "Broken" })]);
  await live.ingest("good", [root()]);
  live.pass(3_000);
  live.database.transaction(() => {
    const run = live.database.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'Answer',?,?)"), span = live.database.query("INSERT INTO spans(id,run_id,name,status,start_time_ms,end_time_ms) VALUES('a',?,'Answer','OK',?,?)");
    for (let index = 0; index < 5_200; index++) { run.run(`bulk-${index}`, live.now, live.now); span.run(`bulk-${index}`, live.now, live.now); }
  })();
  live.database.query("UPDATE run_arrivals SET last_at=? WHERE checked_writes=0").run(live.now);
  const before = totals(await live.trend(id));
  expect(before).toEqual({ ...NONE, pass: 1, fail: 1, missed: 5_200 });
  expect((await put({ id, ...check }, { enabled: false })).status).toBe(200);
  expect(totals(await live.trend(id))).toEqual(before);
  expect((await live.call("DELETE", "/api/runs/bulk-0")).status).toBe(200);
  expect(totals(await live.trend(id)).missed).toBe(5_199);
}, 30_000);

test("a run that no agent has claimed yet is counted while it is open and after the check is off", async () => {
  const check = await live.check(noErrors, { agent: "support-agent" });
  await live.ingest("lost", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  expect(await live.trend(check.id)).toMatchObject({ unknownAgent: 1, waiting: 0, missed: 0 });
  live.pass(1_000);
  await put(check, { enabled: false });
  live.pass(400_000);
  expect(await live.trend(check.id)).toMatchObject({ unknownAgent: 1, waiting: 0, missed: 0 });
});

test("a run whose agent became known leaves the count of runs without one", async () => {
  const { id } = await live.check(noErrors, { agent: "support-agent" });
  await live.ingest("lost", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  live.pass(300_000);
  await live.ingest("lost", [root()]);
  live.pass(2_000);
  const trend = await live.trend(id);
  expect(trend.unknownAgent).toBe(0);
  expect(totals(trend)).toEqual({ ...NONE, pass: 1 });
});

test("a run without an agent is counted once when more of its steps arrive, and not at all once it names another agent", async () => {
  const check = await live.check(noErrors, { agent: "support-agent" });
  await live.ingest("lost", [{ id: "lookup", parent: "root", attributes: tool("lookup") }]);
  live.pass(300_000);
  await live.ingest("lost", [{ id: "more", parent: "root", attributes: tool("lookup") }]);
  expect(await live.trend(check.id)).toMatchObject({ unknownAgent: 1, waiting: 0 });
  live.pass(300_000);
  expect((await live.trend(check.id)).unknownAgent).toBe(1);
  await put(check, { enabled: false });
  await live.ingest("lost", [root("code-agent")]);
  expect(await live.trend(check.id)).toMatchObject({ unknownAgent: 0, missed: 0 });
});

test("a run without a recorded model call cannot pass or fail a check on a tool that was not called", async () => {
  const { id } = await live.check([{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }], { name: "No refund" });
  await live.ingest("bare", [root()]);
  await live.ingest("whole", [root(), modelCall]);
  live.pass(3_000);
  expect(totals(await live.trend(id))).toEqual({ ...NONE, pass: 1, inconclusive: 1 });
});
