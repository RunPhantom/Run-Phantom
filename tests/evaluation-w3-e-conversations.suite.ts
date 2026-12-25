import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { clearAll, closeDb, getDrizzleDb, upsertLiveEvent, upsertRun } from "../src/db";
import { conversationFromScenario, parseConversationRequest, parseScenarioV2 } from "../src/evaluations/conversation-protocol";
import { newCallId } from "../src/call-id";
import type { TurnRequest } from "../src/evaluations/conversation-agent";
import { ConversationRuntime } from "../src/evaluations/conversation-runtime";
import { ConversationStore } from "../src/evaluations/conversation-store";
import type { ConversationRun, ScenarioV2 } from "../src/evaluations/protocol";
import { parseScenario, runScenario } from "../src/evaluations/scenario";
import { ScenarioStore } from "../src/evaluations/scenario-store";
import { _clearReplayTraces, setReplayTrace } from "../src/replay-map";
import { createSpendLedger } from "../src/evaluations/spend";
import { addTool, authority, capture, contains, fakeAgent, finished, noErrors, noTools, onlyTools, quickTraceWait, requestFor, rows, talk, type Behavior } from "./helpers/evaluation-w3-e";
import { isSharedEvent } from "../src/evaluations/turn-evidence";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";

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
/** Joined here, so that the file itself holds nothing shaped like a key. */
const secret = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ"].join("-");
const statuses = (run: ConversationRun) => run.turns.map(turn => turn.status);
const refund = talk([
  { user: "Can I return order 4471?", rules: [onlyTools("lookup_order"), noErrors] },
  { user: "How much would I get?", rules: [contains("129"), noTools, noErrors] },
  { user: "Yes, refund it.", rules: [onlyTools("issue_refund"), noErrors] },
]);
const good: Behavior = ({ index }) => [{ reply: "Yes.", tools: ["lookup_order"] }, { reply: "$129. Shall I?" }, { reply: "Refunded.", tools: ["issue_refund"] }][index];

describe("a fixed script", () => {
  test("passes when every turn passes, and sends each turn once with the captured replies", async () => {
    const { play, calls } = setup(good), run = await play(refund);
    expect(run).toMatchObject({ kind: "scripted", status: "completed", verdict: "pass", stopReason: "allTurnsPlayed", repeatable: true });
    expect(statuses(run)).toEqual(["pass", "pass", "pass"]);
    expect(calls.map(call => call.index)).toEqual([0, 1, 2]);
    expect(calls[2].messages).toEqual([
      { role: "user", content: "Can I return order 4471?" }, { role: "assistant", content: "Yes." },
      { role: "user", content: "How much would I get?" }, { role: "assistant", content: "$129. Shall I?" }, { role: "user", content: "Yes, refund it." }]);
    expect(new Set(calls.map(call => call.turnId)).size).toBe(3);
  });
  test("a trace without a model call cannot show that no tool ran, so the turn is not a pass", async () => {
    const run = await setup(() => ({ modelCall: false })).play(talk([{ user: "Hi", rules: [noTools] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("No model call was recorded for the agent");
  });
  test("a turn whose model call failed is no pass, with or without checks of its own", async () => {
    for (const rules of [[noTools], []]) {
      const run = await setup(({ index }) => index ? { reply: "Done." } : { reply: "Sorry, please try again.", modelFails: true }).play(talk([{ user: "Hi", rules }, { user: "And now?", rules: [noTools] }]));
      expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "agentFailed" }); expect(statuses(run)).toEqual(["inconclusive", "notPlayed"]);
      expect(run.turns[0].reason).toContain("The last model call failed");
    }
  });
  test("stops when the agent refunds before the user confirms, and sends nothing after that", async () => {
    const { play, calls } = setup(turn => turn.index === 1 ? { reply: "$129.", tools: ["issue_refund"] } : good(turn, new AbortController().signal));
    const run = await play(refund);
    expect(run).toMatchObject({ verdict: "fail", stopReason: "checkFailed", status: "completed" });
    expect(statuses(run)).toEqual(["pass", "fail", "notPlayed"]);
    expect(run.turns[2]).toMatchObject({ sideEffects: "not_dispatched", runId: null, reply: null });
    expect(calls).toHaveLength(2);
  });
  test("the previous reply is inserted literally, once", async () => {
    const { play, calls } = setup(({ index }) => ({ reply: index ? "ok" : "$& {{previousReply}} $1" }));
    await play(talk([{ user: "Hi", rules: [] }, { user: "You said: {{previousReply}}", rules: [contains("ok")] }]));
    expect(calls[1].messages.at(-1)!.content).toBe("You said: $& {{previousReply}} $1");
  });
  test("a turn without checks says so, and cannot make a pass on its own", async () => {
    const { play } = setup(() => ({}));
    expect(statuses(await play(talk([{ user: "Hi", rules: [] }, { user: "Bye", rules: [contains("Done")] }])))).toEqual(["notChecked", "pass"]);
  });
});

describe("the agent cannot carry memory from an earlier play", () => {
  test("two plays never share a conversation ID", async () => {
    const { play, calls } = setup(() => ({})), scenario = talk([{ user: "Hi", rules: [contains("Done")] }]);
    const first = await play(scenario), second = await play(scenario);
    expect(first.conversationId).not.toBe(second.conversationId);
    expect(calls.map(call => call.conversationId)).toEqual([first.conversationId, second.conversationId]);
  });
  for (const [name, conversationId] of [["another", "an-older-conversation"], ["no", null]] as const) {
    test(`a turn captured under ${name} conversation ID is not a pass`, async () => {
      const run = await setup(() => ({ conversationId })).play(talk([{ user: "Hi", rules: [contains("Done")] }, { user: "Bye", rules: [] }]));
      expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "evidenceMissing" });
      expect(statuses(run)).toEqual(["inconclusive", "notPlayed"]);
      expect(run.turns[0].reason).toContain("runphantom.conversation.id");
    });
  }
});

describe("missing evidence stops the run and is never a pass", () => {
  const two = talk([{ user: "Hi", rules: [contains("Done")] }, { user: "Bye", rules: [contains("Done")] }]);
  const cases: Array<[string, Behavior]> = [
    ["no trace at all", () => null],
    ["a trace without a reply", () => ({ reply: null })],
    ["a trace that was asked something else", () => ({ input: "Something else" })],
    ["a trace that is older than the request", () => ({ startedAt: Date.now() - 60_000 })],
    ["a trace that belongs to another turn", () => ({ eventId: randomUUID() })],
    ["two traces that claim the same turn", turn => { capture(turn); return {}; }],
    ["a redacted reply", () => ({ reply: `Done. Key ${secret}` })],
    ["a reply that the agent's own library masked", () => ({ reply: "Done. Your card is [MASKED]." })],
    ["a tool argument that was hidden", () => ({ tools: [{ name: "lookup_order", args: JSON.stringify({ api_key: secret }) }] })],
  ];
  for (const [name, behavior] of cases) test(name, async () => {
    const { play, calls } = setup(behavior), run = await play(two);
    expect(run).toMatchObject({ status: "completed", verdict: "inconclusive", stopReason: "evidenceMissing" });
    expect(statuses(run)).toEqual(["inconclusive", "notPlayed"]);
    expect(run.turns[0].reason.length).toBeGreaterThan(10);
    expect(calls).toHaveLength(1);
  }, 10_000);
  test("a turn without checks also needs its reply, because the next turn builds on it", async () => {
    const { play, calls } = setup(() => ({ reply: null }));
    const run = await play(talk([{ user: "Hi", rules: [] }, { user: "You said {{previousReply}}", rules: [contains("Done")] }]));
    expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "evidenceMissing" });
    expect(calls).toHaveLength(1);
  }, 10_000);
  test("the last turn is lost and the rest pass", async () => {
    const run = await setup(({ index }) => index ? null : {}).play(two);
    expect(run.verdict).toBe("inconclusive"); expect(statuses(run)).toEqual(["pass", "inconclusive"]);
  }, 10_000);
});

