import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { loadSnapshot } from "../src/evaluations/loader";
import { evaluateRule } from "../src/evaluations/rules";
import { loadReviewEvidence } from "../src/evaluations/run-review/evidence";
import { buildTraceModel } from "../app/src/components/run-detail/trace-model";
import type { Span } from "../app/src/utils/types";
import { runMcpServer, type McpServerHandle } from "../src/mcp/index";
import { createServer } from "../src/server";
import { byStartSql, recordedEnd, runDurationMs, stepDurationMs } from "../src/step-time";

describe("the rule", () => {
  test.each([
    ["an end of 0", { start_time_ms: 5, end_time_ms: 0, duration_ms: 0 }, null], ["no end", { start_time_ms: 5, end_time_ms: null, duration_ms: null }, null],
    ["a negative duration from an older version", { start_time_ms: 5, end_time_ms: 0, duration_ms: -5 }, null], ["a stated duration without an end", { start_time_ms: 5, end_time_ms: 0, duration_ms: 40 }, null],
    ["a real step of 0 ms", { start_time_ms: 5, end_time_ms: 5, duration_ms: 0 }, 0], ["a usual step", { start_time_ms: 5, end_time_ms: 25, duration_ms: 20 }, 20],
  ])("%s", (_, step, expected) => expect(stepDurationMs(step)).toBe(expected));

  const step = (parent_span_id: string | null, start_time_ms: number, end_time_ms: number | null) => ({ parent_span_id, start_time_ms, end_time_ms });
  test("a run is as long as its steps, once every outermost step has an end", () => {
    expect(runDurationMs([step(null, 10, 50), step("a", 20, 70)])).toBe(60);
    expect(runDurationMs([step(null, 10, 50), step("a", 20, 0)])).toBe(40);
    expect(runDurationMs([step(null, 10, 10)])).toBe(0);
    for (const steps of [[], [step(null, 10, 0)], [step(null, 10, null), step("a", 20, 70)], [step(null, 10, 50), step(null, 10, 0)], [step("missing", 10, 50)]]) expect(runDurationMs(steps)).toBeNull();
    expect(recordedEnd(step(null, 10, 0))).toBeNull();
  });
});

const saved = { db: process.env.RUNPHANTOM_DB_PATH, secrets: process.env.RUNPHANTOM_SECRET_STORE_PATH };
const START = Date.now() - 3_600_000, OPEN = "a1".repeat(16), PART = "b2".repeat(16), WHOLE = "c3".repeat(16), LEGACY = "d4".repeat(16);
let directory: string, url: string, close: () => Promise<void>, mcp: McpServerHandle, client: Client;

interface Step { at: number; parent?: number; name: string; from: number; to?: number; kind?: string; error?: boolean; output?: string }
const id = (run: string, at: number) => `${run.slice(0, 4)}${String(at).padStart(12, "0")}`;
const nanos = (ms: number) => String(BigInt(Math.round((START + ms) * 1000)) * 1000n);
const span = (run: string, { at, parent, name, from, to, kind = "execute_tool", error, output }: Step) => ({
  traceId: run, spanId: id(run, at), ...(parent === undefined ? {} : { parentSpanId: id(run, parent) }), name, startTimeUnixNano: nanos(from), ...(to === undefined ? {} : { endTimeUnixNano: nanos(to) }),
  status: { code: error ? 2 : to === undefined ? 0 : 1 },
  attributes: Object.entries({ "gen_ai.operation.name": kind, ...(kind === "execute_tool" ? { "gen_ai.tool.name": name } : kind === "chat" ? { "gen_ai.request.model": "gpt-5-nano" } : { "gen_ai.agent.name": "support" }), ...(output ? { "runphantom.output": output } : {}) })
    .map(([key, stringValue]) => ({ key, value: { stringValue } })),
});
async function send(run: string, ...steps: Step[]) {
  const response = await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: steps.map(step => span(run, step)) }] }] }) });
  expect(response.status).toBe(200);
}
const read = async <T = Record<string, unknown>>(route: string): Promise<T> => {
  const response = await fetch(`${url}${route}`);
  expect(response.status).toBe(200);
  return await response.json() as T;
};
const listed = async (run: string) => (await read<Record<string, unknown>[]>("/api/runs")).find(item => item.id === run)!;
type Timed = { id: string; duration_ms: number | null };

