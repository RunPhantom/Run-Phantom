import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationHistory, ConversationRecord, ScenarioSummary } from "../../src/evaluations/conversation-protocol";
import type { Rule, ScenarioRevision, ScenarioV2 } from "../../src/evaluations/protocol";
import { agent, api, calls, origin, play, policy, until as poll, type Dispatch } from "./batch-daemon";

const root = path.resolve(import.meta.dir, "../.."), directory = mkdtempSync(path.join(os.tmpdir(), "rp-eval-play-"));
const command = process.env.RUNPHANTOM_TEST_BINARY ? [process.env.RUNPHANTOM_TEST_BINARY] : [process.execPath, "--no-env-file", path.join(root, "src/index.ts")];
const until = (done: () => boolean) => poll(() => Promise.resolve(done()), value => value);
const at = (name: string) => path.join(directory, name);
const save = (name: string, value: unknown) => { writeFileSync(at(name), typeof value === "string" ? value : JSON.stringify(value, null, 2)); return at(name); };
const start = (args: string[], url = origin()) => Bun.spawn([...command, "eval", "play", "--url", url, ...args], { cwd: directory, stdout: "pipe", stderr: "pipe", env: { HOME: os.homedir(), PATH: process.env.PATH! } });
async function ended(child: ReturnType<typeof start>) {
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}
async function expectCode(code: number, args: string[], text: RegExp) {
  const result = await ended(start(args));
  assert.equal(result.code, code, `${args.join(" ")}\n${result.out}\n${result.err}`);
  assert.match(result.out + result.err, text);
  return result;
}
const GO = ["--agent", "local", "--allow-side-effects", "--trace-wait", "3"];
const saved = () => api<ScenarioSummary[]>("/api/evaluations/scenarios");
const history = () => api<ConversationHistory>("/api/evaluations/conversations");

/** One finished trace per turn, with the model call that proves which tools did not run. */
async function record(body: Dispatch & { conversationId?: string }, output: string, traceId = randomBytes(16).toString("hex")) {
  const time = String(BigInt(Date.now()) * 1_000_000n), rootId = randomBytes(8).toString("hex");
  const span = (name: string, values: Record<string, string>, parentSpanId?: string) => ({ traceId, spanId: parentSpanId ? randomBytes(8).toString("hex") : rootId, parentSpanId, name, kind: 1, status: { code: 1 }, startTimeUnixNano: time, endTimeUnixNano: time,
    attributes: Object.entries({ "runphantom.event.id": body.replayRunId, "runphantom.conversation.id": body.conversationId!, ...values }).map(([key, stringValue]) => ({ key, value: { stringValue } })) });
  await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [span("Agent", { "runphantom.span.kind": "agent_root", "runphantom.input": body.userMessage, "runphantom.output": output }),
    span("chat", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: output }] }]) }, rootId)] }] }] });
  return traceId;
}
const has = (value: string): Rule => ({ kind: "output", operation: "contains", value });
const script = (name: string, ...turns: Array<[string, string]>): ScenarioV2 => ({ format: "runphantom-scenario/v2", name, turns: turns.map(([user, value]) => ({ user, rules: [has(value)] })) });

