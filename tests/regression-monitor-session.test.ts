import { expect, test } from "bun:test";
import { startMonitor, type MonitorReads, type DisplayRow } from "../app/src/components/evaluations/monitor-session";
import type { MonitorPreview, MonitorRequest } from "../src/evaluations/monitor-protocol";

const settings = { datasetId: "current", version: 4, samplePercent: 25 } as const;
const fact = (id: string, finished = 1) => ({ id, finished, last_updated_at: 1 });
function answer({ runIds, ...options }: MonitorRequest): MonitorPreview {
  return { ...options, rows: runIds.map(runId => ({ runId, caseId: "case", sourceSpanId: null,
    status: "pass", checked: 1, total: 1, reason: "Passed." })) };
}
function fixture(overrides: Partial<MonitorReads> = {}, watch = true) {
  const published: DisplayRow[][] = [], failed: string[] = [], checks: MonitorRequest[] = [];
  let resolve!: () => void;
  const next = () => new Promise<void>(done => { resolve = done; });
  const first = next();
  const session = startMonitor(settings, watch, {
    publish: rows => { published.push(rows); resolve(); },
    fail: error => { failed.push(error); resolve(); },
  }, {
    recent: async () => [fact("one"), fact("unfinished", 0)],
    changed: async ids => ids.map(id => fact(id)),
    check: async request => { checks.push(request); return answer(request); },
    ...overrides,
  }, 1);
  return { session, published, failed, checks, next, first };
}

test("manual previews check completed runs only and never follow live updates", async () => {
  const { session, published, checks, first } = fixture({}, false);
  await first;
  expect(checks).toEqual([{ ...settings, runIds: ["one"] }]);
  expect(published[0].map(row => row.status)).toEqual(["pass", "incomplete"]);
  session.receive(["one"]);
  expect(published).toHaveLength(1);
  session.stop();
});

test("an unfinished capture is rechecked only on a new event and bursts stay bounded", async () => {
  const { session, checks, first, next, published } = fixture();
  await first;
  session.receive(["unfinished", "two", "two"]);
  session.receive(["two", "three", null, "", "[REDACTED]"]);
  await next();
  expect(checks[1].runIds).toEqual(["unfinished", "two", "three"]);
  expect(published.at(-1)?.map(row => row.runId)).toEqual(["unfinished", "two", "three", "one"]);
  const ids = Array.from({ length: 12 }, (_, index) => "extra-" + index);
  session.receive(ids);
  await next();
  await next();
  expect(checks.map(check => check.runIds.length)).toEqual([1, 3, 8, 4]);
  expect(published.at(-1)).toHaveLength(8);
  session.stop();
});

test("coalesced requests serialize and suppress results already superseded by another span", async () => {
  let complete!: (result: MonitorPreview) => void;
  const blocked = new Promise<MonitorPreview>(resolve => { complete = resolve; });
  let count = 0;
  const { session, published, first, next } = fixture({
    recent: async () => [fact("one")],
    check: async request => ++count === 1 ? blocked : answer(request),
  });
  session.receive(["one", "one"]);
  await Bun.sleep(10);
  expect(count).toBe(1);
  complete(answer({ ...settings, runIds: ["one"] }));
  await first;
  expect(published[0]).toEqual([]);
  await next();
  expect(published.at(-1)?.map(row => row.runId)).toEqual(["one"]);
  expect(count).toBe(2);
  session.stop();
});

test("an older batch cannot displace more recent runs from the visible window", async () => {
  const { first, next, session, published } = fixture({
    changed: async ids => ids.map(id => ({ ...fact(id), last_updated_at: Number(id) })),
  });
  await first;
  const ids = Array.from({ length: 12 }, (_, index) => String(20 - index));
  session.receive(ids);
  await next();
  await next();
  expect(published.at(-1)?.map(row => row.runId)).toEqual(ids.slice(0, 8));
  session.stop();
});

test("stop aborts delayed reads and clears the backlog without publishing late responses", async () => {
  let signal!: AbortSignal;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const { session, checks, published, failed } = fixture({ recent: async current => { signal = current; await pending; return [fact("late")]; } });
  session.receive(["queued"]);
  session.stop();
  expect(signal.aborted).toBe(true);
  release();
  await Bun.sleep(10);
  expect({ checks, published, failed }).toEqual({ checks: [], published: [], failed: [] });
});

test("a stopped check cannot repopulate the view even when its transport ignores cancellation", async () => {
  let started!: () => void, release!: () => void;
  const checking = new Promise<void>(resolve => { started = resolve; });
  const response = new Promise<void>(resolve => { release = resolve; });
  const { session, published, failed } = fixture({
    check: async request => { started(); await response; return answer(request); },
  });
  await checking;
  session.stop();
  release();
  await Bun.sleep(1);
  expect(published).toEqual([]);
  expect(failed).toEqual([]);
});

test("missing completion evidence and unusable identities never enter a monitor request", async () => {
  const { first, published, checks, session } = fixture({
    recent: async () => [fact("inflight", 0), { ...fact("partial"), capture_completion: "unavailable" },
      fact("[REDACTED]"), fact(".."), fact("password=private-value"), fact("x".repeat(129))],
  });
  await first;
  expect(checks).toEqual([]);
  expect(published[0]).toEqual([{ runId: "inflight", status: "incomplete" }, { runId: "partial", status: "incomplete" }]);
  session.stop();
});

test("unknown response identities and excess pending runs stop the session", async () => {
  const wrongRun = answer({ ...settings, runIds: ["different"] });
  for (const change of [{ version: 1 }, { datasetId: "other" }, { samplePercent: 50 as const }, { rows: [] }, wrongRun]) {
    const { session, published, failed, first } = fixture({ check: async request => ({ ...answer(request), ...change }) });
    await first;
    expect(failed).toHaveLength(1);
    expect(published).toHaveLength(0);
    session.stop();
  }
  const { session, published, failed, first } = fixture();
  session.receive(Array.from({ length: 100 }, (_, i) => String(i)));
  await first;
  expect(failed).toHaveLength(1);
  expect(published).toHaveLength(0);
});
