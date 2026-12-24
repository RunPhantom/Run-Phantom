import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { matchPattern } from "../src/pattern-matcher";
import { childWaitMs } from "./helpers/state-wait";

const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-pattern-search-"));
const trace = "7".repeat(32);
let daemon: ChildProcess, base: string;

const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
const span = (id: string, name: string, output: string) => ({ traceId: trace, spanId: id.repeat(16), name, kind: 1,
  startTimeUnixNano: `${Number(id)}000000000`, endTimeUnixNano: `${Number(id) + 1}000000000`,
  attributes: [attribute("openinference.span.kind", "TOOL"), attribute("tool.name", name), attribute("output.value", output)] });

beforeAll(async () => {
  const reservation = createServer().listen(0, "127.0.0.1"); await once(reservation, "listening");
  const { port } = reservation.address() as { port: number }; reservation.close(); await once(reservation, "close");
  base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^RUNPHANTOM_|_API_KEY$/.test(key)));
  daemon = spawn(process.execPath, ["src/index.ts", "serve"], { cwd: path.resolve(import.meta.dir, ".."), stdio: "ignore",
    env: { ...env, HOME: directory, USERPROFILE: directory, RUNPHANTOM_DB_PATH: path.join(directory, "trace.db"), RUNPHANTOM_PORT: String(port) } });
  for (const deadline = Date.now() + childWaitMs(10_000); ;) {
    if (await fetch(`${base}/health`).then(response => response.ok, () => false)) break;
    if (Date.now() > deadline || daemon.exitCode !== null) throw new Error("the daemon did not start");
    await Bun.sleep(50);
  }
  const spans = [span("1", "lookup", "the first call ended with an error"), span("2", "refund", "a refund was made in École"), span("4", "status", 'refund {"x"}'), span("3", "a".repeat(3_000), "b".repeat(20_000))];
  const sent = await fetch(`${base}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
  expect(sent.status).toBe(200);
}, childWaitMs(15_000));

afterAll(async () => {
  if (daemon.exitCode === null) { const closed = once(daemon, "close"); daemon.kill("SIGKILL"); await closed; }
  rmSync(directory, { recursive: true, force: true });
});

const get = async (route: string) => {
  const response = await fetch(`${base}/api/runs/${trace}/${route}`);
  return { status: response.status, body: await response.json() };
};
const search = (pattern: string) => get(`search?${new URLSearchParams({ pattern, regex: "true", scope: "span_output" })}`);

test.each([
  ["\\berror\\b", ["1"]], ["first|something_else_entirely", ["1"]], ["refund(_that_is_missing)?", ["2", "4"]],
  ["refund(?:_missing)?", ["2", "4"]], ["(?!cancelled)refund", ["2", "4"]], ['refund|{"missing"}', ["2", "4"]],
  ["\\x65rror", ["1"]], ["refunds? was", ["2"]], ["ended.*error$", ["1"]], ["nothing here", []],
])("%s finds the spans that it matches", async (pattern, found) => {
  const { status, body } = await search(pattern);
  expect(status).toBe(200);
  expect([...new Set((body as { matches: { span_id: string }[] }).matches.map(match => match.span_id[0]))]).toEqual(found);
});

test("a match names its place in the text", async () => {
  const { body } = await search("REFUND");
  expect(body).toMatchObject({ truncated: false, matches: [{ span_name: "refund", scope: "span_output", match_range: [2, 8], snippet: "a <<MATCH>>refund<<END>> was made in École" }, { span_name: "status", match_range: [0, 6] }] });
});

test("plain text is found with its case, in any alphabet", async () => {
  const found = async (pattern: string) => (await get(`search?${new URLSearchParams({ pattern, case_sensitive: "true", scope: "span_output" })}`)).body as { matches: { span_id: string }[] };
  expect((await found("École")).matches.map(match => match.span_id[0])).toEqual(["2"]);
  expect((await found("école")).matches).toEqual([]);
});

test("searches beyond the queue are refused, and the others all finish", async () => {
  const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => matchPattern({ source: "a", flags: "g", texts: ["bab"], perText: 1, total: 1 })));
  expect(outcomes.filter(outcome => outcome.status === "fulfilled").map(outcome => outcome.value)).toEqual(Array(18).fill([[0, 1, 2]]));
  expect(outcomes.flatMap(outcome => outcome.status === "rejected" ? [(outcome.reason as { status: number }).status] : [])).toEqual([503, 503]);
}, childWaitMs(15_000));

test("an invalid pattern is refused", async () => {
  expect(await search("(")).toMatchObject({ status: 400, body: { error: expect.stringContaining("invalid regex") } });
  expect(await search("(a+)+$")).toMatchObject({ status: 400, body: { error: expect.stringContaining("unsafe regex") } });
});

test("span names are selected by a pattern before the page is cut", async () => {
  const response = await fetch(`${base}/api/runs/${trace}/spans?name_regex=${encodeURIComponent("^REF")}&limit=1`);
  expect([response.status, response.headers.get("x-total-count")]).toEqual([200, "1"]);
  expect(await response.json()).toEqual([expect.objectContaining({ name: "refund" })]);
});

test.each([
  ["payloads", () => search("b*b*b*b*c")],
  ["span names", () => get(`spans?name_regex=${encodeURIComponent("a*a*a*a*b")}`)],
])("a slow pattern on %s ends in time, and the daemon answers meanwhile", async (_, request) => {
  let ended = false;
  const slow = request().finally(() => { ended = true; });
  await Bun.sleep(500);
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(childWaitMs(3_000)) });
  expect([health.status, ended]).toEqual([200, false]);
  expect(await slow).toMatchObject({ status: 504, body: { error: expect.stringContaining("simpler pattern") } });
}, childWaitMs(15_000));