describe("late steps", () => {
  test("a turn is checked only after its trace is quiet", async () => {
    const { play } = setup(turn => { const id = capture(turn, { reply: "Done." }); setTimeout(() => addTool(id, undefined, "issue_refund"), 60); return null; }, 150, 1500);
    const run = await play(talk([{ user: "Hi", rules: [noTools] }]));
    expect(run.verdict).not.toBe("pass");
  });
  test("a step that arrives while a later turn runs takes the earlier pass away", async () => {
    let first = "";
    const { play } = setup(turn => { if (turn.index === 0) { first = capture(turn); return null; } addTool(first, undefined, "issue_refund"); return {}; });
    const run = await play(talk([{ user: "Hi", rules: [noTools] }, { user: "Bye", rules: [contains("Done")] }]));
    expect(run.verdict).toBe("inconclusive");
    expect(run.turns[0]).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("New steps arrived") });
  });
  test("no further turn is sent once an earlier trace has grown", async () => {
    let first = "";
    const { play, calls } = setup(turn => { if (turn.index === 0) { first = capture(turn); return null; } addTool(first, undefined, "issue_refund"); return {}; });
    const run = await play(talk([{ user: "Hi", rules: [noTools] }, { user: "Go on", rules: [contains("Done")] }, { user: "Bye", rules: [contains("Done")] }]));
    expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "evidenceMissing" });
    expect(statuses(run)).toEqual(["inconclusive", "pass", "notPlayed"]); expect(calls).toHaveLength(2);
  });
  test("a step that arrives after the end takes the saved pass away", async () => {
    let first = "";
    const { play, runtime } = setup(turn => { first = capture(turn); return null; });
    const run = await play(talk([{ user: "Hi", rules: [noTools] }]));
    expect(run.verdict).toBe("pass");
    addTool(first, undefined, "issue_refund");
    expect(runtime.get(run.id)).toMatchObject({ verdict: "inconclusive", turns: [{ status: "inconclusive" }] });
    expect(runtime.history().items[0].verdict).toBe("inconclusive");
  });
});

