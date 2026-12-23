import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { StandingCheck, StandingPreview } from "../src/evaluations/standing-protocol";
import { STANDING_LIMITS } from "../src/evaluations/standing-protocol";
import { agentRoot, LiveDaemon, root, runId, tool, totals } from "./helpers/evaluation-w3-f";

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
  const put = async (from: StandingCheck, changes: object) => live.call<StandingCheck>("PUT", `${api}/${check.id}`, { name: from.name, agent: from.agent, rules: from.rules, enabled: from.enabled, expectedRevision: from.revision, ...changes });
  const renamed = (await put(check, { name: "Clean run" })).body;
  expect(renamed).toMatchObject({ name: "Clean run", revision: 1, updatedAt: check.updatedAt });
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, pass: 1 });
  live.pass(1_000);
  const changed = (await put(renamed, { rules: [{ kind: "errors", max: 1 }] })).body;
  expect(changed.revision).toBe(2);
  expect(await live.trend(check.id)).toMatchObject({ revision: 2, earlier: 1, changedAt: live.now, recent: [], missed: 0 });
  expect((await put(renamed, {})).status).toBe(409);

  live.pass(1_000);
  await live.ingest("two", [root()]);
  live.pass(2_000);
  const off = (await put(changed, { enabled: false })).body;
  expect(off).toMatchObject({ enabled: false, revision: 2 });
  live.pass(1_000);
  await live.ingest("while-off", [root()]);
  live.pass(5_000);
  expect(totals(await live.trend(check.id))).toEqual({ ...NONE, pass: 1 });
  expect((await put(off, { enabled: true })).body.revision).toBe(3);
  expect(await live.trend(check.id)).toMatchObject({ revision: 3, missed: 0, earlier: 2 });
});

test("samples and Playground runs are left out, and a check on one agent ignores the others", async () => {
  const all = await live.check(noErrors), support = await live.check(noErrors, { name: "Support", agent: "support-agent" });
  await live.ingest("support", [root()]);
  await live.ingest("code", [root("code-agent", { error: "Broken" })]);
  await live.ingest("playground", [root("playground", { error: "Broken", attributes: { ...agentRoot("playground"), "runphantom.playground": true } })]);
  live.database.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('demo_x','Sample',?,?)").run(live.now, live.now);
  live.database.query("INSERT INTO spans(id,run_id,name,status,start_time_ms,end_time_ms) VALUES('a','demo_x','Sample','ERROR',?,?)").run(live.now, live.now);
  live.pass(2_000);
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
    [{ name: "x", agent: null, enabled: true, rules: [rubric] }, "cannot use a model"], [{ name: "x", agent: null, enabled: true, rules: [] }, "rules"],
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
    expect((await live.call("GET", `${api}/${(await live.call<StandingCheck[]>("GET", api)).body[0].id}/trend?${query}`)).status, query).toBe(400);
  }
  expect((await live.call("DELETE", `${api}/missing`)).status).toBe(404);
});

test("a preview reports the last 100 runs and stores nothing", async () => {
  for (let index = 0; index < 101; index++) await live.ingest(`p${index}`, [root("support-agent", index === 100 ? { error: "Broken" } : {})], live.now + index);
  await live.ingest("open", [{ id: "lookup", parent: "root", attributes: tool("lookup") }], live.now + 200);
  const { body } = await live.call<StandingPreview>("POST", `${api}/preview`, { name: "x", agent: null, enabled: true, rules: noErrors });
  expect(body).toEqual({ scanned: 100, pass: 98, fail: 1, inconclusive: 0, notFinished: 1, failingRunIds: [runId("p100")] });
  expect((await live.call<StandingCheck[]>("GET", api)).body).toEqual([]);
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
    const result = live.database.query("INSERT INTO standing_results(check_id,revision,run_id,run_updated_at,status,record,checked_at) VALUES(?,1,?,?,'pass','{\"marker\":\"\",\"checks\":[]}',?)");
    for (let index = 0; index < 5_000; index++) { const at = live.now + index; run.run(`bulk-${index}`, at, at); span.run(`bulk-${index}`, at, at); result.run(id, `bulk-${index}`, at, at); }
  })();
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
