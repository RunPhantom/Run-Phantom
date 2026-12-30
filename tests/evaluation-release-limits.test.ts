import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { setGate } from "../src/evaluations/baselines";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import { decimalSum } from "../src/evaluations/decimal";
import type { GatePolicy, Rule } from "../src/evaluations/protocol";

let directory: string, previous: string | undefined, service: EvaluationService, server: Server, url: string;
beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-release-limits-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evaluations.db"); getDrizzleDb();
  service = createEvaluationService();
  const app = express(); app.use(express.json()); app.use("/api/evaluations", createEvaluationRouter(service));
  server = createServer(app); server.listen(0, "127.0.0.1"); await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
beforeEach(() => clearAll());
afterAll(async () => {
  service.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
  rmSync(directory, { recursive: true, force: true });
});

interface Capture { output?: string; durationMs?: number; /** A call with null reports no cost, so its list price counts. */ costs?: Array<number | null> }
let captured = 0;
function capture({ output = "Answer", durationMs = 1000, costs = [] }: Capture): string {
  const id = `run-${++captured}`, db = getDrizzleDb().$client;
  db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,10)").run(id, id);
  const span = db.query(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,input_tokens,output_tokens,attributes,model,provider)
    VALUES(?,?,?,?,?,'OK',?,?,?,?,?,?,?,'gpt-5.4-nano','openai')`);
  span.run(id, "root", null, "agent", "AGENT_ROOT", "Question", output, 0, durationMs, null, null, "{}");
  costs.forEach((cost, index) => span.run(id, `call-${index}`, "root", "model", "LLM_GENERATION", "Question", output, index, index + 1, 2, 3,
    JSON.stringify(cost === null ? {} : { "gen_ai.usage.cost_usd": cost })));
  return id;
}
/** One experiment per side, with one case per captured run. */
async function experiments(sides: Capture[][], rules: Rule[] = [{ kind: "output", operation: "equals", value: "Answer" }], gate?: GatePolicy): Promise<string[]> {
  const created = service.createDataset({ name: "Release" });
  const revision = service.updateDataset(created.datasetId, { expectedVersion: 1, cases: sides[0].map((_, index) => ({ name: `Case ${index + 1}`, input: "Question", rules })) });
  if (gate) setGate(created.datasetId, gate);
  const ids: string[] = [];
  for (const [index, side] of sides.entries()) {
    const { id } = service.start({ datasetId: revision.datasetId, name: `Side ${index + 1}`,
      assignments: revision.cases.map((item, at) => ({ caseId: item.id, runId: capture(side[at]) })) });
    for (let i = 0; service.getExperiment(id).status !== "completed"; i++) {
      if (i > 400) throw new Error("Timed out waiting for the experiment");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    ids.push(id);
  }
  return ids;
}
async function gate(baseline: string, candidate: string, ...args: string[]) {
  const child = Bun.spawn(["bun", "scripts/check-evaluation.ts", "--experiment", candidate, "--baseline", baseline, "--url", url, ...args],
    { cwd: path.join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test("a cost increase equal to the limit passes and any larger increase fails", async () => {
  const [baseline, atLimit, over] = await experiments([[{ costs: [0.015] }], [{ costs: [0.017] }], [{ costs: [0.017000000000000005] }]]);
  expect(service.compare(baseline, atLimit).cases[0].deltas.costUsd).toBe(0.002);
  const args = ["--format", "markdown", "--max-cost-increase-usd", "0.002"];
  const passed = await gate(baseline, atLimit, ...args);
  expect(passed.code, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).toContain("| Cost (USD) | 1/1 | +0.002 | +0.002 | 0.002 | Pass |");
  const failed = await gate(baseline, over, ...args);
  expect(failed.code, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).toContain("+0.002000000000000005 | 0.002 | Fail |");
});

test("the same generation costs in another span order are not an increase", async () => {
  const [baseline, reordered, over] = await experiments([[{ costs: [0.3, 0.2, 0.1] }], [{ costs: [0.1, 0.2, 0.3] }], [{ costs: [0.1, 0.2, 0.3, 1e-15] }]],
    [{ kind: "budget", metric: "costUsd", max: 0.6 }]);
  expect(service.getExperiment(reordered).results[0].snapshot.metrics.costUsd).toBe(0.6);
  expect(service.getExperiment(reordered).verdict).toBe("pass");
  expect(service.getExperiment(over).verdict).toBe("fail");
  const passed = await gate(baseline, reordered, "--max-cost-increase-usd", "0");
  expect(passed.code, passed.stdout + passed.stderr).toBe(0);
  const failed = await gate(baseline, over, "--format", "markdown", "--max-cost-increase-usd", "0");
  expect(failed.code).toBe(1);
  expect(failed.stdout).toContain("+1e-15 | 0 | Fail |");
});

const TWO_WAYS = "The cost of 1 case is measured in two ways: one side reports it, and the other needs list prices. Such a cost can change although the agent did the same.";
test("every report says so when only one side needs list prices", async () => {
  const [reported, listed, again] = await experiments([[{ costs: [1e-6] }, { costs: [1e-6] }], [{ costs: [null] }, { costs: [1e-6] }], [{ costs: [null] }, { costs: [1e-6] }]]);
  const limit = ["--max-cost-increase-usd", "0.0000001"], report = async (format: string, baseline = reported, candidate = listed) => (await gate(baseline, candidate, "--format", format, ...limit)).stdout;
  expect(await report("markdown")).toContain(TWO_WAYS);
  const junit = await report("junit");
  expect(junit).toContain(`<property name="costNote" value="${TWO_WAYS}"/>`);
  expect(junit.split("Experiment quality gate")[1]).toContain(TWO_WAYS);
  const estimated = (text: string) => JSON.parse(text).comparison.metrics.map((row: { deltas: object }) => "costEstimated" in row.deltas ? row.deltas.costEstimated : null);
  expect(estimated(await report("json"))).toEqual(["candidate", null]);
  expect(estimated(await report("json", listed, reported))).toEqual(["baseline", null]);
  expect(estimated(await report("json", listed, again))).toEqual(["both", null]);
  for (const format of ["markdown", "junit"]) expect(await report(format, listed, again)).not.toContain("measured in two ways");
});

test("a report that was decided from evidence says so too", async () => {
  const [reported, listed] = await experiments([[{ costs: [1e-6] }], [{ costs: [null] }]], undefined, { minPassRate: 0.5, mustPassTags: [] });
  const [markdown, junit, json] = await Promise.all(["markdown", "junit", "json"].map(async format => (await gate(reported, listed, "--format", format, "--max-cost-increase-usd", "0.0000001")).stdout));
  expect(markdown).toContain("| Cost rises by at most 1e-7 USD per case | Not met | 1 |");
  expect(markdown).toContain(TWO_WAYS);
  expect(junit.split("Experiment quality gate")[1]).toContain(TWO_WAYS);
  expect(JSON.parse(json).evidence.cases[0].deltas.costEstimated).toBe("candidate");
});

test("JUnit reports a failed limit beside a failing case", async () => {
  const [baseline, candidate] = await experiments([[{}, {}], [{ output: "Wrong" }, { durationMs: 9000 }]]);
  const args = ["--format", "junit", "--max-duration-increase-ms", "250"];
  const limited = await gate(baseline, candidate, ...args);
  expect(limited.code, limited.stderr).toBe(1);
  expect(limited.stdout).toContain('tests="3" failures="1" errors="1"');
  const entry = limited.stdout.split("Experiment quality gate")[1];
  expect(entry).toContain("Duration (ms) exceeded the per-case increase limit of 250.");
  expect(entry).toContain("1 regression(s) against the baseline.");
  expect(entry).not.toContain("case(s) failed");
  const unmeasured = await gate(baseline, candidate, "--format", "junit", "--max-cost-increase-usd", "1");
  expect(unmeasured.code).toBe(1);
  expect(unmeasured.stdout).toContain("Cost (USD) lacks complete paired measurements.");
});

test("the service and every report format refuse an experiment as its own baseline", async () => {
  const [id] = await experiments([[{}]]);
  expect(() => service.compare(id, id)).toThrow("Choose two different experiments to compare");
  for (const route of [`compare?baseline=${id}&candidate=${id}`, ...["json", "junit", "markdown"].map(format => `experiments/${id}/report?format=${format}&baseline=${id}`)]) {
    const response = await fetch(`${url}/api/evaluations/${route}`);
    expect(response.status, route).toBe(409);
    expect(await response.json()).toEqual({ error: "Choose two different experiments to compare" });
  }
});

test("decimal sums ignore order and keep differences too small for a tolerance", () => {
  expect(decimalSum([0.1, 0.2, 0.3])).toBe(0.6);
  expect(decimalSum([0.3, 0.2, 0.1])).toBe(0.6);
  expect(decimalSum([0.6, -0.6])).toBe(0);
  expect(decimalSum([1e21, 1.5e-7, -1e21])).toBe(1.5e-7);
  expect(decimalSum([Number.MIN_VALUE, 0])).toBe(Number.MIN_VALUE);
  expect(decimalSum([0.002, 1e-18, -0.002])).toBe(1e-18);
  expect(decimalSum([])).toBe(0);
});