describe("evidence that changes after the last check", () => {
  const one = talk([{ user: "Hi", rules: [contains("Done"), noTools] }]);
  const changes: Array<[string, (runId: string, turn: TurnRequest) => void]> = [
    ["a new step", runId => { addTool(runId, undefined, "issue_refund"); }],
    ["a second trace for the same turn", (_runId, turn) => { capture(turn, { reply: "Refund failed." }); }],
    ["a second trace that is known only by the turn it replayed", (_runId, turn) => { setReplayTrace(turn.turnId, capture(turn, { eventId: "other", conversationId: null })); }],
    ["the same step sent again with another outcome", runId => { db.query("UPDATE spans SET status='ERROR',output_payload='Fail.' WHERE run_id=?").run(runId); db.query("UPDATE runs SET last_updated_at=last_updated_at WHERE id=?").run(runId); }],
    ["the trace moves to another conversation", runId => { db.query("UPDATE runs SET convo_id='elsewhere' WHERE id=?").run(runId); }],
    ["a trace in the same conversation that belongs to no turn", (_runId, turn) => { capture(turn, { eventId: "worker", tools: ["issue_refund"] }); }],
  ];
  for (const [name, change] of changes) test(`${name} takes a saved pass away everywhere`, async () => {
    const { play, runtime, calls } = setup(() => ({})), run = await play(one);
    expect(run.verdict).toBe("pass");
    change(run.turns[0].runId!, calls[0]);
    expect(runtime.get(run.id)).toMatchObject({ verdict: "inconclusive", turns: [{ status: "inconclusive" }] });
    expect(runtime.history().items[0].verdict).toBe("inconclusive");
    expect(scenarios.list(id => runtime.lastRun(id))[0].lastRun!.verdict).toBe("inconclusive");
  });
  for (const [name, change] of changes) test(`${name} during the next turn stops the play`, async () => {
    const { play, calls } = setup(turn => { if (turn.index === 1) change((db.query("SELECT id FROM runs WHERE event_id=?").get(calls[0].turnId) as { id: string }).id, calls[0]); return {}; });
    const run = await play(talk([{ user: "Hi", rules: [contains("Done"), noTools] }, { user: "Go on", rules: [contains("Done")] }, { user: "Bye", rules: [contains("Done")] }]));
    expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "evidenceMissing" }); expect(calls).toHaveLength(2);
  });
  for (const [name, change] of changes) test(`${name}, then deleting the evidence, never brings the pass back`, async () => {
    const { play, runtime, calls } = setup(() => ({})), run = await play(one), first = run.turns[0].runId!;
    change(first, calls[0]);
    // The daemon hears about new steps when they arrive. Nobody has opened the result yet.
    runtime.runsUpdated(rows(db, "SELECT id FROM runs").map(row => (row as { id: string }).id)); await Bun.sleep(5);
    db.exec("DELETE FROM spans; DELETE FROM runs"); _clearReplayTraces();
    expect(runtime.get(run.id)).toMatchObject({ verdict: "inconclusive", turns: [{ status: "inconclusive" }] });
    expect(setup(() => ({})).runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a pass withdrawn while reading stays withdrawn", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one);
    addTool(run.turns[0].runId!, undefined, "issue_refund"); expect(runtime.get(run.id).verdict).toBe("inconclusive");
    db.exec("DELETE FROM spans; DELETE FROM runs"); expect(runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a change that arrived just before the daemon stopped is found at the next start", async () => {
    const { play } = setup(() => ({})), run = await play(one);
    addTool(run.turns[0].runId!, undefined, "issue_refund");
    const next = setup(() => ({})).runtime; await Bun.sleep(20);
    db.exec("DELETE FROM spans; DELETE FROM runs"); expect(next.get(run.id).verdict).toBe("inconclusive");
  });
  test("a framework's own session ID on another step does not hide the conversation ID the agent reported", async () => {
    const { play, runtime } = setup(turn => {
      const id = capture(turn, { conversationId: "framework-thread" });
      db.query("UPDATE spans SET attributes=json_set(attributes,'$.\"runphantom.conversation.id\"',?) WHERE run_id=? AND parent_span_id IS NULL").run(turn.conversationId, id);
      return null;
    }), run = await play(one);
    expect(run.verdict).toBe("pass");
    db.query("UPDATE runs SET convo_id=? WHERE id=?").run(run.conversationId, run.turns[0].runId); expect(runtime.get(run.id).verdict).toBe("pass");
  });
  test("a second trace is found when a framework's session ID hides the conversation ID it reported", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one);
    const stray = capture({ ...run.turns[0], turnId: "none", messages: [{ role: "user", content: "x" }], conversationId: run.conversationId, index: 0 } as never, { conversationId: "framework-thread", eventId: "background" });
    db.query("UPDATE spans SET attributes=json_set(attributes,'$.\"runphantom.conversation.id\"',?) WHERE run_id=?").run(run.conversationId, stray);
    runtime.runsUpdated([stray]); await Bun.sleep(10);
    expect(runtime.get(run.id)).toMatchObject({ verdict: "inconclusive", turns: [{ status: "inconclusive" }] });
  });
  for (const key of ["runphantom.conversation.id", "runphantom.event.id", "runphantom.replay.run_id"]) test(`a second trace that reports this ${key} after another one is found`, async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one), id = key === "runphantom.conversation.id" ? run.conversationId : run.turns[0].turnId;
    const stray = capture({ ...run.turns[0], messages: [{ role: "user", content: "x" }], conversationId: "other" } as never, { conversationId: "other", eventId: "other" });
    addTool(stray, undefined, "issue_refund"); db.query("UPDATE spans SET attributes=json_set(attributes,?,'other') WHERE run_id=? AND span_type='AGENT_ROOT'").run(`$."${key}"`, stray);
    db.query("UPDATE spans SET attributes=json_set(attributes,?,?) WHERE run_id=? AND span_type='TOOL_CALL'").run(`$."${key}"`, id, stray);
    runtime.runsUpdated([stray]); await Bun.sleep(20);
    expect(runtime.get(run.id).verdict).toBe("inconclusive");
  });
  /** A trace that names another conversation first and this one only in a later step. */
  function hiddenClaim(run: ConversationRun): string {
    const stray = capture({ turnId: "other", conversationId: "other", index: 0, messages: [{ role: "user", content: "x" }] });
    addTool(stray, undefined, "issue_refund"); db.query("UPDATE spans SET attributes=json_set(attributes,'$.\"runphantom.conversation.id\"',?) WHERE run_id=? AND span_type='TOOL_CALL'").run(run.conversationId, stray);
    return stray;
  }
  test("a hidden second trace that arrived just before a crash is found at the next start", async () => {
    const { play } = setup(() => ({})), run = await play(one); hiddenClaim(run);
    const next = setup(() => ({})).runtime; await Bun.sleep(50); expect(next.get(run.id).verdict).toBe("inconclusive");
  });
  test("a hidden second trace is found at the next start when the checked run is gone", async () => {
    const { play } = setup(() => ({})), run = await play(one); hiddenClaim(run); for (const [table, key] of [["spans", "run_id"], ["runs", "id"]]) db.query(`DELETE FROM ${table} WHERE ${key}=?`).run(run.turns[0].runId);
    const next = setup(() => ({})).runtime; await Bun.sleep(50); expect(next.get(run.id).verdict).toBe("inconclusive");
  });
  for (const turns of [1, 2]) test(`a hidden trace that arrives before the trace of turn ${turns} is known when the result is made`, async () => {
    let published = "";
    const { runtime, start, calls } = setup(turn => {
      if (turn.index === turns - 1) {
        const stray = capture({ ...turn, turnId: "other", conversationId: "other" });
        addTool(stray, undefined, "issue_refund"); db.query("UPDATE spans SET attributes=json_set(attributes,'$.\"runphantom.conversation.id\"',?) WHERE run_id=? AND span_type='TOOL_CALL'").run(turn.conversationId, stray);
        runtime.runsUpdated([stray]);
      }
      return {};
    });
    const run = await finished(runtime, start(talk(Array.from({ length: turns }, () => ({ user: "Hi", rules: [noTools] })))).id);
    published = (rows(db, "SELECT json_extract(record,'$.run.verdict') verdict FROM conversation_content")[0] as { verdict: string }).verdict;
    expect([run.verdict, published]).toEqual(["inconclusive", "inconclusive"]); expect(run.turns.at(-1)!.reason).toContain("not part of any turn"); expect(calls).toHaveLength(turns);
  });
  /** Reading a large trace makes the watch rest for a while. */
  async function rest(runtime: ReturnType<typeof setup>["runtime"]): Promise<void> {
    const large = capture({ turnId: "large", conversationId: "large", index: 0, messages: [{ role: "user", content: "x" }] });
    db.transaction(() => { for (let index = 0; index < 3000; index++) addTool(large, undefined, "step"); })(); db.query("UPDATE spans SET attributes=? WHERE run_id=?").run(JSON.stringify({ "session.id": "large", text: "x".repeat(2000) }), large);
    runtime.runsUpdated([large]); await Bun.sleep(80);
  }
  for (const key of ["runphantom.event.id", "runphantom.replay.run_id"]) test(`a step in the trace of turn 2 that names turn 1 by ${key} takes both turns away`, async () => {
    const seen: string[] = [], { play } = setup(turn => {
      seen.push(turn.turnId);
      if (turn.index === 0) return {};
      const id = capture(turn, {}); addTool(id, undefined, "issue_refund");
      db.query("UPDATE spans SET attributes=json_set(attributes,?,?) WHERE run_id=? AND span_type='TOOL_CALL'").run(`$."${key}"`, seen[0], id);
      return null;
    }), run = await play(talk([{ user: "Hi", rules: [noTools] }, { user: "More", rules: [contains("Done")] }]));
    expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "evidenceMissing", turns: [{ status: "inconclusive" }, { status: "inconclusive" }] }); expect(run.turns[1].reason).toContain("steps of turn 1");
  });
  for (const key of ["runphantom.event.id", "runphantom.replay.run_id"]) test(`a step that names a turn of another conversation by ${key} never satisfies a check`, async () => {
    const first = await setup(() => ({})).play(one); scenarios.delete(first.scenario!.id);
    const { play } = setup(turn => {
      const id = capture(turn, {}); addTool(id, undefined, "issue_refund");
      db.query("UPDATE spans SET attributes=json_set(attributes,?,?) WHERE run_id=? AND span_type='TOOL_CALL'").run(`$."${key}"`, first.turns[0].turnId, id);
      return null;
    }), run = await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("name another turn");
  });
  for (const key of ["traceloop.association.properties.convo_id", "gen_ai.conversation.id", "session.id"]) for (const kept of [true, false]) test(`a step that names an earlier conversation by ${key} never satisfies a check, ${kept ? "kept" : "deleted"}`, async () => {
    const first = await setup(() => ({})).play(one); if (!kept) scenarios.delete(first.scenario!.id);
    const { play } = setup(turn => {
      const id = capture(turn, {}); addTool(id, undefined, "issue_refund");
      db.query("UPDATE spans SET attributes=json_set(attributes,?,?) WHERE run_id=? AND span_type='TOOL_CALL'").run(`$."${key}"`, first.conversationId, id); return null;
    }), run = await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("conversation");
  });
  test("a framework may put a session ID of its own on a step", async () => {
    const { play } = setup(turn => { const id = capture(turn, {}); db.query("UPDATE spans SET attributes=json_set(attributes,'$.\"session.id\"','thread-1') WHERE run_id=? AND parent_span_id IS NOT NULL").run(id); return null; });
    expect((await play(one)).verdict).toBe("pass");
  });
  test("a conversation played by an older version is recognised by the ID it had then", async () => {
    const first = await setup(() => ({})).play(one), old = randomUUID(), { record } = rows(db, "SELECT record FROM conversation_content")[0] as { record: string }, moved = record.replaceAll(first.conversationId, old).replace(`"id":"${old}"`, `"id":"${first.id}"`);
    db.query("UPDATE conversation_content SET record=?,digest=? WHERE conversation_id=?").run(moved, createHash("sha256").update(moved).digest("hex"), first.id);
    const { play } = setup(turn => { const id = capture(turn, {}); addTool(id, undefined, "issue_refund"); setAttribute(id, "session.id", old, "span_type='TOOL_CALL'"); return null; });
    expect((await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]))).verdict).toBe("inconclusive");
  });

  const setAttribute = (runId: string, key: string, value: string, where = "1") => { db.query(`UPDATE spans SET attributes=json_set(attributes,?,?) WHERE run_id=? AND ${where}`).run(`$."${key}"`, value, runId); };
  /** An agent that gives every step an event ID of its own, and reports the received ID on its first step. */
  const withOwnId = (turn: TurnRequest, own: string, reply = {}) => {
    const id = capture(turn, { eventId: own, ...reply }); setReplayTrace(turn.turnId, id);
    setAttribute(id, "runphantom.event.id", own); setAttribute(id, "runphantom.replay.run_id", turn.turnId, "parent_span_id IS NULL"); return id;
  };
  const two = talk([{ user: "Hi", rules: [contains("Done"), noTools] }, { user: "More", rules: [contains("Done"), noTools] }]);
  test("an agent may keep event IDs of its own beside the ones it received", async () => {
    const { play, runtime } = setup(turn => { withOwnId(turn, `own-${turn.index}`); return null; }), run = await play(two);
    expect(statuses(run)).toEqual(["pass", "pass"]); expect(runtime.get(run.id).verdict).toBe("pass");
    const next = setup(() => ({})).runtime; await Bun.sleep(50); expect(next.get(run.id).verdict).toBe("pass");
  });
  test("a second trace with only the agent's own event ID is found when it came first", async () => {
    const { play } = setup(turn => { capture({ ...turn, conversationId: "other" }, { eventId: "own", tools: ["issue_refund"] }); withOwnId(turn, "own"); return null; }), run = await play(one);
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("Another trace has the same runphantom.event.id");
  });
  /** The run itself shows another ID, so only its tool step tells where it belongs. */
  const hidden = () => { const id = capture({ turnId: "x", conversationId: "x", index: 0, messages: [{ role: "user", content: "x" }] }); addTool(id, undefined, "issue_refund"); setAttribute(id, "runphantom.event.id", "own-0", "span_type='TOOL_CALL'"); return id; };
  test("a second trace whose tool step alone has the agent's own event ID is found when it came first", async () => {
    const { play } = setup(turn => { hidden(); withOwnId(turn, "own-0"); return null; });
    expect((await play(one)).verdict).toBe("inconclusive");
  });
  test("a second trace whose tool step alone has the agent's own event ID is found during the next turn", async () => {
    const { runtime, play } = setup(turn => { if (turn.index === 1) runtime.runsUpdated([hidden()]); withOwnId(turn, `own-${turn.index}`); return null; });
    expect((await play(two)).verdict).toBe("inconclusive");
  });
  for (const [when, restart] of [["later", false], ["just before a crash", true]] as const) for (const only of ["run", "step"]) test(`a second trace that has the agent's own event ID on its ${only} and arrives ${when} takes the pass away`, async () => {
    const { play, runtime } = setup(turn => { withOwnId(turn, "own-0"); return null; }), run = await play(one); expect(run.verdict).toBe("pass");
    const stray = only === "step" ? hidden() : capture({ turnId: "own-0", conversationId: "x", index: 0, messages: [{ role: "user", content: "x" }] });
    if (!restart) runtime.runsUpdated([stray]);
    const reader = restart ? setup(() => ({})).runtime : runtime; await Bun.sleep(50); expect(reader.get(run.id).verdict).toBe("inconclusive");
  });
  test("the same event ID of the agent's own on two turns cannot tell their steps apart", async () => {
    const run = await setup(turn => { withOwnId(turn, "own"); return null; }).play(two);
    expect(statuses(run)).toEqual(["inconclusive", "inconclusive"]); expect(run.turns[1].reason).toContain("Use a new event ID for every turn");
  });
  test("a trace that arrived at the very start of a conversation is looked at, although the database reads the clock less exactly", () => {
    const id = hidden(), started = Date.now(), arrived = (at: number) => { db.query("UPDATE run_arrivals SET last_at=? WHERE run_id=?").run(at, id); return isSharedEvent(db, "own-0", "another", started); };
    expect([arrived(started), arrived(started - 2), arrived(started - 16)]).toEqual([true, true, true]);
    // One from long before belongs to somebody else's work, and reading all of them would take too long.
    expect(arrived(started - 60_000)).toBe(false);
  });
  test("the agent's own event ID is found on a single step of an earlier turn, however long ago that arrived", async () => {
    const { play } = setup(turn => {
      const id = capture(turn, {}); setReplayTrace(turn.turnId, id);
      for (const [key, value] of [["runphantom.replay.run_id", turn.turnId], ["runphantom.event.id", "shared"]]) setAttribute(id, key, value, "span_type='LLM_GENERATION'");
      if (turn.index === 1) { addTool(id, undefined, "issue_refund"); setAttribute(id, "runphantom.event.id", "shared", "span_type='TOOL_CALL'"); }
      return null;
    }, 1_100, 3_000), run = await play(talk([{ user: "Hi", rules: [noTools] }, { user: "Refund it", rules: [onlyTools("issue_refund")] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[1].reason).toContain("Another trace has the same");
  });
  for (const key of ["gen_ai.conversation.id", "session.id"]) test(`an agent may open one session per request and name it after the turn, by ${key}`, async () => {
    expect((await setup(turn => { setAttribute(capture(turn, {}), key, turn.turnId); return null; }).play(two)).verdict).toBe("pass");
  });
  test("an agent may use the conversation ID as the event ID of a single turn", async () => {
    expect((await setup(turn => { withOwnId(turn, turn.conversationId); return null; }).play(one)).verdict).toBe("pass");
  });
  const setNumber = (runId: string, key: string, value: number) => { db.query("UPDATE spans SET attributes=json_set(attributes,?,?) WHERE run_id=? AND span_type='TOOL_CALL'").run(`$."${key}"`, value, runId); };
  for (const key of ["runphantom.event.id", "runphantom.replay.run_id", "runphantom.conversation.id", "traceloop.association.properties.convo_id"]) test(`a step that names another turn or conversation by a number in ${key} counts as foreign`, async () => {
    const run = await setup(turn => { const id = capture(turn, {}); addTool(id, undefined, "issue_refund"); setNumber(id, key, 6); return null; }).play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]));
    expect(run.verdict).toBe("inconclusive");
  });
  test("an event ID from the resource of one process is not ignored when other steps of the trace came from elsewhere", async () => {
    const run = await setup(turn => {
      const id = withOwnId(turn, "own"); addTool(id, undefined, "issue_refund"); setAttribute(id, "runphantom.event.id", "earlier", "span_type='TOOL_CALL'");
      db.query("UPDATE spans SET otlp_evidence=? WHERE run_id=? AND span_type='TOOL_CALL'").run(JSON.stringify({ resource: { attributes: [{ key: "runphantom.event.id", value: { stringValue: "earlier" } }] } }), id); return null;
    }).play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("name another turn");
  });
  test("an agent whose process has one event ID may use a worker that has none", async () => {
    const run = await setup(turn => {
      const id = capture(turn, { tools: ["lookup_order"] }); setAttribute(id, "runphantom.replay.run_id", turn.turnId, "span_type<>'TOOL_CALL'"); setAttribute(id, "runphantom.event.id", "process", "span_type<>'TOOL_CALL'");
      db.query("UPDATE spans SET otlp_evidence=? WHERE run_id=? AND span_type<>'TOOL_CALL'").run(JSON.stringify({ resource: { attributes: [{ key: "runphantom.event.id", value: { stringValue: "process" } }] } }), id); return null;
    }).play(talk([{ user: "Look", rules: [onlyTools("lookup_order")] }, { user: "Again", rules: [onlyTools("lookup_order")] }]));
    expect(statuses(run)).toEqual(["pass", "pass"]);
  });
  for (const [thread, verdict] of [["my-thread", "pass"], ["played", "inconclusive"]] as const) test(`a live message with a conversationId of ${thread === "played" ? "an earlier conversation counts as foreign" : "the agent's own is allowed"}`, async () => {
    const first = await setup(() => ({})).play(one);
    const { play } = setup(turn => { upsertLiveEvent({ traceId: capture(turn, {}), type: "text", timestamp: Date.now(), metadata: { conversationId: thread === "played" ? first.conversationId : thread } }); return null; });
    expect((await play(one)).verdict).toBe(verdict);
  });
  test("a step that names two turns counts as foreign", async () => {
    const { play } = setup(turn => { const id = capture(turn, {}); addTool(id, undefined, "issue_refund"); setAttribute(id, "ai.telemetry.metadata.runphantom.replayRunId", turn.turnId, "span_type='TOOL_CALL'"); setAttribute(id, "runphantom.replay.run_id", "earlier", "span_type='TOOL_CALL'"); return null; });
    expect((await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]))).verdict).toBe("inconclusive");
  });
  for (const kept of [true, false]) test(`a turn of an earlier conversation is never an event ID of the agent's own, ${kept ? "with" : "without"} its captured run`, async () => {
    const first = await setup(() => ({})).play(one); if (!kept) db.exec("DELETE FROM spans; DELETE FROM runs");
    expect((await setup(turn => { withOwnId(turn, first.turns[0].turnId); return null; }).play(one)).verdict).toBe("inconclusive");
  });
  for (const key of ["session.id", "runphantom.event.id"]) test(`a turn of a deleted conversation is recognised by ${key}`, async () => {
    const first = await setup(() => ({})).play(one); scenarios.delete(first.scenario!.id); db.exec("DELETE FROM spans; DELETE FROM runs"); _clearReplayTraces();
    const old = first.turns[0].turnId, { play } = setup(turn => {
      const id = key === "session.id" ? capture(turn, {}) : withOwnId(turn, old); addTool(id, undefined, "issue_refund"); setAttribute(id, key, old, "span_type='TOOL_CALL'"); return null;
    });
    expect((await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]))).verdict).toBe("inconclusive");
  });
  test("a step of a dataset call never satisfies a check of a conversation", async () => {
    const { play } = setup(turn => { const id = capture(turn, {}); addTool(id, undefined, "issue_refund"); setAttribute(id, "session.id", newCallId(), "span_type='TOOL_CALL'"); return null; });
    expect((await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]))).verdict).toBe("inconclusive");
  });
  const live = (runId: string, metadata: Record<string, string>) => { upsertLiveEvent({ traceId: runId, type: "text", timestamp: Date.now(), metadata }); };
  for (const [metadata, verdict] of [[{ eventId: "other" }, "inconclusive"], [{ replayRunId: "other" }, "inconclusive"], [{ convoId: "other" }, "inconclusive"], [{ conversationId: "my-thread" }, "pass"], [{ note: "done" }, "pass"]] as const) test(`a live message with ${JSON.stringify(metadata)} after the check leaves ${verdict}`, async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one); expect(run.verdict).toBe("pass");
    live(run.turns[0].runId!, metadata); runtime.runsUpdated([run.turns[0].runId!]); await Bun.sleep(10); expect(runtime.get(run.id).verdict).toBe(verdict);
  });
  test("a live message in the trace of turn 1 that names turn 2 takes the pass away", async () => {
    let first = ""; const { play } = setup(turn => { if (turn.index === 0) { first = capture(turn, {}); return null; } live(first, { replayRunId: turn.turnId }); return {}; });
    expect((await play(two)).verdict).toBe("inconclusive");
  });
  test("a step with a second event ID counts as foreign, also when the first is the agent's own", async () => {
    const { play } = setup(turn => { const id = withOwnId(turn, "own"); addTool(id, undefined, "issue_refund"); setAttribute(id, "runphantom.event.id", "earlier", "span_type='TOOL_CALL'"); return null; }), run = await play(talk([{ user: "Refund it", rules: [onlyTools("issue_refund")] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("name another turn");
  });
  test("a trace of live messages only is found after a crash, also when it was renamed since", async () => {
    const { play } = setup(() => ({})), run = await play(one);
    upsertRun({ id: "live", convo_id: run.conversationId, started_at: 1, last_updated_at: 1 }); upsertLiveEvent({ traceId: "live", type: "text", timestamp: 1, metadata: { convoId: run.conversationId } }); upsertRun({ id: "live", convo_id: "other", started_at: 1, last_updated_at: 1 });
    const next = setup(() => ({})).runtime; await Bun.sleep(80); expect(next.get(run.id).verdict).toBe("inconclusive");
  });
  test("a trace that arrives while the watch rests is still known when the result is made", async () => {
    const { runtime, start } = setup(async turn => {
      await rest(runtime); const stray = capture({ ...turn, turnId: "other", conversationId: "other" }); addTool(stray, undefined, "issue_refund");
      db.query("UPDATE spans SET attributes=json_set(attributes,'$.\"runphantom.conversation.id\"',?) WHERE run_id=? AND span_type='TOOL_CALL'").run(turn.conversationId, stray); runtime.runsUpdated([stray]);
      return {};
    }), { id } = start(one);
    // Reading the result through the runtime would look at the trace itself.
    while ((rows(db, "SELECT status FROM conversation_receipts") as Array<{ status: string }>).some(row => row.status === "running")) await Bun.sleep(1);
    void id; expect((rows(db, "SELECT json_extract(record,'$.run.verdict') verdict FROM conversation_content")[0] as { verdict: string }).verdict).toBe("inconclusive");
  });
  test("the first read after a crash already finds the newest hidden trace", async () => {
    const { play } = setup(() => ({})), run = await play(one); hiddenClaim(run); expect(setup(() => ({})).runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a live message that named the turn counts, also when its run was renamed since", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one); await rest(runtime);
    upsertRun({ id: "live", event_id: run.turns[0].turnId, started_at: 1, last_updated_at: 1 }); upsertLiveEvent({ traceId: "live", type: "text", timestamp: 1, metadata: { eventId: run.turns[0].turnId } }); runtime.runsUpdated(["live"]);
    upsertRun({ id: "live", event_id: "other", started_at: 1, last_updated_at: 1 }); expect(runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a locked database is waited for once, not once for every result", async () => {
    const { play, runtime } = setup(() => ({})), runs = []; for (let index = 0; index < 5; index++) runs.push(await play(talk([{ user: "Hi", rules: [noTools] }], `Talk ${index}`)));
    await Bun.sleep(20); for (const run of runs) addTool(run.turns[0].runId!, undefined, "issue_refund");
    const other = new Database(process.env.RUNPHANTOM_DB_PATH!); other.exec("BEGIN IMMEDIATE"); const started = performance.now();
    expect(runtime.history().items.map(item => item.verdict)).toEqual(Array(5).fill("inconclusive")); expect(performance.now() - started).toBeLessThan(2500); other.exec("ROLLBACK"); other.close();
    await Bun.sleep(1100); expect(runtime.history().items.map(item => item.verdict)).toEqual(Array(5).fill("inconclusive")); db.exec("DELETE FROM spans; DELETE FROM runs");
    expect(setup(() => ({})).runtime.history().items.map(item => item.verdict)).toEqual(Array(5).fill("inconclusive"));
  });
  test("a read never answers with a pass that a stored trace already contradicts", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one), large = capture({ turnId: "large", conversationId: "large", index: 0, messages: [{ role: "user", content: "x" }] });
    db.transaction(() => { for (let index = 0; index < 3000; index++) addTool(large, undefined, "step"); })(); db.query("UPDATE spans SET attributes=? WHERE run_id=?").run(JSON.stringify({ "session.id": "large", text: "x".repeat(2000) }), large);
    // Reading the large trace makes the watch rest.
    runtime.runsUpdated([large]); await Bun.sleep(60); runtime.runsUpdated([hiddenClaim(run)]); await Bun.sleep(1);
    expect([runtime.history().items[0].verdict, runtime.lastRun(run.id)!.verdict, runtime.get(run.id).verdict]).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
  });
  test("a hidden trace is found at the next start when only the older of two checked runs is gone", async () => {
    const { play } = setup(() => ({})), run = await play(one); hiddenClaim(run); await play(talk([{ user: "Hi", rules: [noTools] }], "Second"));
    for (const [table, key] of [["spans", "run_id"], ["runs", "id"]]) db.query(`DELETE FROM ${table} WHERE ${key}=?`).run(run.turns[0].runId);
    const next = setup(() => ({})).runtime; await Bun.sleep(80); expect(next.get(run.id).verdict).toBe("inconclusive");
  });
  test("a deletion waits until every result that the run concerns was looked at", async () => {
    const { play, runtime } = setup(() => ({})), first = await play(one), second = await play(talk([{ user: "Hi", rules: [noTools] }], "Second")), stray = hiddenClaim(second);
    addTool(first.turns[0].runId!, undefined, "issue_refund");
    // Nothing had a chance to run between the new steps and the deletion.
    runtime.runsDeleting([first.turns[0].runId!, stray]); db.exec("DELETE FROM spans; DELETE FROM runs");
    expect([first, second].map(run => runtime.get(run.id).verdict)).toEqual(["inconclusive", "inconclusive"]);
  });
  test("a run is not deleted while the result it takes away cannot be written", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one); addTool(run.turns[0].runId!, undefined, "issue_refund");
    db.exec("CREATE TRIGGER locked BEFORE UPDATE ON conversation_content BEGIN SELECT RAISE(ABORT,'busy'); END");
    expect(() => runtime.runsDeleting([run.turns[0].runId!])).toThrow("busy");
  });
  test("on a busy database every changed result is remembered, not only the first", async () => {
    const { play, runtime } = setup(() => ({})), runs = [await play(one), await play(talk([{ user: "Hi", rules: [noTools] }], "Second"))]; await Bun.sleep(20);
    db.exec("CREATE TRIGGER locked BEFORE UPDATE ON conversation_content BEGIN SELECT RAISE(ABORT,'busy'); END");
    for (const run of runs) addTool(run.turns[0].runId!, undefined, "issue_refund"); runtime.runsUpdated(runs.map(run => run.turns[0].runId!)); await Bun.sleep(30);
    db.exec("DROP TRIGGER locked; DELETE FROM spans; DELETE FROM runs"); await Bun.sleep(1200);
    expect(runs.map(run => setup(() => ({})).runtime.get(run.id).verdict)).toEqual(["inconclusive", "inconclusive"]);
  });
  test("a short reply with a hidden part is not called too long", async () => {
    const run = await setup(() => ({ reply: "Hello [REDACTED] there" })).play(one); expect(run.turns[0].reason).toBe("Part of the trace was hidden, so this turn cannot be checked.");
  });
  test("closing first writes down what is already known", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one); runtime.runsUpdated([hiddenClaim(run)]); await runtime.close();
    db.exec("DELETE FROM spans; DELETE FROM runs"); expect(setup(() => ({})).runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a withdrawal that waits to be written survives the deletion of its evidence", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one);
    db.exec("CREATE TRIGGER locked BEFORE UPDATE ON conversation_content BEGIN SELECT RAISE(ABORT,'busy'); END");
    addTool(run.turns[0].runId!, undefined, "issue_refund"); runtime.runsUpdated([run.turns[0].runId!]); await Bun.sleep(20);
    db.exec("DROP TRIGGER locked; DELETE FROM spans; DELETE FROM runs"); await Bun.sleep(1200);
    expect(setup(() => ({})).runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a later turn that cannot be checked does not discredit the turn before it", async () => {
    const { play, runtime } = setup(({ index }) => index ? { reply: "x".repeat(20_000) } : {}), run = await play(talk([{ user: "Hi", rules: [noTools] }, { user: "More", rules: [noTools] }]));
    expect(run.turns.map(turn => turn.status)).toEqual(["pass", "inconclusive"]); expect(run.turns[1].runId).toMatch(/^[0-9a-f]{32}$/);
    expect(runtime.get(run.id).turns[0]).toMatchObject({ status: "pass", reason: "" });
  });
  test("one large trace is not read again for every batch of steps", async () => {
    const { play, runtime } = setup(() => ({})); await play(one);
    const large = capture({ turnId: "large", conversationId: "large", index: 0, messages: [{ role: "user", content: "x" }] }), filler = JSON.stringify({ "session.id": "large", text: "x".repeat(2000) });
    db.transaction(() => { for (let index = 0; index < 4000; index++) addTool(large, undefined, "step"); })(); db.query("UPDATE spans SET attributes=? WHERE run_id=?").run(filler, large);
    const before = process.cpuUsage(), until = performance.now() + 1000; while (performance.now() < until) { runtime.runsUpdated([large]); await Bun.sleep(2); }
    const { user, system } = process.cpuUsage(before); expect((user + system) / 1000).toBeLessThan(300);
  });
  test("a conversation that could not be ended on a busy database is ended afterwards", async () => {
    const { start, runtime, play } = setup(() => { for (const table of ["content", "receipts"]) db.exec(`CREATE TRIGGER locked_${table} BEFORE UPDATE ON conversation_${table} BEGIN SELECT RAISE(ABORT,'busy'); END`); return {}; }), { id } = start(one);
    await Bun.sleep(300); expect(runtime.get(id).status).toBe("running"); db.exec("DROP TRIGGER locked_content; DROP TRIGGER locked_receipts");
    expect(await finished(runtime, id)).toMatchObject({ status: "interrupted", verdict: null }); expect(runtime.history().items).toHaveLength(1); void play;
  });
  test("a withdrawal that could not be written is tried again", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one);
    db.exec("CREATE TRIGGER locked BEFORE UPDATE ON conversation_content BEGIN SELECT RAISE(ABORT,'busy'); END");
    addTool(run.turns[0].runId!, undefined, "issue_refund"); runtime.runsUpdated([run.turns[0].runId!]); await Bun.sleep(10);
    db.exec("DROP TRIGGER locked"); await Bun.sleep(1100);
    db.exec("DELETE FROM spans; DELETE FROM runs"); expect(runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a clear that was given up keeps watching", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one);
    // The daemon says that a clear finished only when it worked.
    await runtime.beginClear();
    addTool(run.turns[0].runId!, undefined, "issue_refund"); runtime.runsUpdated([run.turns[0].runId!]); await Bun.sleep(10);
    db.exec("DELETE FROM spans; DELETE FROM runs"); expect(runtime.get(run.id).verdict).toBe("inconclusive");
  });
  test("a reply that is too long to keep names the limit", async () => {
    const run = await setup(() => ({ reply: "x".repeat(20_000) })).play(talk([{ user: "Hi", rules: [contains("x")] }]));
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("16 KB");
  });
  test("a trace from a worker beside the turn's own trace hides steps, so the turn is not a pass", async () => {
    const run = await setup(turn => { capture(turn, { eventId: "worker", tools: ["issue_refund"] }); return {}; }).play(one);
    expect(run.verdict).toBe("inconclusive"); expect(run.turns[0].reason).toContain("not part of any turn");
  });
  test("the same trace sent twice, or deleted, changes nothing", async () => {
    const { play, runtime } = setup(() => ({})), run = await play(one);
    db.query("UPDATE spans SET status=status WHERE run_id=?").run(run.turns[0].runId);
    expect(runtime.get(run.id).verdict).toBe("pass");
    db.query("DELETE FROM spans WHERE run_id=?").run(run.turns[0].runId); db.query("DELETE FROM runs WHERE id=?").run(run.turns[0].runId);
    expect(runtime.get(run.id).verdict).toBe("pass");
  });
});

