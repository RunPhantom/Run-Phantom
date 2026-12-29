import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService } from "../src/evaluations/service";
import { insertExperiment } from "../src/evaluations/store";
import { batch, lettered } from "./helpers/evaluation-w3-c";
import { skipDiskFlushes } from "./helpers/skip-disk-flushes";

let directory: string, oldDb: string | undefined;
beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-passes-")); oldDb = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db"); skipDiskFlushes(getDrizzleDb().$client);
});
afterAll(() => {
  closeDb(); if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldDb;
  rmSync(directory, { recursive: true, force: true });
});

test("the runs of a batch come in order and with their status, whichever of them is asked about", async () => {
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`, service = createEvaluationService();
  const { datasetId } = service.createDataset({ name: "Support agent" });
  const [first, second, third] = batch("b", ["p", "f", "p"], 2, { datasetId }).map((pass, index) => ({ ...pass, id: id(index + 1) }));
  for (const saved of [third, { ...first, status: "running" as const, completedAt: null, verdict: null }, second, { ...lettered("alone", "p", { datasetId }), id: id(4) }]) insertExperiment(saved, `token-${saved.id}`);
  const server = express().use(createEvaluationRouter(service)).listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  const passes = async (of: string) => { const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/experiments/${of}/passes`); return { status: response.status, body: await response.json() }; };
  try {
    const all = [{ id: id(1), status: "running" }, { id: id(2), status: "completed" }, { id: id(3), status: "completed" }];
    for (const of of [id(1), id(3)]) expect(await passes(of)).toEqual({ status: 200, body: all });
    expect((await passes(id(4))).body).toEqual([{ id: id(4), status: "completed" }]);
    expect((await passes(id(9))).status).toBe(404);
  } finally { service.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
