import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDbPath, getDrizzleDb } from "../src/db";
import { loadSnapshot } from "../src/evaluations/loader";
import { evaluateRule } from "../src/evaluations/rules";
import { clearRunFactsCache, readRunWindow } from "../src/stats/run-facts";

let directory: string;
const oldDb = process.env.RUNPHANTOM_DB_PATH;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-cost-table-"));
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "cost.db");
  getDrizzleDb();
});
beforeEach(() => { clearAll(); clearRunFactsCache(); });
afterAll(() => {
  closeDb();
  if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldDb;
  rmSync(directory, { recursive: true, force: true });
});

const db = () => getDrizzleDb().$client;
interface Call { id: string; parent?: string; attributes?: Record<string, unknown>; model?: string; tokens?: [number, number]; type?: string; start?: number; end?: number }
function measure(calls: Call[], root = true) {
  db().run("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('run','Agent',1,1)");
  const insert = db().query(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,duration_ms,model,provider,input_tokens,output_tokens,attributes)
    VALUES('run',?,?,?,?,'OK','Hello','Hi',?,?,10,?,?,?,?,?)`);
  if (root) insert.run("root", null, "agent", "AGENT_ROOT", 0, 100, null, null, null, null, "{}");
  for (const { id, parent = "root", attributes = {}, model = "gpt-5.4-nano", tokens = [9310, 760], type = "LLM_GENERATION", start = 10, end = 20 } of calls) {
    const isCall = type === "LLM_GENERATION";
    insert.run(id, parent, id, type, start, end, isCall ? model : null, isCall ? "openai" : null, isCall ? tokens[0] : null, isCall ? tokens[1] : null, JSON.stringify(attributes));
  }
  const table = readRunWindow(db(), getDbPath(), "1 = 1", [])[0].facts, snapshot = loadSnapshot("run");
  return { table: { costUsd: table.costUsd, estimated: table.costSource === "estimated" }, snapshot, experiment: { costUsd: snapshot.metrics.costUsd, estimated: snapshot.metrics.costEstimated === true },
    verdict: evaluateRule({ kind: "budget", metric: "costUsd", max: 0.004 }, snapshot).status };
}
const long = "p".repeat(70_000), sdk = (operation: string) => ({ "ai.operationId": operation });
const outer = (operation: string, attributes = {}): Call => ({ id: "outer", start: 5, end: 30, attributes: { ...sdk(operation), ...attributes } });
const PRICE = 0.002812;

describe("an experiment and the runs table show the same cost", () => {
  const known: Array<[name: string, cost: number, estimated: boolean, calls: Call[]]> = [
    ["a single call", PRICE, true, [{ id: "a" }]],
    ["generateText and its step", PRICE, true, [outer("ai.generateText"), { id: "step", parent: "outer", attributes: sdk("ai.generateText.doGenerate") }]],
    ["streamText and its step", PRICE, true, [outer("ai.streamText"), { id: "step", parent: "outer", attributes: sdk("ai.streamText.doStream") }]],
    ["a sum that reports a cost", 0.0031, false, [outer("ai.generateText", { "gen_ai.usage.cost_usd": 0.0031 }), { id: "step", parent: "outer", attributes: sdk("ai.generateText.doGenerate") }]],
    ["a call inside another call", PRICE, true, [{ id: "a", end: 40 }, { id: "b", parent: "a" }]],
    ["a sub-agent below a tool of a step", 2 * PRICE, true, [outer("ai.generateText"), { id: "step", parent: "outer", attributes: sdk("ai.generateText.doGenerate") }, { id: "tool", parent: "step", type: "TOOL_CALL" }, { id: "sub", parent: "tool" }]],
    ["a long prompt", PRICE, true, [{ id: "a", attributes: { "gen_ai.input.messages": long } }]],
    ["a long prompt and a reported cost", 0.0031, false, [{ id: "a", attributes: { "gen_ai.input.messages": long, "gen_ai.usage.cost_usd": 0.0031 } }]],
    ["a reported cost with many digits", 0.0017000000000000003, false, [{ id: "a", attributes: { "gen_ai.usage.cost_usd": 0.0017000000000000003 } }]],
    ["the same cost under two names", 0.0031, false, [{ id: "a", attributes: { "gen_ai.usage.cost_usd": 0.0031, "llm.usage.cost": 0.0031 } }]],
  ];
  for (const [name, cost, estimated, calls] of known) test(name, () => {
    const { table, experiment, verdict } = measure(calls);
    expect(table.costUsd).toBeCloseTo(cost, 12);
    expect({ ...experiment, verdict }).toEqual({ costUsd: cost, estimated, verdict: cost <= 0.004 ? "pass" : "fail" });
    expect(table.estimated).toBe(estimated);
  });

  const unknown: Array<[name: string, calls: Call[]]> = [
    ["two reported costs that differ", [{ id: "a", attributes: { "gen_ai.usage.cost_usd": 0.0001, "llm.usage.cost": 5 } }]],
    ["a cost in another currency", [{ id: "a", attributes: { "gen_ai.usage.cost_usd": 0.0001, "runphantom.cost.currency": "EUR" } }]],
    ["a long prompt and two costs that differ", [{ id: "a", attributes: { "gen_ai.input.messages": long, "gen_ai.usage.cost_usd": 0.0001, "llm.usage.cost": 5 } }]],
    ["a call whose parent step is missing", [{ id: "a", parent: "lost" }]],
    ["a call with a reported cost whose parent step is missing", [{ id: "a", parent: "lost", attributes: { "gen_ai.usage.cost_usd": 0.0001 } }]],
    ["no model call", []],
  ];
  for (const [name, calls] of unknown) test(name, () => {
    const { table, experiment, verdict } = measure(calls);
    expect(table.costUsd).toBeNull();
    expect({ ...experiment, verdict }).toEqual({ costUsd: null, estimated: false, verdict: "inconclusive" });
  });

  test("a run whose outermost step has not arrived", () => {
    const { table, experiment } = measure([{ id: "a", parent: "lost" }], false);
    expect(experiment).toEqual({ costUsd: PRICE, estimated: true });
    expect(table).toEqual({ costUsd: expect.closeTo(PRICE, 12), estimated: true });
  });

  test("the cost of a model is that of its counted calls", () => {
    const { snapshot } = measure([outer("ai.generateText"), { id: "step", parent: "outer", attributes: sdk("ai.generateText.doGenerate") }, { id: "own", model: "my-own-model" }]);
    expect(snapshot.models.map(({ model, costUsd }) => [model, costUsd])).toEqual([["gpt-5.4-nano", PRICE], ["my-own-model", null]]);
  });
});