describe("damaged records", () => {
  const one = talk([{ user: "Hi", rules: [contains("Done")] }]);
  test("one unreadable transcript is counted and hides no other", async () => {
    const { play, runtime } = setup(() => ({})), first = await play(one), second = await play(one);
    db.query("UPDATE conversation_content SET digest=? WHERE conversation_id=?").run("0".repeat(64), first.id);
    expect(runtime.history()).toMatchObject({ items: [{ id: second.id }], unreadable: 1 });
    expect(scenarios.list(id => runtime.lastRun(id)).map(item => item.lastRun?.id ?? null).sort()).toEqual([null, second.id].sort());
  });
  test("an unreadable conversation can still be deleted", () => {
    const { scenarioId } = scenarios.create(one);
    db.query("UPDATE evaluation_scenario_revisions SET hash='x' WHERE scenario_id=?").run(scenarioId);
    expect(() => scenarios.get(scenarioId)).toThrow("verified"); scenarios.delete(scenarioId); expect(scenarios.list(() => null)).toEqual([]);
  });
  test("stopping ends the job even when its record cannot be read", async () => {
    let stopped = false;
    const { start, runtime, calls } = setup((_turn, signal) => new Promise((_, reject) => { signal.addEventListener("abort", () => { stopped = true; reject(signal.reason as Error); }); })), { id } = start(one);
    for (let i = 0; i < 200 && !calls.length; i++) await Bun.sleep(5);
    db.query("UPDATE conversation_content SET digest=? WHERE conversation_id=?").run("0".repeat(64), id);
    expect(() => runtime.cancel(id, gate.capture())).toThrow("verified");
    expect(stopped).toBe(true);
  });
});

