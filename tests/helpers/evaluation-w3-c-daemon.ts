import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import { clearAll, closeDb, getDrizzleDb } from "../../src/db";
import { createEvaluationExtensions } from "../../src/evaluations/extensions";
import { createCExtension } from "../../src/evaluations/extensions/c";
import type { ExtensionContext } from "../../src/evaluations/extensions/types";
import type { DatasetCaseDraft, DatasetRevision, Experiment, RegradeRequest, Rule } from "../../src/evaluations/protocol";
import { createEvaluationRouter } from "../../src/evaluations/router";
import { createEvaluationService, type EvaluationService, type EvaluationServiceOptions } from "../../src/evaluations/service";

const root = path.resolve(import.meta.dir, "../..");
export const says = (value: string): Rule => ({ kind: "output", operation: "contains", value });
export const never = (name: string): Rule => ({ kind: "tools", operation: "forbidden", names: [name] });
export const judge: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Polite", threshold: .5 };
export const sql = () => getDrizzleDb().$client;

/** One daemon with the routes of this lane, on its own database. Runs answer `Question` unless a test says otherwise. */
export function daemon(options: EvaluationServiceOptions = {}) {
  let directory: string, previous: string | undefined, server: Server;
  const here = { service: undefined as unknown as EvaluationService, base: "", extensions: undefined as unknown as ReturnType<typeof createEvaluationExtensions> };
  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), "rp-w3-c-")); previous = process.env.RUNPHANTOM_DB_PATH;
    closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evaluations.db"); getDrizzleDb();
  });
  beforeEach(async () => {
    clearAll(); here.service = createEvaluationService(options);
    here.extensions = createEvaluationExtensions({ evaluations: here.service } as ExtensionContext, [createCExtension]);
    const app = express(); app.use(express.json({ limit: "2mb" })); app.use("/api/evaluations", createEvaluationRouter(here.service, undefined, here.extensions));
    server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    here.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => { here.service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  afterAll(() => {
    closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  async function finished(id: string): Promise<Experiment> {
    for (let i = 0; i < 9000; i++) { const value = here.service.getExperiment(id); if (value.status === "completed" || value.status === "cancelled") return value; await Bun.sleep(4); }
    throw new Error("The experiment did not finish");
  }
  async function api(pathname: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(`${here.base}/api/evaluations${pathname}`, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as any };
  }
  return Object.assign(here, {
    api, finished,
    run: (id: string, output = "Answer", { input = "Question", tools = [] as string[], tokens = 10 } = {}) => {
      sql().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,10)").run(id, id);
      const add = sql().query(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,input_tokens,output_tokens,attributes) VALUES(?,?,?,?,?,'OK',?,?,?,?,?,?,'{}')`);
      add.run(id, "root", null, "agent", "AGENT_ROOT", input, output, 1, 100, tokens, 0);
      add.run(id, "model", "root", "generate", "LLM_GENERATION", input, output, 90, 99, tokens, 0);
      tools.forEach((name, index) => add.run(id, `tool-${index}`, "root", name, "TOOL_CALL", "{}", "{}", 2 + index * 2, 3 + index * 2, null, null));
    },
    dataset: (cases: Array<Partial<DatasetCaseDraft>>): DatasetRevision => {
      const { datasetId } = here.service.createDataset({ name: "Support agent" });
      return here.service.updateDataset(datasetId, { expectedVersion: 1, cases: cases.map((item, index) => ({ name: `Case ${index + 1}`, input: "Question", rules: [says("Answer")], ...item })) });
    },
    edit: (revision: DatasetRevision, change: (cases: DatasetCaseDraft[]) => DatasetCaseDraft[]): DatasetRevision => {
      const drafts = revision.cases.map(({ id, name, input, tags, rules }) => ({ id, name, input: input!, tags, rules }));
      return here.service.updateDataset(revision.datasetId, { expectedVersion: revision.version, cases: change(drafts) });
    },
    /** One run for every case, in order. */
    grade: async (revision: DatasetRevision, runs: string[], name = "Experiment", extra: object = {}): Promise<Experiment> => {
      return finished(here.service.start({ datasetId: revision.datasetId, version: revision.version, name, assignments: revision.cases.flatMap((item, index) => runs[index] ? [{ caseId: item.id, runId: runs[index] }] : []), ...extra }).id);
    },
    regrade: async (id: string, version: number, extra: Partial<RegradeRequest> = {}): Promise<Experiment> => {
      const reply = await api(`/experiments/${id}/regrade`, { name: "Regraded", version, mode: "rules", ...extra });
      if (reply.status !== 202) throw new Error(`${reply.status} ${JSON.stringify(reply.body)}`);
      return finished(reply.body.id);
    },
    approve: (experiment: Experiment, extra: object = {}) => api(`/datasets/${experiment.datasetId}/baselines`, { version: experiment.datasetVersion, experimentId: experiment.id, ...extra }),
    command: async (id: string, ...args: string[]) => {
      const child = Bun.spawn([process.execPath, "--no-env-file", path.join(root, "scripts/check-evaluation.ts"), "--experiment", id, "--url", here.base, ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, stdout, stderr };
    },
  });
}
/** Marks a saved experiment as one from before tool steps were reconciled on capture, or from before anyone looked for a model call. */
export function markUnreconciled(id: string, missing: "toolInventory" | "agentCalls" | "ending" = "toolInventory"): void {
  const row = sql().query("SELECT data FROM evaluation_experiments WHERE id=?").get(id) as { data: string }, experiment = JSON.parse(row.data) as Experiment;
  for (const { snapshot } of experiment.results) delete snapshot[missing];
  sql().query("UPDATE evaluation_experiments SET data=? WHERE id=?").run(JSON.stringify(experiment), id);
}
