import { afterEach, beforeEach, expect, test } from "bun:test";
import { failureFields } from "../src/evaluations/failure-patterns";
import type { FailurePattern, FailurePatterns } from "../src/evaluations/standing-protocol";
import { agentRoot, LiveDaemon, root, model, runId, tool, type Step } from "./helpers/evaluation-w3-f";

let live: LiveDaemon;
beforeEach(async () => { live = await new LiveDaemon().start(); });
afterEach(async () => { await live.dispose(); });
const failures = async (days = 7) => (await live.call<FailurePatterns>("GET", `/api/evaluations/failures?days=${days}`)).body;
const refund = (error: string, changes: Partial<Step> = {}): Step => ({ id: "refund", parent: "root", at: 20, error, attributes: tool("issue_refund"), ...changes });
const failed = (name: string, error: string, changes: Partial<Step> = {}, start = live.now) => live.ingest(name, [root(), refund(error, changes)], start);

/** The expected group of each message. A letter alone in the table must stay alone, and null must not be grouped at all. */
const MESSAGES: Array<[string | null, string]> = [
  ["timeout", "Request timed out"], ["timeout", "Request timed out"], ["timeout-ms", "Request timed out after 30000 ms"], ["timeout-ms", "Request timed out after 5000 ms"],
  ["order", "Order 6f1c2b7e-3d4a-4e5f-8a9b-0c1d2e3f4a5b not found"], ["order", "Order 0b9f8e7d-6c5b-4a39-9281-706f5e4d3c2b not found"], ["order-upper", "Order 0B9F8E7D-6C5B-4A39-9281-706F5E4D3C2B not found"],
  ["order-short", "Order 249 not found"], ["order-short-2", "Order 18 not found"],
  ["deadline", "Pool exhausted at 2026-12-01T10:00:00Z"], ["deadline", "Pool exhausted at 2026-12-04T22:15:09Z"], ["deadline-zone", "Pool exhausted at 2026-12-04T22:15:09+01:00"],
  ["object", "Record 5f2b18c0e4b0a1b2c3d4e5f6 is locked"], ["object", "Record 60a7c3d9f1e2b3a4958677ff is locked"],
  ["connect", "connect ECONNREFUSED 10.0.0.5:5432"], ["connect-2", "connect ECONNREFUSED 10.0.0.9:5432"], ["connect-word", "connection refused"],
  ["deadlock", "deadlock detected"], ["deadlock-full", "Transaction was deadlocked on lock resources"], ["http-500", "Request failed with status code 500"], ["http-503", "Request failed with status code 503"],
  ["json", "Invalid JSON at position 12"], ["customer", "Customer a@example.com is blocked"], ["customer-2", "Customer b@example.com is blocked"],
  ["path", "ENOENT: no such file, open '/data/a.csv'"], ["path-2", "ENOENT: no such file, open '/data/b.csv'"], ["same", "Something went wrong"], ["same", "Something went wrong"],
  [null, "Upstream said: *** truncated"], [null, "Invalid api key: sk-test-4471"], [null, "Password hunter2 was rejected"], [null, ""],
];
test("messages group as the table says, and doubtful ones stay out", async () => {
  for (const [index, [, message]] of MESSAGES.entries()) await failed(`m${index}`, message, message ? {} : { error: true });
  const report = await failures(), found = new Map(report.groups.flatMap(group => group.exampleRunIds.map(id => [id, group.key])));
  const actual = MESSAGES.map((_, index) => found.get(runId(`m${index}`)) ?? null);
  const expected = MESSAGES.map(([group]) => group);
  const partition = (keys: Array<string | null>) => keys.map(key => key === null ? null : keys.indexOf(key));
  expect(partition(actual)).toEqual(partition(expected));
  expect(report).toMatchObject({ days: 7, scannedRuns: MESSAGES.length, failedRuns: MESSAGES.length, ungrouped: 4, hasMore: false });
  expect(report.ungroupedExamples).toHaveLength(4);
});

test("errors that differ only in how long something took are one group with the message of its newest run", async () => {
  await failed("one", "Gateway timed out after 31 s", {}, live.now - 3_000);
  await failed("two", "Gateway timed out after 32 s", {}, live.now - 2_000);
  await failed("other", "Gateway timed out after 3 attempts", {}, live.now - 1_000);
  const { groups } = await failures();
  expect(groups.map(({ pattern, runs, timeVaries, exampleRunIds }) => ({ pattern, runs, timeVaries, exampleRunIds }))).toEqual([
    { pattern: "Gateway timed out after 32 s", runs: 2, timeVaries: true, exampleRunIds: [runId("two"), runId("one")] },
    { pattern: "Gateway timed out after {number} attempts", runs: 1, timeVaries: undefined, exampleRunIds: [runId("other")] },
  ]);
});