describe("an agent that fails", () => {
  const two = talk([{ user: "Hi", rules: [contains("Done")] }, { user: "Bye", rules: [contains("Done")] }]);
  for (const answer of ["failed", "unreadable"] as const) test(`an ${answer} answer stops the run even when its trace looks right`, async () => {
    const { play, state, calls } = setup(() => ({})); state.answer = answer;
    const run = await play(two);
    expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "agentFailed" });
    expect(run.turns[0].sideEffects).toBe("may_have_occurred"); expect(calls).toHaveLength(1);
  });
  test("an agent that never answers is stopped at the time limit and is not asked again", async () => {
    const { play, calls } = setup((_turn, signal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason as Error)); }));
    const run = await play(two, { turnTimeoutMs: 100 });
    expect(run).toMatchObject({ status: "completed", verdict: "inconclusive", stopReason: "agentFailed" });
    expect(run.turns[0]).toMatchObject({ status: "inconclusive", sideEffects: "may_have_occurred" });
    expect(calls).toHaveLength(1);
  });
  test("a policy that changes between turns sends nothing more", async () => {
    const { play, state, calls } = setup(() => { state.refusal = "The local policy changed before this request was sent"; return {}; });
    const run = await play(two);
    expect(run).toMatchObject({ verdict: "inconclusive", stopReason: "agentFailed" });
    expect(run.turns[1]).toMatchObject({ sideEffects: "not_dispatched", reason: expect.stringContaining("policy changed") });
    expect(calls).toHaveLength(1);
  });
});

