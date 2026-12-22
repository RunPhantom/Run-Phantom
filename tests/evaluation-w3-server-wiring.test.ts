import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb } from "../src/db";
import * as extensions from "../src/evaluations/extensions";
import type { EvaluationExtension, ExtensionContext } from "../src/evaluations/extensions/types";
import { createServer } from "../src/server";

const { createEvaluationExtensions } = extensions;
let directory: string, previous: string | undefined, server: Server, base: string, events: string[], context: ExtensionContext, spy: { mockRestore(): void };
beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-w3-wiring-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "workspace.db"); events = [];
  const lane: EvaluationExtension = {
    mount(router) { router.get("/ordinary-lane", (_req, res) => { res.json({ ok: true }); }); },
    mountGuarded(mount) { mount("/executions/batches", 1000, ({ router, route }) => { router.get("/", route(() => ({ guarded: true }))); }); },
    runsUpdated(ids) { events.push(`runs ${ids.join()}`); },
    async beginClear() { events.push("clear begins"); await Bun.sleep(20); events.push(`drained with ${(context.database.query("SELECT count(*) n FROM runs").get() as { n: number }).n} runs`); },
    finishClear() { events.push(`clear ends with ${(context.database.query("SELECT count(*) n FROM runs").get() as { n: number }).n} runs`); },
    async close() { events.push("closed"); },
  };
  spy = spyOn(extensions, "createEvaluationExtensions").mockImplementation(value => { context = value; return createEvaluationExtensions(value, [() => lane]); });
  ({ server } = await createServer(0)); server.listen(0, "127.0.0.1"); await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  spy.mockRestore(); if (server.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous;
  rmSync(directory, { recursive: true, force: true });
});

test("a lane hears about new spans, takes part in a clear and closes with the daemon", async () => {
  const traceId = "ab".repeat(16), time = String(BigInt(Date.now()) * 1_000_000n);
  const ingest = await fetch(`${base}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{
    traceId, spanId: "cd".repeat(8), name: "step", startTimeUnixNano: time, endTimeUnixNano: time, status: { code: 1 }, attributes: [{ key: "ai.operationId", value: { stringValue: "ai.generateText" } }] }] }] }] }) });
  expect(ingest.status).toBe(200);
  expect(events).toEqual([`runs ${traceId}`]);
  events.length = 0;
  expect((await fetch(`${base}/api/clear`, { method: "POST" })).status).toBe(200);
  expect(events).toEqual(["clear begins", "drained with 1 runs", "clear ends with 0 runs"]);
  events.length = 0;
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  for (let i = 0; i < 100 && !events.length; i++) await Bun.sleep(10);
  expect(events).toEqual(["closed"]);
}, 20_000);
test("a guarded lane route wins over the execution of the same name and refuses a foreign page", async () => {
  expect(await (await fetch(`${base}/api/evaluations/executions/batches`)).json()).toEqual({ guarded: true });
  expect((await fetch(`${base}/api/evaluations/executions/batches`, { headers: { Origin: "https://attacker.example" } })).status).toBe(403);
  expect(await (await fetch(`${base}/api/evaluations/ordinary-lane`)).json()).toEqual({ ok: true });
});