test("a group says that its times differ although the shown text stops before them", async () => {
  for (const seconds of [31, 32]) await failed(`t${seconds}`, `lookup_order timed out after ${seconds} s`);
  for (const name of ["a", "b"]) await failed(name, "lookup_stock timed out after 5 s", {}, live.now - 1_000);
  const { groups } = await failures();
  expect(groups.map(({ pattern, runs, timeVaries }) => [pattern, runs, timeVaries])).toEqual([["{…}", 2, true], ["{…}", 2, undefined]]);
});

test("the message of the newest run is sent word for word only on request, and a withheld one never", async () => {
  await failed("old", "Shop 7 gave up\n  after 31 s", {}, live.now - 4_000);
  await failed("new", "Shop 7 gave up\n  after 32 s", {}, live.now - 3_000);
  await failed("other", "Shop 7 answered 504", {}, live.now - 2_000);
  await failed("secret", "Invalid api key: sk-test-4471", { attributes: { ...tool("issue_refund"), "error.code": "ECONNREFUSED" } }, live.now - 1_000);
  const texts = async (more: string) => (await live.call<FailurePatterns>("GET", `/api/evaluations/failures?days=7${more}`)).body.groups.map(({ runs, message, messageUse }) => [runs, messageUse, message]);
  expect(await texts("&messages=1")).toEqual([[2, "compared", "Shop 7 gave up after 32 s"], [1, "withheld", undefined], [1, "compared", "Shop 7 answered 504"]]);
  expect((await texts("")).map(([, , message]) => message)).toEqual([undefined, undefined, undefined]);
  expect((await live.call("GET", "/api/evaluations/failures?days=7&messages=yes")).status).toBe(400);
});

test("the traceback behind an error is not shown, because its lines can hold a secret", async () => {
  await failed("traced", `RateLimitError('Too many requests')Traceback (most recent call last):\n  File "/app/shop.py", line 7, in ask\n    client = Client(api_key="quiet-horse-4471")\n`, {}, live.now - 1_000);
  const { body } = await live.call<FailurePatterns>("GET", "/api/evaluations/failures?days=7&messages=1");
  expect(body.groups.map(({ message, messageUse }) => [messageUse, message])).toEqual([["compared", "RateLimitError('Too many requests')"]]);
});

test("a secret inside an error message reaches neither the tables of this feature nor the page", async () => {
  const secret = ["sk", "proj", "Qm9vZ1kXy77LmPqRsTuVwXyZ"].join("-"), quiet = "correcthorsebatterystaple";
  await live.call("POST", "/api/evaluations/standing-checks", { name: "Clean", agent: null, enabled: true, rules: [{ kind: "errors", max: 0 }, { kind: "tools", operation: "forbidden", names: ["issue_refund"] }] });
  await failed("a", `Request rejected for key ${secret}`);
  await failed("b", `Request rejected for ${quiet}`);
  live.pass(2_000);
  const report = JSON.stringify(await failures());
  const stored = JSON.stringify([live.database.query("SELECT * FROM standing_results").all(), live.database.query("SELECT * FROM failure_marks").all()]);
  for (const text of [secret, quiet]) { expect(report).not.toContain(text); expect(stored).not.toContain(text); }
  expect(report).toContain("Request rejected for {…}");
});

test("the first failing step without a failing child decides, not the root it stopped", async () => {
  await live.ingest("deep", [root("support-agent", { error: "Agent stopped" }), refund("Agent stopped"), { id: "http", parent: "refund", at: 25, name: "POST /refunds", error: "connection refused" }]);
  expect((await failures()).groups).toMatchObject([{ step: "POST /refunds", agent: "support-agent", pattern: "connection refused", runs: 1, state: "open" }]);
});

test("a pattern marked as fixed stays fixed for older runs and comes back with a newer one", async () => {
  await failed("one", "Service unavailable", {}, live.now - 5_000);
  const [{ key }] = (await failures()).groups;
  expect((await live.call<FailurePattern>("POST", `/api/evaluations/failures/${key}/resolve`, {})).body).toMatchObject({ key, state: "resolved", runs: 1 });
  // It was already running when the pattern was marked, so it says nothing about the fix.
  live.now += 1_000;
  await failed("older", "Service unavailable", { ms: 4_000 }, live.now - 4_020);
  expect((await failures()).groups).toMatchObject([{ key, runs: 2, state: "resolved" }]);
  live.now += 1_000;
  await failed("newer", "Service unavailable");
  expect((await failures()).groups).toMatchObject([{ key, runs: 3, state: "returned", lastSeen: live.now }]);
  live.now += 1_000;
  expect((await live.call<FailurePattern>("POST", `/api/evaluations/failures/${key}/resolve`, {})).body.state).toBe("resolved");
  expect((await live.call<FailurePattern>("POST", `/api/evaluations/failures/${key}/reopen`, {})).body.state).toBe("open");
  expect((await live.call("POST", `/api/evaluations/failures/${"0".repeat(64)}/resolve`, {})).status).toBe(404);
  expect((await live.call("POST", "/api/evaluations/failures/nonsense/resolve", {})).status).toBe(400);
});