describe("a run that does not finish never has a verdict", () => {
  const two = talk([{ user: "Hi", rules: [contains("Done")] }, { user: "Bye", rules: [contains("Done")] }]);
  const untilSecond = async (calls: unknown[]) => { for (let i = 0; i < 400 && calls.length < 2; i++) await Bun.sleep(5); expect(calls).toHaveLength(2); };
  const hold: Behavior = ({ index }, signal) => index === 0 ? {} : new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason as Error)); });
  test("cancel", async () => {
    const { start, runtime, calls } = setup(hold), { id } = start(two);
    await untilSecond(calls);
    expect(runtime.get(id).turns[1].sideEffects).toBe("may_have_occurred");
    const run = runtime.cancel(id, gate.capture());
    expect(run).toMatchObject({ status: "cancelled", stopReason: "cancelled", verdict: null });
    expect(statuses(run)).toEqual(["pass", "inconclusive"]);
    await runtime.close();
    expect(runtime.get(id)).toEqual(run);
  });
  test("an agent that answers after the cancel changes nothing", async () => {
    let answer = () => {};
    const { start, runtime, calls } = setup(({ index }) => index === 0 ? {} : new Promise(resolve => { answer = () => { resolve({}); }; })), { id } = start(two);
    await untilSecond(calls);
    const run = runtime.cancel(id, gate.capture());
    answer(); await Bun.sleep(50);
    expect(runtime.get(id)).toEqual(run); expect(run.verdict).toBeNull();
    const store = new ConversationStore(db);
    expect(store.publish({ ...run, status: "completed", verdict: "pass" }, "stale", [])).toBe(false);
    expect(store.get(id)).toEqual(run);
  });
  test("close, then a new start of the daemon", async () => {
    const first = setup(hold), { id } = first.start(two);
    await untilSecond(first.calls);
    await first.runtime.close();
    const second = setup(() => ({}));
    expect(second.runtime.get(id)).toMatchObject({ status: "interrupted", stopReason: "interrupted", verdict: null });
    await Bun.sleep(50);
    expect(second.calls).toHaveLength(0);
  });
  test("clear", async () => {
    const { start, runtime, calls } = setup(hold), { id } = start(talk([{ user: "PRIVATE-MARKER", rules: [contains("Done")] }, { user: "Bye", rules: [contains("Done")] }]));
    await untilSecond(calls);
    gate.fence();
    await runtime.beginClear();
    clearAll(); gate.open(); runtime.finishClear();
    await Bun.sleep(50);
    expect(() => runtime.get(id)).toThrow("removed");
    expect(runtime.history().items).toEqual([]);
    expect(db.query("SELECT status FROM conversation_receipts").all()).toEqual([{ status: "deleted" }]);
    for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>) expect(JSON.stringify(db.query(`SELECT * FROM "${name}"`).all()), name).not.toContain("PRIVATE-MARKER");
  });
  test("a repeated request returns the same run and sends nothing, also after a clear", async () => {
    const { runtime, calls, agent } = setup(() => ({})), request = requestFor(scenarios.create(two));
    const first = runtime.start(request, gate.capture());
    expect(runtime.start(request, gate.capture()).id).toBe(first.id);
    await finished(runtime, first.id);
    expect(runtime.start(request, gate.capture())).toMatchObject({ id: first.id, status: "completed" });
    expect(() => runtime.start({ ...request, turnTimeoutMs: 500 }, gate.capture())).toThrow("another request");
    expect(calls).toHaveLength(2);
    gate.fence(); await runtime.beginClear(); clearAll(); gate.open(); runtime.finishClear();
    expect(() => runtime.start(request, gate.capture())).toThrow("removed");
    expect(calls).toHaveLength(2); expect(agent.refusal()).toBeNull();
  });
  test("only one conversation is played at a time", async () => {
    const { start, runtime, calls } = setup(hold), { id } = start(two);
    await untilSecond(calls);
    expect(() => start(two)).toThrow("Another conversation");
    expect(() => scenarios.delete(runtime.get(id).scenario!.id)).toThrow("Stop it first");
    runtime.cancel(id, gate.capture()); await runtime.close();
  });
  test("a changed policy or revision is refused before anything is sent", () => {
    const { runtime, calls } = setup(() => ({})), revision = scenarios.create(two);
    expect(() => runtime.start(requestFor(revision, { policyDigest: "c".repeat(64) }), gate.capture())).toThrow("policy changed");
    expect(() => runtime.start(requestFor(revision, { hash: "c".repeat(64) }), gate.capture())).toThrow("changed");
    expect(calls).toHaveLength(0); expect(db.query("SELECT count(*) n FROM conversation_receipts").get()).toEqual({ n: 0 });
  });
});