await play({
  async refusals() {
    const file = save("hello.json", script("Hello", ["Hi", "ok"]));
    await expectCode(2, [], /Name a saved conversation/);
    await expectCode(2, [file], /--agent/);
    await expectCode(2, [file, "--agent", "missing", "--allow-side-effects"], /missing is not ready/);
    await expectCode(2, [file, "--agent", "local"], /1 conversation, 1 play, up to 1 message to local[\s\S]*Nothing was sent/);
    for (const [args, text] of [[["--runs", "11"], /--runs/], [["--needs", "1"], /--needs/], [["--runs", "2", "--needs", "3"], /--needs/], [["--format", "markdown"], /json or junit/], [["--trace-wait", "1"], /twice/], [["--turn-timeout", "0"], /--turn-timeout/], [["--nope"], /Unknown option/]] as const) await expectCode(2, [file, ...GO, ...args], text);
    await expectCode(2, ["Hello", ...GO], /No saved conversation is called “Hello”/);
    await expectCode(2, [at("none.json"), ...GO], /Cannot read/);
    await expectCode(2, [save("broken.json", "{"), ...GO], /not valid JSON/);
    await expectCode(2, [save("twice.json", '{"format":"runphantom-scenario/v2","name":"a","name":"b","turns":[]}'), ...GO], /not valid JSON/);
    await expectCode(2, [save("empty.json", { format: "runphantom-scenario/v2", name: "x", turns: [{ user: "Hi", rules: [] }] }), ...GO], /Add a check to at least one turn/);
    await expectCode(2, [file, save("same.json", script("Hello", ["Hi", "other"])), ...GO], /“Hello” was given twice/);
    await expectCode(2, [...Array.from({ length: 11 }, () => file), ...GO, "--runs", "10"], /110 plays/);
    assert.equal(calls.length, 0); assert.deepEqual(await saved(), []);
  },
  async plays() {
    agent.reply = body => record(body, "ok");
    const file = save("hello.json", script("Hello", ["Hi", "ok"], ["And?", "ok"]));
    const good = await expectCode(0, [file, ...GO], /Passed\. The conversation passed\./);
    assert.match(good.err, /new conversation “Hello”/); assert.match(good.err, /Hello: turn 2 of 2/); assert.match(good.out, /passed {2}Hello/); assert.equal(calls.length, 2);
    // The file is the saved conversation, so another play adds no revision, and its name is enough.
    await expectCode(0, ["Hello", ...GO], /passed {2}Hello/);
    assert.deepEqual((await saved()).map(({ name, version }) => [name, version]), [["Hello", 1]]); assert.equal(calls.length, 4);

    save("hello.json", script("Hello", ["Hi", "ok"], ["And?", "refund"]));
    await expectCode(2, [file, ...GO], /differs from revision 1 of “Hello” in turn 2\.[\s\S]*--apply/);
    assert.equal(calls.length, 4);
    const failed = await expectCode(1, [file, ...GO, "--apply"], /Not passed\. 1 failed\./);
    assert.match(failed.out, /FAILED {2}Hello\n {10}Turn 2: .+\n {10}http:\/\/127\.0\.0\.1:\d+\/evaluations\/conversations\/[\w-]+\?play=[\w-]+/);
    assert.deepEqual((await saved()).map(item => item.version), [2]);

    // Any saved conversation plays from its own indented file, and a name can look like an option or a file.
    const values = Array.from({ length: 100 }, (_, index) => index), big: ScenarioV2 = { format: "runphantom-scenario/v2", name: "--big.json", turns: Array.from({ length: 12 }, () => ({ user: "Hi", rules: [has("ok"), ...Array.from({ length: 7 }, (): Rule => ({ kind: "jsonPath", path: "$.a", equals: [values, values] }))] })) };
    const large = save("big.json", big); assert(readFileSync(large).length > 256 * 1024);
    const before = Number(calls.length); await expectCode(1, [large, ...GO], /FAILED {2}--big\.json|unknown {2}--big\.json/); await expectCode(1, [...GO, "--", "--big.json"], /--big\.json/); assert.equal(calls.length, before + 2);
    await expectCode(2, [...GO, "--", "-h"], /No saved conversation is called “-h”/);
    // A name from a file cannot repaint the terminal.
    const odd = await expectCode(1, [save("odd.json", script("Odd\u001b[1A\u001b[2K", ["Hi", "refund"])), ...GO], /FAILED {2}Odd/);
    assert.doesNotMatch(`${odd.out}${odd.err}`, /\p{Cc}(?<!\n)/u);

    // A second conversation with the same name leaves open which one is meant.
    await api<ScenarioRevision>("/api/evaluations/scenarios", 201, script("Hello", ["Hi", "ok"]));
    await expectCode(2, ["Hello", ...GO], /2 saved conversations are called “Hello”/);
  },
  async repeats() {
    // The first conversation fails once in three plays.
    let asked = 0;
    agent.reply = body => record(body, body.userMessage === "Flaky" && ++asked % 3 === 2 ? "private answer" : "ok");
    const files = [save("a.json", script("Flaky <one>", ["Flaky", "ok"])), save("b.json", script("Steady", ["Steady", "ok"]))];
    const output = at("report.json"), all = await expectCode(1, [...files, ...GO, "--runs", "3", "--output", output], /Not passed\. 1 failed, 1 passed\./);
    assert.match(all.err, /2 conversations, 6 plays, up to 6 messages/); assert.match(all.err, /side effects can happen 3 times\. 3 of 3 must pass/); assert.equal(calls.length, 6);
    const text = readFileSync(output, "utf8"), report = JSON.parse(text) as { passed: boolean; conversations: Array<{ name: string; status: string; pass: number; fail: number; plays: Array<{ turns: unknown[] }> }> };
    assert.equal(report.passed, false); assert.deepEqual(report.conversations.map(({ name, status, pass, fail }) => [name, status, pass, fail]), [["Flaky <one>", "fail", 2, 1], ["Steady", "pass", 3, 0]]);
    assert(!text.includes("private answer")); assert(!text.includes('"Steady"\n'));
    await expectCode(2, [...files, ...GO, "--output", output], /because it exists/); assert.equal(calls.length, 6);

    asked = 0;
    const enough = await expectCode(0, [files[0], ...GO, "--runs", "3", "--needs", "2"], /Passed\./);
    assert.match(enough.out, /passed {2}Flaky <one> \(2 of 3 plays passed\)\n {10}Turn 1: .+ \(1 play\)\n {10}http/);
    asked = 1;
    const junit = await expectCode(1, [files[0], ...GO, "--format", "junit"], /Not passed/);
    assert.match(junit.out, /^<\?xml/); assert.match(junit.out, /name="Flaky &lt;one&gt;"[^>]*><failure message="0 of 1 play passed, 1 needed">Turn 1: /); assert.match(junit.err, /Not passed/);
  },
  async unknown() {
    // No trace at all: nobody can say whether the agent did the right thing.
    agent.reply = () => {};
    const lost = await expectCode(1, [save("lost.json", script("Lost", ["Hi", "ok"])), ...GO], /1 could not be decided/);
    assert.match(lost.out, /unknown {2}Lost\n {10}Turn 1: No trace arrived/);
    // A step that arrives while the next play runs takes the first pass away.
    const traces: string[] = [];
    agent.reply = async body => {
      if (traces.length) await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: traces[0], spanId: "ef".repeat(8), name: "late", startTimeUnixNano: "1", endTimeUnixNano: "2", status: { code: 1 }, attributes: [] }] }] }] });
      traces.push(await record(body, "ok"));
    };
    const late = await expectCode(1, [save("late.json", script("Late", ["Hi", "ok"])), ...GO, "--runs", "2"], /1 could not be decided/);
    assert.match(late.out, /unknown {2}Late \(1 of 2 plays passed\)\n {10}Turn 1: New steps arrived/);
    // An older file is played with what a real agent can be held to.
    agent.reply = body => record(body, "ok");
    const old = await expectCode(0, [save("old.json", { format: "runphantom-scenario/v1", name: "Old", turns: [{ user: "Hi", expectedTools: [], expectedReply: "ok", mock: { calls: [], reply: "ok" } }] }), ...GO], /Passed/);
    assert.match(old.err, /left out 1 scripted reply/);
  },
  async stopped() {
    agent.reply = () => new Promise(() => {});
    const file = save("slow.json", script("Slow", ["Hi", "ok"], ["More", "ok"])), child = start([file, ...GO, "--runs", "2"]), result = ended(child);
    await until(() => calls.length === 1);
    // Another command must not wait for it or cut in.
    await expectCode(2, [save("other.json", script("Other", ["Hi", "ok"])), ...GO], /Another conversation is being played/);
    child.kill("SIGINT");
    const { code, err } = await result;
    assert.equal(code, 2); assert.match(err, /Stopped\. Messages that were already sent/);
    const { items } = await history(); assert.equal(items.length, 1); assert.equal(items[0].status, "cancelled"); assert.equal(calls.length, 1);

    // Someone else stops it in the app.
    const again = ended(start([file, ...GO]));
    await until(() => calls.length === 2);
    const running = (await history()).items.find(item => item.status === "running")!;
    await api<ConversationRecord>(`/api/evaluations/conversations/${running.id}/cancel`, 200, {});
    const other = await again; assert.equal(other.code, 2); assert.match(other.err, /was stopped, so there is no result/);
    // Deleted by someone else while an earlier one is played.
    agent.reply = async body => { const item = (await saved()).find(({ name }) => name === "Other"); if (item) await fetch(`${origin()}/api/evaluations/scenarios/${item.scenarioId}`, { method: "DELETE" }); await record(body, "ok"); };
    const sent = calls.length;
    await expectCode(2, [save("first.json", script("First", ["Hi", "ok"])), save("other.json", script("Other", ["Hi", "ok"])), ...GO], /Other was deleted while this command ran/);
    assert.equal(calls.length, sent + 1);
    policy(["local"], false);
    await expectCode(2, [file, ...GO], /local is not ready\. Dataset execution is switched off in/);
  },
});
