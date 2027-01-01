import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { cost, difference, duration, innermostFailures, plainText, stepTree } from "../src/runs-cli";
import { createServer } from "../src/server";
import { PROGRAM, startCommand } from "../src/source-paths";

const saved = { db: process.env.RUNPHANTOM_DB_PATH, secrets: process.env.RUNPHANTOM_SECRET_STORE_PATH };
const NOW = Date.now(), PASSED = "aaaa1111" + "0".repeat(23) + "1", FAILED = "aaaa2222" + "0".repeat(23) + "2", OLD = "bbbb3333" + "0".repeat(23) + "3";
const ESCAPE = "\u001b]0;owned\u0007\u001b[2J";
let directory: string, url: string, close: () => Promise<void>;

const LONG_A = "cccc4444" + "0".repeat(23) + "4", LONG_B = "dddd5555" + "0".repeat(23) + "5", CRASHED = "abcd1111" + "0".repeat(23) + "1", MANY = "eeee6666" + "0".repeat(23) + "6", OUTPUT_ONLY = "ffff7777" + "0".repeat(23) + "7", RETRIES = "eeee7777" + "0".repeat(23) + "7", SHAPES = "ffff9999" + "0".repeat(23) + "9", TIMED = "ffff8888" + "0".repeat(23) + "8";
interface Step { name: string; ms: number; parent?: number; attributes?: Record<string, string | number>; error?: string }
function trace(id: string, startedAt: number, steps: Step[]) {
  const span = (at: number) => `${id.slice(0, 4)}${String(at + 1).padStart(12, "0")}`;
  return { resourceSpans: [{ scopeSpans: [{ spans: steps.map((step, at) => ({
    traceId: id, spanId: span(at), ...(step.parent === undefined ? {} : { parentSpanId: span(step.parent) }), name: step.name,
    startTimeUnixNano: String(BigInt(startedAt + at) * 1_000_000n), endTimeUnixNano: String(BigInt(startedAt + at + step.ms) * 1_000_000n),
    attributes: Object.entries(step.attributes ?? {}).map(([key, value]) => ({ key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } })),
    status: step.error ? { code: 2, message: step.error } : { code: 1 },
  })) }] }] };
}
const agent = { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support" };
const model = (question: string, answer: string) => ({ "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-5-nano", "gen_ai.provider.name": "openai", "gen_ai.usage.input_tokens": 1000, "gen_ai.usage.output_tokens": 200,
  "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: question }] }]), "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: answer }] }]) });