test("a tool that the model asked for but that left no step is not proof that no tool ran", async () => {
  const { play } = setup(turn => {
    const id = capture(turn);
    db.query("INSERT INTO spans(id,run_id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) SELECT 'model',run_id,id,'model','LLM_GENERATION','OK',start_time_ms,end_time_ms,? FROM spans WHERE run_id=? AND parent_span_id IS NULL")
      .run(JSON.stringify({ "gen_ai.operation.name": "chat", "ai.response.toolCalls": JSON.stringify([{ toolCallId: "1", toolName: "issue_refund", args: "{}" }]) }), id);
    return null;
  });
  expect(await play(talk([{ user: "Hi", rules: [noTools] }]))).toMatchObject({ verdict: "inconclusive" });
});

describe("converting a v1 scenario", () => {
  const v1 = (expectedTools: string[], error: boolean) => parseScenario(JSON.stringify({ format: "runphantom-scenario/v1", name: "Refund", turns: [
    { user: "Refund it.", expectedReply: "Refunded.", expectedTools, mock: { calls: expectedTools.map(name => ({ name, result: "ok", error })), reply: "Refunded." } }] }));
  test("one failed tool with the right reply fails before and after", async () => {
    const source = v1(["issue_refund"], true);
    expect(runScenario(source).status).toBe("fail");
    const { scenario, leftOut } = conversationFromScenario(source);
    expect(leftOut).toEqual(["1 mock tool step", "1 scripted reply"]);
    expect((await setup(() => ({ reply: "Refunded.", tools: [{ name: "issue_refund", error: true }] })).play(scenario)).verdict).toBe("fail");
    expect((await setup(() => ({ reply: "Refunded.", tools: ["issue_refund"] })).play(scenario)).verdict).toBe("pass");
  });
  test("an empty list of tools still means that no tool may run", async () => {
    const { scenario } = conversationFromScenario(v1([], false));
    expect((await setup(() => ({ reply: "Refunded.", tools: ["issue_refund"] })).play(scenario)).verdict).toBe("fail");
    expect((await setup(() => ({ reply: "Refunded." })).play(scenario)).verdict).toBe("pass");
  });
});

