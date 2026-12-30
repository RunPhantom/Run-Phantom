import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { COST_LIMIT_REACHED } from "../src/evaluations/judge-consent";
import type { Rule, RuleResult } from "../src/evaluations/protocol";
import { createEvaluationService, type EvaluationService, type Judge } from "../src/evaluations/service";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";

let directory: string, oldDb: string | undefined;
const services: EvaluationService[] = [], pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-parallel-")); oldDb = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db"); skipDiskFlushes(getDrizzleDb().$client);
});
beforeEach(() => clearAll());
afterEach(() => { for (const service of services.splice(0)) service.close(); });
afterAll(() => {
  closeDb(); if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldDb;
  rmSync(directory, { recursive: true, force: true });
});

const answer = (extra: Partial<RuleResult> = {}): RuleResult => ({ status: "pass", source: "llm", evaluatorVersion: "rubric:3", score: 1, reason: "Met.", actual: 1, expected: 1, spanIds: [], redacted: false, truncated: false, ...extra });
/** One experiment with one judge check for each case. The judge learns the case from its input. */
function startWith(judge: Judge, cases: number, provider: "openai" | "local" = "openai") {
  const service = createEvaluationService({ hooks: { consent: () => judge } }); services.push(service);
  const db = getDrizzleDb().$client, rule: Rule = { kind: "rubric", provider, model: "test-model", rubric: "Requirements", threshold: 1, requirements: [{ id: "r1", text: "Answers" }] };
  for (let i = 0; i < cases; i++) {
    db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,10)").run(`run-${i}`, `run-${i}`);
    db.query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES(?,'root','agent','AGENT_ROOT','OK',?,'Answer',1,10,'{}')").run(`run-${i}`, String(i));
  }
  const created = service.createDataset({ name: "Judged" });
  const revision = service.updateDataset(created.datasetId, { expectedVersion: 1, cases: Array.from({ length: cases }, (_, i) => ({ name: `Case ${i}`, input: String(i), rules: [rule] })) });
  const { id } = service.start({ datasetId: revision.datasetId, name: "Candidate", judgeConsent: { maxCalls: 100, maxCostUsd: 1 }, assignments: revision.cases.map((item, i) => ({ caseId: item.id, runId: `run-${i}` })) });
  return { service, id };
}
async function finished(service: EvaluationService, id: string) {
  for (let i = 0; i < 400; i++) { const found = service.getExperiment(id); if (found.status === "completed") return found; await pause(5); }
  throw new Error("The experiment did not finish");
}

for (const [provider, most] of [["openai", 4], ["local", 1]] as const) test(`${provider} judges answer at most ${most} at a time, and every answer reaches its own case`, async () => {
  let now = 0, peak = 0;
  const { service, id } = startWith(async (_rule, _snapshot, input, options) => {
    options?.onSend?.(); peak = Math.max(peak, ++now); await pause(3 + (7 * Number(input)) % 11); now--;
    return answer({ sent: true, reason: `Answer to ${input}`, status: Number(input) % 3 ? "pass" : "fail" });
  }, 12, provider);
  const { results, summary, verdict } = await finished(service, id);
  expect(peak).toBe(most);
  expect(results.map(result => result.checks[0].reason)).toEqual(results.map(result => `Answer to ${result.case.input}`));
  expect([summary.pass, summary.fail, summary.inconclusive, verdict]).toEqual([8, 4, 0, "fail"]);
});

test("a limit that only looks used up is asked again, and one that is used up ends the checks", async () => {
  // Room for two calls at their worst price of 10. A call really costs 1.
  const run = async (limit: number) => {
    let held = 0, spent = 0;
    const { service, id } = startWith(async (_rule, _snapshot, _input, options) => {
      if (spent + held + 10 > limit) return answer({ status: "inconclusive", score: null, reason: COST_LIMIT_REACHED });
      held += 10; options?.onSend?.(); await pause(5); held -= 10; spent++;
      return answer({ sent: true });
    }, 8);
    const { summary } = await finished(service, id);
    return { pass: summary.pass, unknown: summary.inconclusive, spent };
  };
  expect(await run(20)).toEqual({ pass: 8, unknown: 0, spent: 8 });
  clearAll();
  expect(await run(12)).toEqual({ pass: 3, unknown: 5, spent: 3 });
});

test("an answer that came early stays when the experiment is stopped or the program restarts", async () => {
  for (const stop of ["cancel", "restart"] as const) {
    const { service, id } = startWith(async (_rule, _snapshot, input, options) => {
      options?.onSend?.(); if (input !== "2") await new Promise(() => undefined);
      return answer({ sent: true });
    }, 6);
    while (service.getExperiment(id).results[2].checks[0].status !== "pass" || service.getExperiment(id).results[4].checks[0].sent !== true) await pause(5);
    const ended = stop === "cancel" ? service.cancel(id) : (services.push(createEvaluationService()), service.getExperiment(id));
    expect(ended.results.map(result => result.checks[0].status)).toEqual(["inconclusive", "inconclusive", "pass", "inconclusive", "inconclusive", "inconclusive"]);
    // Four requests left and were paid for without an answer. The last one was never sent.
    expect(ended.results.map(result => result.checks[0].sent === true)).toEqual([true, true, true, true, true, false]);
    expect(ended.results[0].checks[0].reason).toContain(stop === "cancel" ? "Cancelled" : "restart");
    for (const each of services.splice(0)) each.close();
    clearAll();
  }
});
