import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { ConversationRuntime } from "../src/evaluations/conversation-runtime";
import type { ScenarioV2 } from "../src/evaluations/protocol";
import { ScenarioStore } from "../src/evaluations/scenario-store";
import { createSpendLedger } from "../src/evaluations/spend";
import { addTool, authority, capture, contains, fakeAgent, finished, noTools, quickTraceWait, requestFor, talk, type Behavior } from "./helpers/evaluation-w3-e";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";

// These measure time, so they run alone. The rest is in evaluation-w3-e-conversations.suite.ts.
let directory: string, previous: string | undefined, db: Database, scenarios: ScenarioStore, gate: ReturnType<typeof authority>;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-w3-e-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "workspace.db");
  db = getDrizzleDb().$client; skipDiskFlushes(db); scenarios = new ScenarioStore(db); gate = authority();
});
afterEach(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });

function setup(behavior: Behavior, quietMs = 20, waitMs = 400) {
  const fake = fakeAgent(behavior);
  const runtime = new ConversationRuntime({ database: db, authority: gate, scenarios, spend: createSpendLedger(db, { providerCeilings: { openai: 0, anthropic: 0 } }),
    waitForTraces: quickTraceWait(() => db), playerClient: { available: () => false, execute: () => Promise.reject(new Error("Not used")) }, resolveAgent: () => fake.agent, timing: { quietMs, waitMs } });
  const start = (scenario: ScenarioV2, changes = {}) => runtime.start(requestFor(scenarios.create(scenario), changes), gate.capture());
  return { ...fake, runtime, start, play: async (scenario: ScenarioV2, changes = {}) => finished(runtime, start(scenario, changes).id) };
}
describe("evidence that changes after the last check", () => {
  const one = talk([{ user: "Hi", rules: [contains("Done"), noTools] }]);
  test("a locked database is waited for once, not once for every result", async () => {
    const { play, runtime } = setup(() => ({})), runs = []; for (let index = 0; index < 5; index++) runs.push(await play(talk([{ user: "Hi", rules: [noTools] }], `Talk ${index}`)));
    await Bun.sleep(20); for (const run of runs) addTool(run.turns[0].runId!, undefined, "issue_refund");
    const other = new Database(process.env.RUNPHANTOM_DB_PATH!); other.exec("BEGIN IMMEDIATE"); const started = performance.now();
    expect(runtime.history().items.map(item => item.verdict)).toEqual(Array(5).fill("inconclusive")); expect(performance.now() - started).toBeLessThan(2500); other.exec("ROLLBACK"); other.close();
    await Bun.sleep(1100); expect(runtime.history().items.map(item => item.verdict)).toEqual(Array(5).fill("inconclusive")); db.exec("DELETE FROM spans; DELETE FROM runs");
    expect(setup(() => ({})).runtime.history().items.map(item => item.verdict)).toEqual(Array(5).fill("inconclusive"));
  });
  test("one large trace is not read again for every batch of steps", async () => {
    const { play, runtime } = setup(() => ({})); await play(one);
    const large = capture({ turnId: "large", conversationId: "large", index: 0, messages: [{ role: "user", content: "x" }] }), filler = JSON.stringify({ "session.id": "large", text: "x".repeat(2000) });
    db.transaction(() => { for (let index = 0; index < 4000; index++) addTool(large, undefined, "step"); })(); db.query("UPDATE spans SET attributes=? WHERE run_id=?").run(filler, large);
    const before = process.cpuUsage(), until = performance.now() + 1000; while (performance.now() < until) { runtime.runsUpdated([large]); await Bun.sleep(2); }
    const { user, system } = process.cpuUsage(before); expect((user + system) / 1000).toBeLessThan(300);
  });
});