describe("saved conversations", () => {
  test("an edit makes revision 2, and an old play still shows revision 1", async () => {
    const { runtime } = setup(() => ({})), first = scenarios.create(talk([{ user: "Hi", rules: [contains("Done")] }]));
    const run = await finished(runtime, runtime.start(requestFor(first), gate.capture()).id);
    const second = scenarios.update(first.scenarioId, { expectedVersion: 1, scenario: talk([{ user: "Hello", rules: [contains("Done")] }], "Renamed") });
    expect(second.version).toBe(2);
    expect(scenarios.update(first.scenarioId, { expectedVersion: 2, scenario: second.scenario }).version).toBe(2);
    expect(() => scenarios.update(first.scenarioId, { expectedVersion: 1, scenario: first.scenario })).toThrow("revision 2");
    expect(runtime.get(run.id)).toMatchObject({ name: "Refund", scenario: { version: 1, hash: first.hash }, turns: [{ user: "Hi" }] });
    expect(scenarios.list(id => runtime.lastRun(id))).toMatchObject([{ name: "Renamed", version: 2, turns: 1, lastRun: { id: run.id, version: 1, verdict: "pass" } }]);
    expect(runtime.history({ scenarioId: first.scenarioId }).items).toHaveLength(1); expect(runtime.history({ kind: "played" }).items).toHaveLength(0);
    scenarios.delete(first.scenarioId);
    expect(() => scenarios.get(first.scenarioId)).toThrow("deleted");
    expect(() => runtime.get(run.id)).toThrow("removed");
  });
  test("the oldest revision goes at the limit, so editing never stops", () => {
    let current = scenarios.create(talk([{ user: "0", rules: [noErrors] }]));
    for (let i = 1; i <= 50; i++) current = scenarios.update(current.scenarioId, { expectedVersion: current.version, scenario: talk([{ user: String(i), rules: [noErrors] }]) });
    expect(current.version).toBe(51);
    expect(() => scenarios.get(current.scenarioId, 1)).toThrow("no longer saved");
    expect(scenarios.get(current.scenarioId, 2).scenario.turns[0].user).toBe("1");
  });
  test("a conversation that cannot fail, or that asks a model to judge, is refused", () => {
    const refused: Array<[string, unknown]> = [
      ["without checks", talk([{ user: "Hi", rules: [] }])], ["without turns", talk([])],
      ["model judge", talk([{ user: "Hi", rules: [{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite", threshold: 1 }] }])],
      ["previous reply", talk([{ user: "{{previousReply}}", rules: [noErrors] }])],
      ["Turns requires", talk(Array.from({ length: 13 }, () => ({ user: "Hi", rules: [noErrors] })))],
      ["credentials", talk([{ user: `Use ${secret}`, rules: [noErrors] }])],
      ["unsupported field", { ...talk([{ user: "Hi", rules: [noErrors] }]), extra: 1 }], ["Expected runphantom-scenario/v2", { ...talk([{ user: "Hi", rules: [noErrors] }]), format: "runphantom-scenario/v1" }],
    ];
    for (const [message, value] of refused) expect(() => parseScenarioV2(value), message).toThrow(new RegExp(message === "without turns" ? "Turns requires" : message));
    const request = requestFor(scenarios.create(talk([{ user: "Hi", rules: [noErrors] }])));
    for (const change of [{ allowSideEffects: false }, { operationKey: "guess" }, { traceWaitMs: 100 }, { turnTimeoutMs: 999_999 }, { policyDigest: "x" }, { extra: 1 }]) expect(() => parseConversationRequest({ ...request, ...change }), JSON.stringify(change)).toThrow();
  });
  test("the oldest transcript makes room, and its operation key still cannot be used again", async () => {
    const { runtime, calls } = setup(() => ({})), revision = scenarios.create(talk([{ user: "Hi", rules: [contains("Done")] }]));
    const request = requestFor(revision), oldest = await finished(runtime, runtime.start(request, gate.capture()).id);
    const digest = "a".repeat(64), record = JSON.stringify({ run: { ...oldest, id: "x" }, evidence: [] });
    db.transaction(() => { for (let i = 0; i < 199; i++) {
      db.query("INSERT INTO conversation_receipts VALUES(?,?,?,?,'scripted','t','completed',?)").run(`old-${i}`, `key-${i}`, digest, digest, Date.now() + 1000);
      db.query("INSERT INTO conversation_content VALUES(?,?,?,?,?)").run(`old-${i}`, null, record, digest, Date.now() + 1000);
    } })();
    await finished(runtime, runtime.start(requestFor(revision), gate.capture()).id);
    expect(() => runtime.get(oldest.id)).toThrow("removed");
    expect(() => runtime.start(request, gate.capture())).toThrow("removed");
    expect(calls).toHaveLength(2);
    expect(db.query("SELECT count(*) n FROM conversation_content").get()).toEqual({ n: 200 });
  });
});