const LIED = "abcd2222" + "0".repeat(23) + "2", UNLISTED = "abcd3333" + "0".repeat(23) + "3";
const tool = (args: string, result: string) => ({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.arguments": args, "gen_ai.tool.call.result": result });

beforeAll(async () => {
  closeDb();
  directory = mkdtempSync(path.join(tmpdir(), "rp-runs-cli-"));
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db");
  process.env.RUNPHANTOM_SECRET_STORE_PATH = path.join(directory, "secrets.json");
  const daemon = await createServer(0);
  await new Promise<void>(resolve => daemon.server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
  close = async () => { await daemon.close(); };
  for (const body of [
    trace(OLD, NOW - 3 * 86_400_000, [{ name: "invoke_agent billing", ms: 500, attributes: { ...agent, "gen_ai.agent.name": "billing" } }]),
    trace(PASSED, NOW - 120_000, [{ name: "invoke_agent support", ms: 2000, attributes: agent }, { name: "chat", ms: 900, parent: 0, attributes: model("Where is A1002?", "On its way") }, { name: "lookup_order", ms: 50, parent: 0, attributes: tool("{\"id\":\"A1002\"}", "shipped") }]),
    trace(FAILED, NOW - 60_000, [{ name: "invoke_agent support", ms: 3000, attributes: agent, error: "agent stopped" }, { name: "chat", ms: 1200, parent: 0, attributes: model(`Where is ${ESCAPE}A9?`, "Let me look") }, { name: "lookup_order", ms: 70, parent: 0, attributes: tool("{\"id\":\"A9\"}", `${ESCAPE}no such order\u202e`), error: "Order A9 was not found" }]),
    ...[LONG_A, LONG_B].map(id => trace(id, NOW - 10 * 86_400_000, [{ name: "invoke_agent long", ms: 2000, attributes: agent }, ...Array.from({ length: 120 }, (_, at) => ({
      name: `tool_${at}`, ms: 5, parent: 0, attributes: { ...tool("{}", at === 100 ? `${"same ".repeat(60)}${id === LONG_A ? "left" : "right"}` : "r"), "gen_ai.tool.name": `tool_${at}` } }))])),
    trace(OUTPUT_ONLY, NOW - 12 * 86_400_000, [{ name: "invoke_agent pay", ms: 1200, attributes: agent }, { name: "pay", ms: 5, parent: 0, attributes: { ...tool("{}", "Card declined: insufficient funds"), "gen_ai.tool.name": "pay" }, error: " " }, { name: "refund", ms: 5, parent: 0, attributes: { ...tool("{}", ""), "gen_ai.tool.name": "refund" }, error: " " }]),
    trace(SHAPES, NOW - 14 * 86_400_000, [{ name: "invoke_agent shapes", ms: 1200, attributes: agent }, ...[JSON.stringify({ isError: true, content: [{ type: "text", text: "Order A9 not found" }] }), JSON.stringify({ status: "declined", code: "NO_FUNDS" }), "[\"bad\"]", "null"]
      .map((output, at) => ({ name: `shape_${at}`, ms: 5, parent: 0, attributes: { ...tool("{}", output), "gen_ai.tool.name": `shape_${at}` }, error: " " }))]),
    trace(RETRIES, NOW - 15 * 86_400_000, [{ name: "invoke_agent retries", ms: 2000, attributes: agent }, ...Array.from({ length: 8 }, (_, at) => ({ name: `try_${at}`, ms: 5, parent: 0, error: `boom ${at}` }))]),
    // The list of tools is on the step of the agent, because some libraries do not record it on the model call.
    ...[LIED, UNLISTED].map(id => trace(id, NOW - 16 * 86_400_000, [{ name: "invoke_agent shop", ms: 2000, attributes: { ...agent, ...(id === LIED ? { "gen_ai.tool.definitions": JSON.stringify([{ type: "function", name: "cancel_order" }]) } : {}) } },
      { name: "chat", ms: 900, parent: 0, attributes: model("Cancel order A1002.", "I cancelled order A1002.") }])),
    trace(TIMED, NOW - 13 * 86_400_000, [{ name: "invoke_agent pay", ms: 1204, attributes: agent }]),
    trace(MANY, NOW - 11 * 86_400_000, [{ name: "invoke_agent many", ms: 2000, attributes: agent }, ...Array.from({ length: 60 }, (_, at) => ({ name: `level_${at}`, ms: 900 - at, parent: at, error: `boom ${at}. Details ${at}` }))]),
  ]) expect((await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(200);
});
afterAll(async () => {
  await close();
  closeDb();
  for (const [key, value] of [["RUNPHANTOM_DB_PATH", saved.db], ["RUNPHANTOM_SECRET_STORE_PATH", saved.secrets]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(directory, { recursive: true, force: true });
});

async function runs(args: string[], address = url) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RUNPHANTOM_") && !key.endsWith("_API_KEY")));
  const child = Bun.spawn([process.execPath, "src/index.ts", "runs", ...args], { cwd: path.resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    // A proxy that answers nothing: the command must reach the local daemon without it.
    env: { ...inherited, HOME: directory, USERPROFILE: directory, RUNPHANTOM_DB_PATH: path.join(directory, "other.db"), RUNPHANTOM_URL: address, HTTP_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", NO_PROXY: "" } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

describe("runs in the terminal", () => {
  test("reviews a run and says what could not be checked", async () => {
    const lied = await runs(["review", LIED]);
    expect([lied.err, lied.code]).toEqual(["", 0]);
    expect(lied.out).toContain(": ended without an error\n");
    expect(lied.out).toContain("Reviewed without a model: 1 problem, 5 of 5 areas checked.");
    expect(lied.out).toContain("Problem: The reply says it was done, but cancel_order was never called");
    expect(lied.out).toEndWith(`Open it: ${url}/runs/${LIED}?review=open\n`);
    const unlisted = await runs(["review", UNLISTED]);
    expect(unlisted.out).toContain("no known problem, 4 of 5 areas checked.");
    expect(unlisted.out).toContain("the trace does not list the agent’s tools");
    expect((await runs(["review"])).code).toBe(64);
  });

  test("lists the newest first with status, time, tokens and cost", async () => {
    const { out, err, code } = await runs([]);
    expect([err, code]).toEqual(["", 0]);
    const [head, first, second, third] = out.split("\n");
    expect(head).toMatch(/^RUN +STARTED +STATUS +AGENT +TIME +TOKENS +COST +INPUT$/);
    expect(first).toMatch(/^aaaa2222 .* failed +support +3\.0 s +1,200 +~\$0\.0001 +Where is .*A9\?$/);
    expect(second).toMatch(/^aaaa1111 .* ok +support +2\.0 s/);
    expect(third).toMatch(/^bbbb3333 .* ok +billing +500 ms +- +-$/);
  });
  test.each([
    [["--failed", "--since", "9d"], ["aaaa2222"]], [["--since", "1h"], ["aaaa2222", "aaaa1111"]], [["--agent=billing"], ["bbbb3333"]],
    [["--search", "shipped"], ["aaaa1111"]], [["--search", "lookup_order", "--failed", "--since", "9d"], ["aaaa2222"]], [["--model", "gpt-5-nano", "--limit", "1"], ["aaaa2222"]],
  ])("filters with %p", async (args, expected) => {
    const { out, code } = await runs(args);
    expect(code).toBe(0);
    expect(out.split("\n").slice(1).flatMap(line => /^[ab]{4}\d{4}/.exec(line)?.[0] ?? [])).toEqual(expected);
  });
  test("says when nothing matches and when the list goes on", async () => {
    expect((await runs(["--search", "nothing holds this"])).out).toBe("No runs match.\n");
    expect((await runs(["--limit", "2"])).out).toContain("2 of 12 runs.");
  });
  test("shows why a run failed: the step inside, not the agent around it", async () => {
    const { out } = await runs(["show", "last-failed"]);
    expect(out).toContain("support: failed\n");
    expect(out).toMatch(/Failed step\n {2}aaaa000000000003 {2}lookup_order: Order A9 was not found\n/);
    expect(out).not.toContain("agent stopped");
    expect(out).toMatch(/FAILED +3\.0 s {2}invoke_agent support \(agent\)\n.* ok +1\.2 s {4}chat \(model gpt-5-nano\)\n.* FAILED +70 ms {4}lookup_order \(tool\)/);
    expect(out).toContain(`Read a step: ${PROGRAM} runs show ${FAILED} --step aaaa000000000003`);
  });
  test("a run that broke off counts as failed", async () => {
    const [root, ...steps] = trace(CRASHED, NOW - 30_000, [{ name: "invoke_agent crash", ms: 0, attributes: agent }, { name: "pay", ms: 5, parent: 0, error: "connection lost" }]).resourceSpans[0].scopeSpans[0].spans;
    expect(root.parentSpanId).toBeUndefined();
    expect((await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: steps }] }] }) })).status).toBe(200);
    getDrizzleDb().$client.query("UPDATE runs SET last_updated_at=? WHERE id=?").run(NOW - 11 * 60_000, CRASHED);
    try {
      expect((await runs(["--failed", "--since", "1h"])).out).toMatch(/^abcd1111 .* interrupted /m);
      expect((await runs(["show", "last-failed"])).out).toMatch(/^abcd1111: interrupted\n[^]*pay: connection lost\n/);
    } finally { expect((await fetch(`${url}/api/runs/${CRASHED}`, { method: "DELETE", headers: { origin: url } })).ok).toBe(true); }
  });
  test("a failed step without a recorded end has no time", async () => {
    const [root, pay, look] = trace(CRASHED, NOW - 30_000, [{ name: "invoke_agent crash", ms: 0, attributes: agent }, { name: "pay", ms: 5, parent: 0, error: "connection lost" }, { name: "look_up", ms: 0, parent: 0 }]).resourceSpans[0].scopeSpans[0].spans;
    const withoutEnd = ({ endTimeUnixNano: _, ...open }: typeof root) => open;
    expect((await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [withoutEnd({ ...root, status: { code: 2, message: "stopped" } }), withoutEnd(pay), look] }] }] }) })).status).toBe(200);
    try {
      const { out } = await runs(["show", CRASHED]);
      expect(out).toMatch(/^Time -,/m);
      expect(out).toMatch(/FAILED +- {2}invoke_agent crash \(agent\)\n.* FAILED +- {4}pay\n.* ok +0 ms {4}look_up/);
      expect((await runs(["show", CRASHED, "--step", pay.spanId])).out).toStartWith("pay: failed, -\n");
    } finally { expect((await fetch(`${url}/api/runs/${CRASHED}`, { method: "DELETE", headers: { origin: url } })).ok).toBe(true); }
  });
  test("reads one step, and captured control codes never reach the terminal", async () => {
    const { out } = await runs(["show", "aaaa2", "--step", "aaaa000000000003"]);
    expect(out).toContain("Reason: Order A9 was not found\n");
    expect(out).toContain("INPUT\n{\"id\":\"A9\"}\n");
    expect(out).toContain("OUTPUT\nno such order\n");
    for (const args of [[], ["show", FAILED], ["show", FAILED, "--step", "aaaa000000000002"], ["compare", PASSED, FAILED], ["--json"]]) {
      // eslint-disable-next-line no-control-regex
      expect((await runs(args)).out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    }
  });
  test("compares two runs and separates a change from a difference in time", async () => {
    const { out, code } = await runs(["compare", PASSED, "last"]);
    expect(code).toBe(0);
    expect(out).toMatch(/Status +ok +failed/);
    expect(out).toMatch(/changed +lookup_order\n(?: {4}.*\n)* {4}status: OK -> ERROR/);
    const same = await runs(["compare", PASSED, PASSED]);
    expect([same.code, same.err]).toEqual([1, "Both name the same run.\n"]);
  });
  test("finds a difference far down two long runs and shows the text around it", async () => {
    const { out } = await runs(["compare", LONG_A, LONG_B]);
    expect(out).toContain("changed             tool_100\n");
    expect(out).toMatch(/output: ….*left -> ….*right\n/);
    expect(out).toContain("120 steps are the same in both.");
    expect(out).not.toContain("differences.");
    expect((JSON.parse((await runs(["compare", LONG_A, LONG_B, "--json"])).out) as { rows: unknown[] }).rows).toHaveLength(121);
  });
  test("names the innermost of many failures and gives the reason of each", async () => {
    const { out } = await runs(["show", MANY]);
    expect(out).toContain("Failed step\n  eeee000000000061  level_59: boom 59. Details 59\n");
    expect((await runs(["show", MANY, "--step", "eeee000000000060"])).out).toContain("Reason: boom 58. Details 58\n");
  });
  test("keeps the last of many failures in view", async () => {
    expect((await runs(["show", RETRIES])).out).toMatch(/Failed steps: 8\n.* try_0: boom 0\n.* try_1: boom 1\n.* try_2: boom 2\n.* try_3: boom 3\n {2}\.\.\. 3 more, and last\n.* try_7: boom 7\n/);
  });
  test("takes a reason that only the output holds, and says when there is none", async () => {
    const { out } = await runs(["show", OUTPUT_ONLY]);
    expect(out).toMatch(/Failed steps: 2\n.* pay: Card declined: insufficient funds\n.* refund: no reason was recorded\n/);
    expect((await runs(["show", OUTPUT_ONLY, "--step", "ffff000000000002"])).out).toContain("Reason: Card declined: insufficient funds\n");
  });
  test("never says that nothing was recorded when the output holds something", async () => {
    const { out } = await runs(["show", SHAPES]);
    expect(out).toContain("shape_0: Order A9 not found\n");
    expect(out).toContain('shape_1: the output starts with {"status":"declined","code":"NO_FUNDS"}\n');
    expect(out).toContain('shape_2: the output starts with ["bad"]\n');
  });
  test("shows a small difference in time", async () => {
    expect((await runs(["compare", OUTPUT_ONLY, TIMED])).out).toMatch(/invoke_agent pay 1200 ms -> 1204 ms/);
  });
  test("gives scripts the same data as JSON", async () => {
    const page = JSON.parse((await runs(["--failed", "--since", "9d", "--json"])).out) as { runs: { id: string }[]; total: number };
    expect([page.runs.map(run => run.id), page.total]).toEqual([[FAILED], 1]);
    const shown = JSON.parse((await runs(["show", FAILED, "--json"])).out) as { steps: unknown[]; failed_steps: { id: string; reason: string }[] };
    expect([shown.steps.length, shown.failed_steps]).toEqual([3, [{ id: "aaaa000000000003", name: "lookup_order", reason: "Order A9 was not found" }]]);
    expect(JSON.parse((await runs(["compare", PASSED, FAILED, "--json"])).out)).toMatchObject({ format: "runphantom-run-comparison/v1" });
  });
  test.each([
    [["show", "aaaa"], 1, "2 runs start with aaaa"], [["show", "zz"], 1, "No run starts with zz."], [["show", FAILED, "--step", "aaaa"], 1, "3 steps start with aaaa"],
    [["--bogus"], 64, "unknown flag: --bogus"], [["--since", "soon"], 64, "--since needs"], [["--limit", "0"], 64, "--limit needs"], [["--status", "bad"], 64, "--status needs all, or some of"],
    [["--failed", "--status", "live"], 64, "not both"], [["show"], 64, "needs one run"], [["compare", "last"], 64, "needs two runs"], [["shwo"], 64, "unknown subcommand: runs shwo"], [["--agent"], 64, "--agent needs a value"],
    [["--search", "--failed"], 64, "--search needs a value"], [["--json", "show", "last"], 64, "write show directly after runs"], [["-n", "5"], 64, "unknown flag: -n"], [["--status", "all,failed"], 64, "--status needs"], [["show", ""], 64, "cannot be empty"],
  ])("%p ends with %i", async (args, status, message) => {
    const { out, err, code } = await runs(args);
    expect([out, code]).toEqual(["", status]);
    expect(err).toContain(message);
    if (status === 64) expect(err).toEndWith(`Run \`${PROGRAM} runs --help\` for usage.\n`);
  });
  test("never starts a daemon by itself", async () => {
    const { err, code } = await runs([], "http://127.0.0.1:9");
    expect(code).toBe(1);
    expect(err).toContain(`Start it with: ${startCommand("http://127.0.0.1:9")}`);
    expect(startCommand("http://127.0.0.1:9")).toBe(`${process.platform === "win32" ? "$env:RUNPHANTOM_PORT=9;" : "RUNPHANTOM_PORT=9"} ${PROGRAM} start`);
    expect(startCommand("http://127.0.0.1:5947")).toBe(`${PROGRAM} start`);
  });
});

