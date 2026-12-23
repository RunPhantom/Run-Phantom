import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { createServer } from "../src/server";
import { clearRunFactsCache } from "../src/stats/run-facts";

const RUNS = 3_000;
let directory: string, previousDbPath: string | undefined, base: string, close: () => Promise<void>;
const db = () => getDrizzleDb().$client;

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-large-history-http-"));
  previousDbPath = process.env.RUNPHANTOM_DB_PATH;
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runphantom.db");
  const daemon = await createServer(0);
  close = daemon.close;
  await new Promise<void>(resolve => daemon.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(daemon.server.address() as { port: number }).port}`;
  db().transaction(() => {
    const run = db().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'agent',?,?)");
    const span = db().query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,start_time_ms,end_time_ms) VALUES(?,?,'agent',?,'OK','question',?,?)");
    const now = Date.now();
    for (let index = 0; index < RUNS; index++) {
      const at = now - index * 1_000;
      run.run(`run-${index}`, at, at);
      span.run(`run-${index}`, "root", "AGENT_ROOT", at, at);
      span.run(`run-${index}`, "llm", "LLM_GENERATION", at, at);
    }
  })();
  const view = await fetch(`${base}/api/saved-views`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ name: "Failed", filters: { status: ["failed"] } }) });
  expect(await view.text()).toContain("Failed");
}, 60_000);
beforeEach(() => { clearRunFactsCache(); });
afterAll(async () => {
  await close();
  if (previousDbPath === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previousDbPath;
  rmSync(directory, { recursive: true, force: true });
});

/** Calls `first` when the first runs of the history are read, and counts all that are. */
function watchReads(first: () => void): { read: () => number; stop: () => void } {
  const client = db(), query = client.query.bind(client);
  let read = 0;
  const spy = spyOn(client, "query").mockImplementation(((sql: string) => {
    const statement = query(sql);
    if (!/FROM spans WHERE run_id IN/.test(sql)) return statement;
    return { all: (...ids: string[]) => { if (!read) first(); read += ids.length; return statement.all(...ids); } };
  }) as typeof client.query);
  return { read: () => read, stop: () => spy.mockRestore() };
}

test.each(["/api/runs/facets", "/api/runs?limit=10&status=failed", "/api/overview?window=30d", "/api/saved-views"])("%s of a history that was not read yet lets other requests in", async resource => {
  const order: string[] = [];
  let health: Promise<unknown> | undefined;
  const reads = watchReads(() => { health = fetch(`${base}/health`).then(() => order.push("health")); });
  try {
    const response = await fetch(`${base}${resource}`);
    expect(response.status).toBe(200);
    await response.text();
    order.push("history");
    await health;
    expect(reads.read()).toBe(RUNS);
    expect(order).toEqual(["health", "history"]);
  } finally { reads.stop(); }
}, 60_000);

test("reading stops when nobody waits for the answer, and the next request is complete", async () => {
  const leave = new AbortController();
  const reads = watchReads(() => leave.abort());
  try {
    expect(await fetch(`${base}/api/runs/facets`, { signal: leave.signal }).then(() => "answered", () => "left")).toBe("left");
    for (let before = -1; before !== reads.read();) { before = reads.read(); await Bun.sleep(250); }
    expect(reads.read()).toBeLessThan(RUNS);
    expect(await (await fetch(`${base}/api/runs/facets`)).json()).toMatchObject({ agents: ["agent"] });
    expect(reads.read()).toBe(RUNS);
  } finally { reads.stop(); }
}, 60_000);
