import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createTraceWait } from "../src/evaluations/trace-wait";
import { setReplayTrace } from "../src/replay-map";
import { applyMigrations } from "./helpers/migrated-database";

let db: Database, time: number, steps: Map<number, () => void>;
beforeEach(() => { db = applyMigrations(new Database(":memory:")); time = 0; steps = new Map(); });
afterEach(() => db.close());
const wait = createTraceWait(() => db, { now: () => time, async sleep(ms) {
  const next = time + ms;
  for (const [at, step] of [...steps].sort(([a], [b]) => a - b)) if (at > time && at <= next) { steps.delete(at); step(); }
  time = next;
} });
const run = (id: string, eventId: string | null) => db.query("INSERT INTO runs(id,event_id,started_at,last_updated_at) VALUES(?,?,1,1)").run(id, eventId);
let spans = 0;
const span = (runId: string) => { db.query("INSERT INTO spans(run_id,id,name) VALUES(?,?,'step')").run(runId, `span-${++spans}`); db.query("UPDATE runs SET last_updated_at=last_updated_at+1 WHERE id=?").run(runId); };
const options = (changes: object = {}) => ({ waitMs: 5000, quietMs: 1000, signal: new AbortController().signal, assertCurrent() {}, ...changes });

test("a trace settles only once no span has arrived for the quiet time", async () => {
  run("r", "event"); span("r"); steps.set(900, () => span("r")); steps.set(1700, () => span("r"));
  const result = (await wait(["event"], options())).get("event")!;
  expect(result).toEqual({ status: "settled", runId: "r", updatedAt: 4, spanCount: 3 });
  expect(time).toBeGreaterThanOrEqual(2700); expect(time).toBeLessThan(3200);
});
test("a span that is sent again with more in it starts the quiet time again", async () => {
  run("r", "event"); span("r"); const id = `span-${spans}`;
  steps.set(800, () => db.query("UPDATE spans SET output_payload='the whole answer' WHERE id=?").run(id));
  expect((await wait(["event"], options())).get("event")!.status).toBe("settled");
  expect(time).toBeGreaterThanOrEqual(1800);
});
test("nothing, a run without spans, and a trace that keeps growing are three honest answers", async () => {
  run("empty", "without spans"); run("busy", "growing"); span("busy");
  for (let at = 500; at <= 5000; at += 500) steps.set(at, () => span("busy"));
  const result = await wait(["nothing", "without spans", "growing"], options());
  expect([...result.values()].map(item => item.status)).toEqual(["missing", "missing", "unsettled"]);
  expect(time).toBe(5000);
});
test("an event with two runs is conflicting for good", async () => {
  run("one", "event"); span("one"); run("late", null); span("late");
  steps.set(400, () => db.query("UPDATE runs SET event_id='event' WHERE id='late'").run());
  steps.set(700, () => { db.query("DELETE FROM spans WHERE run_id='late'").run(); db.query("DELETE FROM runs WHERE id='late'").run(); });
  expect((await wait(["event"], options())).get("event")).toEqual({ status: "conflicting", runId: null, updatedAt: null, spanCount: 0 });
});
test("one run claimed by two events belongs to neither", async () => {
  run("shared", "event-a"); span("shared"); setReplayTrace("event-b", "shared");
  expect([...(await wait(["event-a", "event-b"], options())).values()].map(item => item.status)).toEqual(["conflicting", "conflicting"]);
});
test("a replayed trace is found by the ID the replay was given", async () => {
  run("replayed", null); span("replayed"); setReplayTrace("replay-event", "replayed");
  expect((await wait(["replay-event"], options())).get("replay-event")).toMatchObject({ status: "settled", runId: "replayed" });
});
test("it stops when cancelled or when the workspace is cleared", async () => {
  const abort = new AbortController(); steps.set(400, () => abort.abort(new Error("Cancelled")));
  expect(await wait(["event"], options({ signal: abort.signal })).then(() => "resolved", (error: Error) => error.message)).toContain("Cancelled");
  let live = true; time = 0; steps.set(400, () => { live = false; });
  expect(await wait(["event"], options({ assertCurrent() { if (!live) throw new Error("Cleared"); } })).then(() => "resolved", (error: Error) => error.message)).toContain("Cleared");
});
test("the real clock wakes up as soon as it is cancelled", async () => {
  const abort = new AbortController(), real = createTraceWait(() => db), started = performance.now();
  const waiting = real(["event"], options({ signal: abort.signal, waitMs: 60_000 }));
  setTimeout(() => abort.abort(new Error("Cancelled")), 20);
  expect(await waiting.then(() => "resolved", (error: Error) => error.message)).toContain("Cancelled");
  expect(performance.now() - started).toBeLessThan(2000);
});