describe("the pieces", () => {
  test("plain text keeps words, lines and tabs", () => {
    expect(plainText("a\u001b[31mred\u001b[0m\tb\r\nc\u009b2Jd\u001b]8;;http://x\u001b\\link\u202e")).toBe("ared\tb\ncdlink");
    expect(plainText("日本語 é 👩‍💻")).toBe("日本語 é 👩‍💻");
    expect(plainText(null)).toBe("");
    expect(plainText("before \u001b]0;title\nIMPORTANT")).toBe("before 0;title\nIMPORTANT");
    expect(plainText("a\u061cb")).toBe("ab");
  });
  test("time and cost never claim more than is known", () => {
    expect([null, 0, 999, 1000, 59_960, 61_000, 3_720_000].map(duration)).toEqual(["-", "0 ms", "999 ms", "1.0 s", "1 min 0 s", "1 min 1 s", "1 h 2 min"]);
    expect(duration(-5)).toBe("-");
    const priced = (known_cost_usd: number | null, known_cost_source: "reported" | "estimated" | "mixed" | null, cost_unknown_calls = 0) => cost({ known_cost_usd, known_cost_source, cost_unknown_calls });
    expect([priced(null, null, 1), priced(0.00001, "estimated"), priced(1.234, "reported"), priced(0.025, "mixed", 2)]).toEqual(["-", "~<$0.0001", "$1.23", "~$0.0250+"]);
  });
  test("two values that would look the same say where they differ", () => {
    const value = (text: string, previewTruncated = false) => ({ value: text, unavailable: null, previewTruncated });
    expect(difference(value("a"), value("b"))).toEqual(["a", "b"]);
    expect(difference(value("x".repeat(100) + "1"), value("x".repeat(100) + "2", true))).toEqual([`…${"x".repeat(20)}1`, `…${"x".repeat(20)}2…`]);
    expect(difference(value("same", true), value("same", true))).toContain("after the part that is compared");
    expect(difference(value("a\u001b[1m"), value("a"))).toContain("not shown");
  });
  test("failures inside each other, and in a cycle", () => {
    const step = (id: string, parent_id: string | null, status = "ERROR") => ({ id, parent_id, status, name: id, span_type: null, duration_ms: 1, model: null });
    expect(innermostFailures([step("a", null), step("ok", "a", "OK"), step("b", "ok"), step("c", null)]).map(({ id }) => id)).toEqual(["b", "c"]);
    expect(innermostFailures([step("x", "y"), step("y", "x")]).map(({ id }) => id)).toEqual(["x", "y"]);
  });
  test("a tree with a missing parent, a cycle and great depth", () => {
    const step = (id: string, parent_id: string | null) => ({ id, parent_id });
    expect(stepTree([step("b", "a"), step("a", null), step("c", "gone"), step("x", "y"), step("y", "x"), step("s", "s")]).map(({ step: { id }, depth }) => [id, depth]))
      .toEqual([["a", 0], ["b", 1], ["c", 0], ["x", 0], ["y", 1], ["s", 0]]);
    expect(stepTree(Array.from({ length: 20_000 }, (_, at) => step(String(at), at ? String(at - 1) : null))).at(-1)!.depth).toBe(19_999);
  });

  // Last, because the run is newer than those that the tests above count.
  test("a run that is still working is not reviewed", async () => {
    const traceId = "abcd4444" + "0".repeat(23) + "4";
    const open = trace(traceId, Date.now(), [{ name: "invoke_agent shop", ms: 10, attributes: agent }, { name: "chat", ms: 5, parent: 0, attributes: model("Cancel order A1002.", "I cancelled order A1002.") }]);
    open.resourceSpans[0].scopeSpans[0].spans.shift();
    expect((await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(open) })).status).toBe(200);
    const working = await runs(["review", traceId]);
    expect(working.out).toContain("This run is still working, so it was not reviewed yet.");
    expect(working.out).not.toContain("areas checked");
  });
});
