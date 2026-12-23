import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { adoptDatasetKeys, syncFile } from "../src/evaluations/dataset-file-store";
import { createEvaluationRouter } from "../src/evaluations/router";
import { createEvaluationService, type EvaluationService } from "../src/evaluations/service";
import type { DatasetFileV2, DatasetRevision, SyncResult } from "../src/evaluations/protocol";
import { datasetSettings, getRevision } from "../src/evaluations/store";
import { contains, datasetFile, fileCase } from "./helpers/evaluation-w3-d";

let directory: string, previous: string | undefined, service: EvaluationService, app: express.Express;
beforeAll(() => { directory = mkdtempSync(path.join(tmpdir(), "rp-dataset-routes-")); previous = process.env.RUNPHANTOM_DB_PATH; closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "test.db"); });
beforeEach(() => {
  clearAll(); service = createEvaluationService(); app = express(); app.use(express.json({ limit: "2mb" }));
  app.use("/e", createEvaluationRouter(service, undefined, { mount(router) {
    router.post("/datasets/sync", (req, res, next) => { try { res.json(syncFile(service, req.body)); } catch (error) { next(error); } });
    router.post("/datasets/:id/adopt-keys", (req, res, next) => { try { res.status(201).json(adoptDatasetKeys(service, req.params.id, req.body)); } catch (error) { next(error); } });
  } }));
});
afterEach(() => service.close());
afterAll(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });

const post = async <T>(url: string, body: object, status: number) => (await request(app).post("/e" + url).send(body).expect(status)).body as T;
const sync = (dataset: DatasetFileV2, more: object = {}, status = 200) => post<SyncResult & { error?: string }>("/datasets/sync", { dataset, ...more }, status);
const exported = async (id: string, status = 200) => (await request(app).get(`/e/datasets/${id}/export?format=v2`).expect(status)).body as DatasetFileV2 & { error?: string };

test("a file comes back exactly as it went in, with its keys, answers and gate", async () => {
  const file = datasetFile([fileCase("a", { expectedAnswer: "Paid", tags: ["money"] }), fileCase("b", { input: undefined })], { gate: { minPassRate: 0.5, mustPassTags: ["money"] } });
  delete file.cases[1].input;
  const { datasetId } = await post<DatasetRevision>("/datasets/import", file, 201);
  expect(await exported(datasetId)).toEqual(file);
  expect(await sync(file)).toMatchObject({ datasetId, fromVersion: 1, toVersion: null, unchanged: 2, gateChanged: false });
  expect((await post<{ error: string }>("/datasets/import", file, 409)).error).toContain("already uses this key");
  // v1 has no place for an answer, so it is refused instead of losing it.
  expect((await request(app).get(`/e/datasets/${datasetId}/export`).expect(409)).body.error).toContain("v2");
});
test("a sync writes only on request, keeps case IDs and names every removed case", async () => {
  const file = datasetFile([fileCase("a"), fileCase("b"), fileCase("c")]);
  expect(await sync(file)).toMatchObject({ datasetId: null, applied: false, added: ["a", "b", "c"] });
  expect((await request(app).get("/e/datasets")).body).toEqual([]);
  const { datasetId } = await sync(file, { apply: true }), first = getRevision(datasetId!);
  const next = { ...file, gate: { minPassRate: 1, mustPassTags: ["x"] }, cases: [fileCase("a", { name: "Renamed" }), fileCase("c"), fileCase("d")] };
  expect(await sync(next)).toMatchObject({ applied: false, added: ["d"], changed: ["a"], removed: ["b"], gateChanged: true });
  expect(getRevision(datasetId!).version).toBe(1);
  expect(await sync(next, { apply: true, expectedVersion: 1 })).toMatchObject({ applied: true, fromVersion: 1, toVersion: 2 });
  const second = getRevision(datasetId!);
  expect(second.cases.map(item => item.id).slice(0, 2)).toEqual([first.cases[0].id, first.cases[2].id]);
  expect(datasetSettings(datasetId!).gate).toEqual(next.gate);
  // Someone saved in between, so what was reviewed is no longer what would be replaced.
  await sync(file, { apply: true, expectedVersion: 1 }, 409);
  expect(getRevision(datasetId!)).toEqual(second);
  expect(await sync(next, { apply: true })).toMatchObject({ applied: true, toVersion: 2, unchanged: 3 });
});
test("a sync that fails halfway changes neither the cases nor the gate", async () => {
  const file = datasetFile([fileCase("a")]), { datasetId } = await sync(file, { apply: true });
  getDrizzleDb().$client.exec("CREATE TRIGGER fixture_gate BEFORE UPDATE OF gate ON evaluation_datasets BEGIN SELECT RAISE(ABORT,'fixture'); END");
  try { await sync({ ...file, gate: { minPassRate: 0, mustPassTags: [] }, cases: [fileCase("a", { rules: [contains("other")] })] }, { apply: true }, 500); }
  finally { getDrizzleDb().$client.exec("DROP TRIGGER fixture_gate"); }
  expect(getRevision(datasetId!).version).toBe(1);
  expect(datasetSettings(datasetId!).gate).toBeNull();
});
test("a dataset made in the browser gets its keys once, and then follows a file", async () => {
  const { datasetId } = service.createDataset({ name: "Refunds" });
  service.updateDataset(datasetId, { expectedVersion: 1, cases: [{ name: "Refund twice", input: "x", rules: [contains("done")] }, { name: "Refund twice", input: "y", rules: [contains("done")] }] });
  expect((await exported(datasetId, 409)).error).toContain("no stable keys");
  await sync(datasetFile([fileCase("a")], { key: "other" }), { apply: true });
  await post(`/datasets/${datasetId}/adopt-keys`, { key: "other", expectedVersion: 2 }, 409);
  await post(`/datasets/${datasetId}/adopt-keys`, { key: "refunds", expectedVersion: 1 }, 409);
  expect(datasetSettings(datasetId).key).toBeNull();
  const ids = getRevision(datasetId).cases.map(item => item.id), adopted = await post<DatasetRevision>(`/datasets/${datasetId}/adopt-keys`, { key: "refunds", expectedVersion: 2 }, 201);
  expect(adopted.cases.map(({ id, key }) => [id, key])).toEqual([[ids[0], "refund-twice"], [ids[1], "refund-twice-2"]]);
  const file = await exported(datasetId);
  expect(await sync(file, { apply: true })).toMatchObject({ datasetId, toVersion: 3, unchanged: 2 });
  await post(`/datasets/${datasetId}/adopt-keys`, { key: "again", expectedVersion: 3 }, 409);
});