test("a pattern comes back, or stays fixed, by when runs arrive and not by the clock of the agent", async () => {
  await failed("one", "Service unavailable", {}, live.now + 600_000);
  const [{ key }] = (await failures()).groups;
  expect((await live.call<FailurePattern>("POST", `/api/evaluations/failures/${key}/resolve`, {})).body.state).toBe("resolved");
  live.now += 60_000;
  await failed("two", "Service unavailable", {}, live.now - 600_000);
  expect((await failures()).groups).toMatchObject([{ key, runs: 2, state: "returned" }]);
});

test("a failing live check forms its own pattern even when no step failed", async () => {
  await live.check([{ kind: "tools", operation: "required", names: ["check_policy"] }, { kind: "errors", max: 0 }], { name: "Policy first" });
  for (const name of ["one", "two"]) await live.ingest(name, [root(), model()]);
  await live.ingest("other", [root("code-agent"), model()]);
  live.pass(2_000);
  live.pass(5_000);
  const { groups, failedRuns, ungrouped } = await failures();
  expect({ failedRuns, ungrouped }).toEqual({ failedRuns: 3, ungrouped: 0 });
  expect(groups).toMatchObject([{ source: "standingCheck", agent: "support-agent", step: "Policy first", runs: 2, check: { rule: { kind: "tools" } } }, { agent: "code-agent", runs: 1 }]);
});

test("a check that no step fails does not count the same error twice", async () => {
  await live.check([{ kind: "errors", max: 0 }], { name: "No step fails" });
  await failed("grouped", "Service unavailable");
  await failed("alone", "Password hunter2 was rejected");
  live.pass(2_000);
  live.pass(5_000);
  const { groups, ungrouped } = await failures();
  expect(groups.map(group => [group.source, group.exampleRunIds]).sort()).toEqual([["error", [runId("grouped")]], ["standingCheck", [runId("alone")]]]);
  expect(ungrouped).toBe(1);
});

test("samples, Playground runs and runs outside the period are left out", async () => {
  await failed("old", "Service unavailable", {}, live.now - 2 * 86_400_000);
  await live.ingest("play", [root("playground", { error: "Broken", attributes: { ...agentRoot("playground"), "runphantom.playground": true } })]);
  expect((await failures(1)).groups).toEqual([]);
  expect((await failures(7)).failedRuns).toBe(1);
  expect((await live.call("GET", "/api/evaluations/failures?days=3")).status).toBe(400);
});

test("a failed run dated before the period is still mentioned", async () => {
  await failed("ancient", "Service unavailable", {}, 1_000);
  expect(await failures(30)).toMatchObject({ failedRuns: 0, groups: [], datedEarlier: 1 });
});

test("a run that is deleted and sent again is grouped by its new error", async () => {
  const run = await failed("one", "Service unavailable");
  await failed("two", "connection refused");
  expect((await failures()).groups).toHaveLength(2);
  await live.call("DELETE", `/api/runs/${run}`);
  await failed("one", "connection refused");
  expect((await failures()).groups).toMatchObject([{ pattern: "connection refused", runs: 2 }]);
});

test("error fields are read from where instrumentation puts them, and never guessed from a message", () => {
  const read = (attributes: object | null, changes: object = {}) => failureFields({ attributes: attributes && JSON.stringify(attributes), oversized: 0, output: null, evidence: null, ...changes });
  expect(read({ "error.type": "429", "otel.status.message": "Slow down" })).toEqual({ errorClass: null, errorCode: null, httpStatus: 429, message: "Slow down" });
  expect(read({ "error.type": "_OTHER", "exception.type": "TypeError", "http.status_code": "500", "error.code": -32000 })).toEqual({ errorClass: "TypeError", errorCode: -32000, httpStatus: 500, message: null });
  expect(read({}, { evidence: JSON.stringify({ events: [{ name: "exception", attributes: [{ key: "exception.type", value: { stringValue: "RateLimitError" } }] }] }) }).errorClass).toBe("RateLimitError");
  expect(read({}, { output: '{"error":{"message":"No stock"}}' }).message).toBe("No stock");
  expect(read({}, { output: "An ordinary page of text" }).message).toBeNull();
  expect(read(null, { oversized: 1 }).message).toBe("[TRUNCATED]");
  expect(read(null, { attributes: "not json" })).toEqual({ errorClass: null, errorCode: null, httpStatus: null, message: null });
});