beforeAll(async () => {
  closeDb();
  directory = mkdtempSync(path.join(tmpdir(), "rp-step-time-"));
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db");
  process.env.RUNPHANTOM_SECRET_STORE_PATH = path.join(directory, "secrets.json");
  const daemon = await createServer(0);
  await new Promise<void>(resolve => daemon.server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
  close = async () => { await daemon.close(); };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  mcp = await runMcpServer({ url, transport: serverTransport });
  client = new Client({ name: "step-time", version: "1" });
  await client.connect(clientTransport);

  await send(OPEN, { at: 1, name: "invoke_agent support", from: 0, kind: "invoke_agent" }, { at: 2, parent: 1, name: "pay", from: 10, error: true });
  // A failed agent without an end around a finished step, a failed step without an end and a real step of 0 ms.
  await send(PART, { at: 1, name: "invoke_agent support", from: 0, kind: "invoke_agent", error: true }, { at: 2, parent: 1, name: "look_up", from: 10, to: 40 }, { at: 3, parent: 1, name: "pay", from: 50, error: true },
    { at: 4, parent: 1, name: "instant", from: 60, to: 60 }, { at: 5, parent: 1, name: "chat", from: 70, kind: "chat" });
  await send(WHOLE, { at: 1, name: "invoke_agent support", from: 0, to: 100, kind: "invoke_agent" }, { at: 2, parent: 1, name: "look_up", from: 10, to: 40 }, { at: 3, parent: 1, name: "pay", from: 50, to: 90 });
  // What an earlier version stored for steps without an end.
  await send(LEGACY, { at: 1, name: "invoke_agent support", from: 0, to: 5, kind: "invoke_agent" }, { at: 2, parent: 1, name: "chat", from: 1, to: 2, kind: "chat" });
  getDrizzleDb().$client.query("UPDATE spans SET status='OK', end_time_ms=0, duration_ms=-start_time_ms WHERE run_id=?").run(LEGACY);
});
afterAll(async () => {
  await client.close(); await mcp.close(); await close();
  closeDb();
  for (const [key, value] of [["RUNPHANTOM_DB_PATH", saved.db], ["RUNPHANTOM_SECRET_STORE_PATH", saved.secrets]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(directory, { recursive: true, force: true });
});

const PART_TIMES = [["1", null], ["2", 30], ["3", null], ["4", 0], ["5", null]];
const times = (steps: Timed[]) => steps.map(step => [step.id.slice(-1), step.duration_ms]).sort();

describe("no reader gives a step without a recorded end a duration", () => {
  test("the outline that MCP and the terminal read, for the steps and for the run", async () => {
    const outline = async (run_id: string) => JSON.parse(((await client.callTool({ name: "get_run_outline", arguments: { run_id } })).content as { text: string }[])[0].text) as { run: Timed; spans: Timed[] };
    for (const [run, duration] of [[OPEN, null], [PART, null], [LEGACY, null], [WHOLE, 100]] as const) expect((await outline(run)).run.duration_ms).toBe(duration);
    expect(times((await outline(PART)).spans)).toEqual(PART_TIMES);
    expect(times((await outline(LEGACY)).spans)).toEqual([["1", null], ["2", null]]);
  });
  test("the step around a step, one step, all steps and the list of runs", async () => {
    const around = await read<{ target: Timed; before: Timed[]; after: Timed[]; parent: Timed }>(`/api/spans/${id(PART, 3)}/context?before=5&after=5`);
    expect(times([around.target, around.parent, ...around.before, ...around.after])).toEqual(PART_TIMES);
    expect((await read(`/api/spans/${id(LEGACY, 2)}?run_id=${LEGACY}`)).duration_ms).toBeNull();
    expect(times((await read<{ spans: Timed[] }>(`/api/runs/detail/${PART}`)).spans)).toEqual(PART_TIMES);
    for (const [run, duration] of [[OPEN, null], [PART, null], [LEGACY, null], [WHOLE, 100]] as const) expect((await listed(run)).duration_ms).toBe(duration);
  });
  test("sorting and filtering steps by time", async () => {
    const steps = (query: string, run = PART) => read<Timed[]>(`/api/runs/${run}/spans?${query}`);
    expect((await steps("sort=duration_desc")).slice(0, 2).map(step => step.duration_ms)).toEqual([30, 0]);
    expect(times(await steps("min_duration_ms=0"))).toEqual([["2", 30], ["4", 0]]);
    expect(await steps("min_duration_ms=0", LEGACY)).toEqual([]);
  });
  test("comparison", async () => {
    const { rows } = await read<{ rows: { baseline: { name: string }[]; fields: { name: string; state: string; delta: number | null; baseline: { value: unknown; unavailable: string | null } }[] }[] }>(`/api/runs/compare?baseline=${PART}&candidate=${WHOLE}`);
    const time = (name: string) => rows.find(row => row.baseline[0]?.name === name)!.fields.find(field => field.name === "duration_ms")!;
    expect(time("pay")).toMatchObject({ state: "unavailable", delta: null, baseline: { value: null, unavailable: "incomplete" } });
    expect(time("look_up")).toMatchObject({ state: "same", delta: 0 });
  });
  test("statistics", async () => {
    const { kpis, byModel: models } = await read<{ kpis: { durationP50Ms: { value: number; knownRuns: number }; durationP95Ms: { value: number } }; byModel: { callP50Ms: number | null }[] }>("/api/overview");
    expect(kpis).toMatchObject({ durationP50Ms: { value: 100, knownRuns: 1 }, durationP95Ms: { value: 100 } });
    expect(models.map(model => model.callP50Ms)).toEqual([null]);
  });
  test("checks on time", () => {
    for (const run of [OPEN, PART, LEGACY]) {
      const snapshot = loadSnapshot(run);
      expect(snapshot.metrics.durationMs).toBeNull();
      expect(evaluateRule({ kind: "budget", metric: "durationMs", max: 1 }, snapshot).status).toBe("inconclusive");
      expect(evaluateRule({ kind: "limit", measure: "toolTimeSlowestMs", max: 1_000_000 }, snapshot).status).toBe("inconclusive");
    }
    expect(evaluateRule({ kind: "budget", metric: "durationMs", max: 100 }, loadSnapshot(WHOLE)).status).toBe("pass");
  });
  test("the review of a run", () => expect(loadReviewEvidence(PART).modelCalls.map(call => call.endedAt)).toEqual([null]));
  test("exports, and a file that an earlier version exported", async () => {
    const exported = await read<{ run: Record<string, unknown>; spans: (Timed & { end_time_ms: number })[] }>(`/api/runs/${PART}/export`);
    expect(times(exported.spans)).toEqual(PART_TIMES);
    const old = { ...exported, run: { ...exported.run, id: "e5".repeat(16), event_id: null }, spans: exported.spans.map(step => ({ ...step, run_id: undefined, duration_ms: step.end_time_ms ? step.duration_ms : -START })), annotations: [] };
    expect((await fetch(`${url}/api/import-run`, { method: "POST", headers: { "content-type": "application/json", origin: url }, body: JSON.stringify(old) })).status).toBe(200);
    expect(times(getDrizzleDb().$client.query("SELECT id,duration_ms FROM spans WHERE run_id=?").all("e5".repeat(16)) as Timed[])).toEqual(PART_TIMES);
  });
});

test("steps of one millisecond are listed in the order of their nanoseconds everywhere", async () => {
  const run = "a7".repeat(16), names = ["ask", "lookup_order", "answer", "check"], root: Step = { at: 9, name: "invoke_agent support", from: 0, to: 100, kind: "invoke_agent" };
  const steps = names.map((name, index): Step => ({ at: 4 - index, parent: 9, name, from: 5 + (index + 1) / 10, to: 50 - index, error: true }));
  // Neither the order of arrival, nor the IDs, nor the ends agree with the starts.
  await send(run, steps[2], steps[0], steps[3], steps[1], root);
  type Named = { name: string }[];
  const own = (list: Named) => list.map(step => step.name).filter(name => names.includes(name)), base = `/api/runs/${run}`;
  const { spans } = await read<{ spans: Span[] }>(`/api/runs/detail/${run}`), outline = await read<{ spans: Named; errors: Named }>(`${base}/outline`);
  const context = await read<{ before: Named; after: Named }>(`/api/spans/${id(run, 3)}/context?run_id=${run}`);
  const found = await read<{ matches: { span_name: string }[] }>(`${base}/search?pattern=gpt|gen_ai.tool.name&regex=true&scope=span_attributes`);
  const lists: Record<string, Named> = { detail: spans, page: buildTraceModel(spans).rows.map(row => row.span), outline: outline.spans, errors: outline.errors, list: await read<Named>(`${base}/spans`),
    export: (await read<{ spans: Named }>(`${base}/export`)).spans, responses: (await read<{ spans: Named }>(`/api/evaluations/runs/${run}/response-spans`)).spans,
    search: found.matches.map(match => ({ name: match.span_name })).filter((match, index, all) => match.name !== all[index - 1]?.name) };
  for (const [place, list] of Object.entries(lists)) expect([place, ...own(list)]).toEqual([place, ...names]);
  expect(own(await read<Named>(`${base}/spans?sort=start_desc`))).toEqual([...names].reverse());
  expect([context.before, context.after].map(own)).toEqual([["ask"], ["answer", "check"]]);
  expect(getDrizzleDb().$client.query(`EXPLAIN QUERY PLAN SELECT id FROM spans WHERE run_id='a' ORDER BY ${byStartSql()}`).all()).toMatchObject([{ detail: expect.stringContaining("idx_spans_run_id") }, {}]);
});

describe("a copy that holds only the start of a finished step", () => {
  const RUN = "f6".repeat(16), root: Step = { at: 1, name: "invoke_agent support", from: 0, to: 100, kind: "invoke_agent", output: "Done" };
  const start: Step = { ...root, to: undefined, output: undefined };
  const finished = { finished: 1, run_status: "complete", duration_ms: 100 };
  test("does not open the run again when it arrives later, and does not make the run look new", async () => {
    await send(RUN, start);
    expect(await listed(RUN)).toMatchObject({ finished: 0, duration_ms: null });
    getDrizzleDb().$client.query("UPDATE runs SET last_updated_at=? WHERE id=?").run(START + 100, RUN);
    await send(RUN, root);
    await send(RUN, start);
    expect(await listed(RUN)).toMatchObject({ ...finished, last_updated_at: START + 100 });
    expect((await read<{ spans: { output_payload: string }[] }>(`/api/runs/detail/${RUN}`)).spans.map(step => step.output_payload)).toEqual(["Done"]);
  });
  test("does not win inside one batch either", async () => {
    const run = "f7".repeat(16);
    await send(run, root, start);
    expect(await listed(run)).toMatchObject(finished);
  });
  test("a later finished copy still replaces an earlier one", async () => {
    await send(RUN, { ...root, to: 200, output: "Done twice" });
    expect(await listed(RUN)).toMatchObject({ duration_ms: 200 });
  });
});
