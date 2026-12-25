import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { namesAnotherCall, ownNames } from "../src/evaluations/turn-evidence";

// A read that ends early must leave nothing behind, because the same question is asked for the next run.
let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(`CREATE TABLE spans(id TEXT,run_id TEXT,attributes TEXT,otlp_evidence TEXT); CREATE TABLE live_events(trace_id TEXT,metadata TEXT); CREATE TABLE conversation_receipts(id TEXT);
    CREATE TABLE dataset_execution_attempts(attempt_id TEXT); CREATE TABLE conversation_content(record TEXT)`);
});
afterEach(() => db.close());
const step = (run: string, values: object) => { db.run("INSERT INTO spans VALUES(?,?,?,NULL)", [crypto.randomUUID(), run, JSON.stringify(values)]); };
const live = (run: string, values: object) => { db.run("INSERT INTO live_events VALUES(?,?)", [run, JSON.stringify(values)]); };
const names = (run: string) => ownNames(db, run, "turn", "talk");

test("a step of another turn does not break the look at the next run", () => {
  for (let index = 0; index < 5; index++) { step("bad", { "runphantom.replay.run_id": `other-${index}` }); step("good", { "runphantom.replay.run_id": "turn", index }); }
  for (let round = 0; round < 3; round++) { expect(names("bad")).toBeNull(); expect(names("good")).toEqual({}); }
});

test.each([["replayRunId", "turn"], ["convoId", "talk"]])("a live message that names another %s does not break the look at the next run", (key, own) => {
  for (let index = 0; index < 5; index++) { live("bad", { [key]: `other-${index}` }); live("good", { [key]: own, index }); }
  for (let round = 0; round < 3; round++) { expect(names("bad")).toBeNull(); expect(names("good")).toEqual({}); }
});

test("a step of another call does not break the look at the next run", () => {
  for (let index = 0; index < 5; index++) { step("bad", { "runphantom.replay.run_id": `other-${index}` }); step("good", { "runphantom.replay.run_id": "call", index }); }
  for (let round = 0; round < 3; round++) { expect(namesAnotherCall(db, "bad", "call")).toBe(true); expect(namesAnotherCall(db, "good", "call")).toBe(false); }
});
