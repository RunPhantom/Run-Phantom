import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodeChangeView, FixLoopOverview } from "../../src/evaluations/fix-loop-protocol";
import type { DatasetFileV2, Experiment, ExperimentSummary, Rule } from "../../src/evaluations/protocol";
import type { EvaluationReport } from "../../src/evaluations/report";
import { api, db, experiment, file, isOk, origin, play, until } from "./batch-daemon";
import { answers, rule } from "../helpers/evaluation-w3-b";
import { holdLifeline, openLifelines } from "../helpers/lifeline";
import { childWaitMs } from "../helpers/state-wait";
import type { Step } from "./command-agent";

const root = path.resolve(import.meta.dir, "../.."), directory = mkdtempSync(path.join(realpathSync(os.tmpdir()), "rp-exec-")), target = path.join(directory, "cases.json");
process.on("exit", () => { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
const lifelines = await openLifelines();
// A compiled binary can be tested with the same scenarios.
const command = process.env.RUNPHANTOM_TEST_BINARY ? [process.env.RUNPHANTOM_TEST_BINARY] : [process.execPath, "--no-env-file", path.join(root, "src/index.ts")];
const AGENT = [process.execPath, "--no-env-file", path.join(root, "tests/fixtures/command-agent.ts")];
const save = (value: DatasetFileV2) => { writeFileSync(target, JSON.stringify(value, null, 2)); return value; };
const plan = (steps: Record<string, Step | Step[]>) => { writeFileSync(path.join(directory, "plan.json"), JSON.stringify(steps)); };
const lines = (name: string) => existsSync(path.join(directory, name)) ? readFileSync(path.join(directory, name), "utf8").trim().split("\n").filter(Boolean) : [];
/** The next call of each input counts as its first again. */
const forget = () => { rmSync(path.join(directory, "calls.log"), { force: true }); };
const calls = () => lines("calls.log").map(line => JSON.parse(line) as string);
const start = (args: string[], words = AGENT, env: Record<string, string> = {}) => Bun.spawn([...command, "eval", "exec", target, "--url", origin(), ...args, ...(words.length ? ["--", ...words] : [])],
  { cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PATH: process.env.PATH!, LIFELINE: String(lifelines.port), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...env } });
async function result(child: ReturnType<typeof start>) {
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err, all: out + err };
}
const GO = ["--allow-side-effects", "--trace-wait", "1"];
async function expectCode(code: number, args: string[], text: RegExp, words = AGENT, env: Record<string, string> = {}) {
  const ended = await result(start(args, words, env));
  assert.equal(ended.code, code, `${args.join(" ")}\n${ended.all}`);
  assert.match(ended.all, text);
  return ended;
}
const experiments = () => api<ExperimentSummary[]>("/api/evaluations/experiments");
const latest = async (): Promise<Experiment> => experiment((await experiments())[0].id);
const children = () => lines("children.log").map(Number);
const allEnd = () => { assert.equal(lifelines.seen, children().length); return lifelines.allEnded(); };
/** The text a person sees in a terminal. A busy Windows console paints a line in pieces, with cursor moves for its spaces. */
const visible = (painted: string) => Bun.stripANSI(painted.replaceAll("\u001b[C", " ").replaceAll("\u001b[1C", " "));
const noTool: Rule = { kind: "toolCount", name: "refund", groupBy: "", max: 0 };

/** A local judge that says yes, says no or gives no answer. */
function localJudge() {
  const judge = { verdict: "yes" as "yes" | "no", asked: 0, silent: false, stop: () => server.stop(true) };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { judge.asked++; return judge.silent ? new Response(null, { status: 500 }) : Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ requirements: answers(judge.verdict, "yes") }) }, finish_reason: "stop" }] }); } });
  writeFileSync(path.join(os.homedir(), ".runphantom", "local-judge.json"), JSON.stringify({ version: 1, enabled: true, url: `http://127.0.0.1:${server.port}/v1/chat/completions`, model: "small", maximumOutputTokens: 512 }), { mode: 0o600 });
  save(file(2, { rules: [rule({ provider: "local", model: "small" })] })); plan({});
  return judge;
}
const allowJudge = (count: number) => ["--allow-judges", "--max-judge-calls", String(count), "--max-judge-cost-usd", "0"];

/** A case that failed in a run of the command, and the words that prove a fix of it. */
async function failure(): Promise<{ experiment: Experiment; proof: string[] }> {
  const experiment = await latest(), caseId = experiment.results.find(item => item.status === "fail")!.caseId;
  return { experiment, proof: ["--experiment", experiment.id, "--case", caseId] };
}
async function prove(code: number, args: string[], text: RegExp, words = AGENT) {
  const child = Bun.spawn([...command, "eval", "prove", "--url", origin(), ...args, ...(words.length ? ["--", ...words] : [])], { cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PATH: process.env.PATH!, LIFELINE: String(lifelines.port), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
  const ended = await result(child as ReturnType<typeof start>);
  assert.equal(ended.code, code, `${args.join(" ")}\n${ended.all}`);
  assert.match(ended.all, text);
  return ended;
}
const changes = (baseline: string, candidate: string) => api<CodeChangeView>(`/api/evaluations/code-changes?${new URLSearchParams({ baseline, candidate })}`);
/** Makes the folder of the agent a repository with one commit. */
function commitCode() {
    const git = (...args: string[]) => { const { status, stderr } = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: directory }); assert.equal(status, 0, String(stderr)); };
    writeFileSync(path.join(directory, ".gitignore"), "*.log\nplan.json\ncases.json\n"); writeFileSync(path.join(directory, "prompt.md"), "Be kind."); writeFileSync(path.join(directory, "tools.ts"), "export {};");
    git("init", "-q"); git("add", "."); git("commit", "-qm", "first");
}

/** A call without a price, or a run nobody can price, stops everything. */
async function unpriced(steps: Step[]) {
  save(file(4));
  for (const step of steps) {
    plan({ "Order 2": step, "*": { costUsd: 0.1 } });
    const sent = calls().length;
    await expectCode(2, [...GO, "--stop-after-usd", "100"], /The cost of the last run is unknown, so the limit cannot be kept/);
    assert.equal(calls().length, sent + 2, JSON.stringify(step));
  }
}

/** Runs that prove nothing, each after the same failure. */
async function neverProved(never: ReadonlyArray<[Step, RegExp]>): Promise<void> {
  save(file(1)); plan({ "*": { output: "no" } }); await expectCode(1, GO, /Blocked/); const { proof } = await failure();
  for (const [step, text] of never) { plan({ "*": step }); assert.doesNotMatch((await prove(2, [...proof, ...GO, "--runs", "1"], text)).out, /^Fixed/m, JSON.stringify(step)); }
}

await play({
  async consent() {
    save(file(3)); plan({});
    const refused = await expectCode(2, [], /Nothing was started\. Add --allow-side-effects/, [...AGENT, "--limit", "$(touch pwned)"]);
    for (const text of ["3 cases, 3 runs of your command", "may call paid models and change real data", "There is no cost limit", process.platform === "win32" ? '"$(touch pwned)"' : "'$(touch pwned)'", directory]) assert.ok(refused.err.includes(text), text);
    for (const [args, words, text] of [[GO, [], /Put your command after --/], [GO, ["no-such-program"], /not found/], [[...GO, "--stop-after-usd", "0"], AGENT, /above 0/], [[...GO, "--runs", "11"], AGENT, /--runs/], [[...GO, "--needs", "1"], AGENT, /--needs/],
      [[...GO, "--case", "none"], AGENT, /no case with the key none/], [[...GO, "--baseline", "approved"], AGENT, /no approved baseline/], [[...GO, "--baseline", "x"], AGENT, /does not exist/], [[...GO, "--min-pass-rate", "2"], AGENT, /--min-pass-rate/], [[...GO, "--must-pass", "nope"], AGENT, /No case in this file has the must-pass tag "nope"/], [["--unknown"], AGENT, /Unknown option/]] as const) await expectCode(2, [...args], text, [...words]);
    assert.deepEqual(calls(), []); assert.deepEqual(await experiments(), []);

    // The words after -- reach the program as they were typed, also a --help, and no shell reads them.
    writeFileSync(path.join(directory, "seen.ts"), `import { appendFileSync } from "node:fs"; appendFileSync("seen.log", JSON.stringify(process.argv.slice(2)) + "\\n"); process.argv.length = 2; await import(${JSON.stringify(AGENT[2])});`);
    const words = ["--help", "$(touch pwned)", "; touch pwned", "a b", "--", "--url"];
    const passed = await expectCode(0, GO, /Passed\. All 3 cases passed/, [process.execPath, "--no-env-file", "seen.ts", ...words]);
    assert.deepEqual(lines("seen.log").map(line => JSON.parse(line) as unknown), [words, words, words]);
    assert.equal(existsSync(path.join(directory, "pwned")), false);
    // What the agent prints stays out of the report.
    assert.ok(passed.err.includes("agent says ok")); assert.equal(passed.out.includes("agent says"), false);
    // The saved name holds the program, never the options, which can carry a secret.
    assert.equal((await latest()).name.includes("--help"), false);
    assert.match(passed.err, /\/evaluations\/experiments\/[0-9a-f-]{36}/);
    save(file(2, { input: "`touch pwned` $(touch pwned); touch pwned\n\"ü\" 🙂" }));
    await expectCode(0, GO, /Passed/); assert.equal(existsSync(path.join(directory, "pwned")), false);
  },

  async asked() {
    // A person in a terminal is asked. Only a clear yes starts anything.
    save(file(1)); plan({});
    // Ends before the limit of the scenario, so that a stall shows what the terminal had printed.
    const deadline = Date.now() + childWaitMs(45_000);
    // The Enter key sends a carriage return. A Windows console does not take a line feed for it and would wait forever.
    for (const [answer, code] of [["n\r", 2], ["\r", 2], ["\u0003", 2], ["y\r", 0]] as const) {
      let shown = "", answered = false;
      // It stays open after the command, so that its last lines still arrive.
      const terminal = new Bun.Terminal({ cols: 120, rows: 40, data(terminal, data) { shown += Buffer.from(data).toString(); if (!answered && /Start 1 run\?\s*\[y\/N\]/.test(visible(shown))) { answered = true; terminal.write(answer); } } });
      terminal.unref();
      const child = Bun.spawn([...command, "eval", "exec", target, "--url", origin(), "--trace-wait", "1", "--", ...AGENT], { cwd: directory, terminal, env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PATH: process.env.PATH!, TERM: "xterm", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
      let stall = "";
      const timer = setTimeout(() => { stall = answered ? "no end after the answer" : "the question was not seen"; child.kill("SIGKILL"); }, deadline - Date.now()), ended = await child.exited;
      clearTimeout(timer); assert.equal(stall, "", JSON.stringify(shown)); assert.equal(ended, code, JSON.stringify(shown));
      await until(async () => visible(shown), text => /Nothing was started|Passed/.test(text), 10_000);
      const painted = shown; shown = visible(painted);
      assert.equal(calls().length, code ? 0 : 1, shown); assert.match(shown, code ? /Nothing was started/ : /Passed/);
      assert.equal(painted.includes("\u001b[31m"), false, "ordinary lines are not errors");
    }
  },

  async missing() {
    // The command says that all went well, and nothing proves it.
    save(file(1)); plan({ "Order 1": { trace: "none" } });
    const alone = await expectCode(1, GO, /Blocked\. 1 case could not be checked/);
    assert.match(alone.err, /Case 1: No trace arrived within 1 s/); assert.match(alone.err, /1 of 1 {2}Case 1: ended after/);
    assert.deepEqual((await latest()).partial?.missing.map(item => item.reason), ["noRun"]);
    // Whoever opens the result later reads the reason there.
    assert.match((await latest()).partial?.missing[0].detail ?? "", /No trace arrived within 1 s/);
    // The first of many stops the rest, so a wrong setup costs one run.
    save(file(3)); plan({ "*": { trace: "none" } });
    const sent = calls().length, first = await expectCode(2, GO, /The first run left nothing to check/);
    assert.equal(calls().length, sent + 1); assert.match(first.all, /2 runs did not start/); assert.match(first.out, /No decision/);
    plan({ "Order 1": { trace: "none" }, "Order 3": { trace: "none" } });
    const rest = await expectCode(1, [...GO, "--keep-going"], /Blocked\. 2 cases could not be checked/);
    assert.match(rest.err, /2 runs could not be checked:\n {2}Case 1: No trace.*\n {2}Case 3: No trace/); assert.match(rest.out, /passed {2}Case 2/);
  },

  async unnamed() {
    // An agent may name its own runs. The trace still belongs to this one.
    save(file(1)); plan({ "Order 1": { ownId: "mine" } });
    await expectCode(0, GO, /Passed/);
    // One that never uses OTEL_RESOURCE_ATTRIBUTES sent a trace, but nobody can say for which run.
    writeFileSync(path.join(directory, "bare.ts"), `delete process.env.OTEL_RESOURCE_ATTRIBUTES; await import(${JSON.stringify(AGENT[2])});`); plan({});
    await expectCode(1, GO, /Another trace came in without this run's name.*set runphantom\.event\.id to the value of RUNPHANTOM_RUN_ID/, [process.execPath, "--no-env-file", "bare.ts"]);
  },

  async mixed() {
    // Both cases write into one trace. The second would be judged by the steps of the first as well.
    const shared = "0123456789abcdef0123456789abcdef";
    save(file(2, { rules: [isOk, noTool] })); plan({ "Order 1": { traceId: shared, tool: "refund" }, "Order 2": { traceId: shared } });
    const both = await expectCode(1, [...GO, "--keep-going"], /Blocked/);
    assert.match(both.err, /Case 2: The trace also belongs to another run/);
    assert.equal(/passed {2}Case/.test(both.out), false, both.out);
    // One step of an earlier run is enough, whatever the others say.
    plan({ "Order 2": { borrows: true } }); assert.match((await expectCode(1, [...GO, "--keep-going"], /Blocked/)).err, /Case 2: The trace also belongs to another run/);
    // The same trace again in a later command: an earlier run can never answer for this one.
    save(file(1, { rules: [isOk] })); plan({ "*": { traceId: shared } });
    await expectCode(1, GO, /Case 1: The trace also belongs to another run/);
  },

  async earlier() {
    save(file(1));
    // An earlier trace without any ID, taken up again.
    const old = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", at = String(BigInt(Date.now() - 60_000) * 1_000_000n);
    await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: old, spanId: "bbbbbbbbbbbbbbbb", name: "refund", startTimeUnixNano: at, endTimeUnixNano: at }] }] }] });
    plan({ "*": { traceId: old } }); await expectCode(1, GO, /from before the command started/);
    // Steps that were recorded before this start, sent now under its ID.
    plan({ "*": { startedMsAgo: 60_000 } }); await expectCode(1, GO, /from before the command started/);
  },

  async several() {
    save(file(1));
    plan({ "*": { trace: "twice" } }); await expectCode(1, GO, /More than one trace arrived/);
    // Also when the second one has a name of its own.
    plan({ "*": { trace: "renamed" } }); await expectCode(1, GO, /More than one trace arrived/);
    // Also when only its spans name this run, and not all of them.
    save(file(1, { rules: [isOk, noTool] })); plan({ "*": { trace: "disguised" } }); await expectCode(1, GO, /More than one trace arrived/);
  },

  async foreign() {
    save(file(1));
    // The answer to another question is no answer to this one.
    plan({ "*": { input: "Order 9" } }); await expectCode(1, GO, /Case 1: Its trace must record exactly the text from standard input/); assert.equal((await latest()).results[0].inputMatch, "mismatch");
    // A shell that already belongs to a trace would join every case to it.
    writeFileSync(path.join(directory, "join.ts"), `const parent = process.env.TRACEPARENT; if (parent) { await Bun.write("plan.json", JSON.stringify({ "*": { traceId: parent.split("-")[1] } })); } await import(${JSON.stringify(AGENT[2])});`);
    save(file(2)); plan({});
    await expectCode(0, GO, /Passed/, [process.execPath, "--no-env-file", "join.ts"], { TRACEPARENT: `00-${"c".repeat(32)}-${"d".repeat(16)}-01` });
  },

  async late() {
    // The command has ended before its trace arrives. It is waited for and judged by what it shows.
    save(file(1, { rules: [isOk, noTool] })); plan({ "*": { trace: "late" } });
    await expectCode(0, ["--allow-side-effects", "--trace-wait", "10"], /Passed/);
    plan({ "*": { trace: "late", tool: "refund" } }); await expectCode(1, ["--allow-side-effects", "--trace-wait", "10"], /Blocked\. 1 case failed/);
  },

  async collected() {
    // Sent by something else, long after everything here has ended, as a collector does.
    writeFileSync(path.join(directory, "collect.ts"), `await Bun.write("id.log", process.env.RUNPHANTOM_RUN_ID);`); save(file(1));
    for (const [wait, delay, code] of [[5, 1_500, 0], [0, 4_000, 1]] as const) {
      rmSync(path.join(directory, "id.log"), { force: true });
      const child = start(["--allow-side-effects", "--trace-wait", String(wait)], [process.execPath, "--no-env-file", "collect.ts"]);
      const [event] = await until(async () => lines("id.log"), items => items.length === 1), at = String(BigInt(Date.now()) * 1_000_000n);
      await Bun.sleep(delay);
      await api("/v1/traces", 200, { resourceSpans: [{ resource: { attributes: [{ key: "runphantom.event.id", value: { stringValue: event } }] }, scopeSpans: [{ spans: [{ traceId: crypto.randomUUID().replaceAll("-", ""), spanId: "abababababababab", name: "Agent", status: { code: 1 }, startTimeUnixNano: at, endTimeUnixNano: at,
        attributes: Object.entries({ "runphantom.span.kind": "agent_root", "runphantom.input": "Order 1", "runphantom.output": "ok" }).map(([key, stringValue]) => ({ key, value: { stringValue } })) }] }] }] });
      const ended = await result(child); assert.equal(ended.code, code, ended.all);
    }
    // A trace that was there in time counts without any wait.
    plan({}); await expectCode(0, ["--allow-side-effects", "--trace-wait", "0"], /Passed/);
  },

  async patient() {
    // Another part of the trace comes after a pause that looks like the end. A wait that somebody asked for is used in full.
    save(file(1, { rules: [isOk, noTool] })); plan({});
    const known = new Set((db().query("SELECT id FROM runs").all() as Array<{ id: string }>).map(row => row.id));
    const patient = start(["--allow-side-effects", "--trace-wait", "5"]);
    const [traceId] = await until(async () => (db().query("SELECT id FROM runs").all() as Array<{ id: string }>).map(row => row.id).filter(id => !known.has(id)), ids => ids.length === 1);
    await Bun.sleep(3_500);
    const later = String(BigInt(Date.now()) * 1_000_000n);
    await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId, spanId: "cdcdcdcdcdcdcdcd", name: "refund", startTimeUnixNano: later, endTimeUnixNano: later, attributes: Object.entries({ "ai.operationId": "ai.toolCall", "ai.toolCall.name": "refund", "ai.toolCall.args": "{}", "ai.toolCall.result": "{}" }).map(([key, stringValue]) => ({ key, value: { stringValue } })) }] }] }] });
    const whole = await result(patient); assert.equal(whole.code, 1, whole.all); assert.match(whole.out, /Blocked\. 1 case failed/);
  },

  async after() {
    // A step that comes after the grading leaves no decision.
    save(file(1)); plan({ "*": [{}, { hang: true }] });
    const child = start([...GO, "--runs", "2", "--call-timeout", "4"]), saved = await until(experiments, items => items[0]?.batch?.passes === 2 && items[0].status === "completed", 20_000);
    const { runId } = (await experiment(saved[0].id)).results[0], now = String(BigInt(Date.now()) * 1_000_000n);
    await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: runId, spanId: "eeeeeeeeeeeeeeee", name: "refund", startTimeUnixNano: now, endTimeUnixNano: now }] }] }] });
    const ended = await result(child); assert.equal(ended.code, 2, ended.all); assert.match(ended.err, /The trace of 1 case changed after grading: Case 1\. Run again with a longer --trace-wait/);
    // The saved result says so as well, for everyone who opens it later.
    assert.equal((await experiment(saved[0].id)).verdict, "inconclusive");
  },

  async broken() {
    const never: Rule = { kind: "output", operation: "notContains", value: "refunded" };
    save({ ...file(1), cases: file(1).cases.map(item => ({ ...item, rules: [noTool, never] })) });
    for (const [modelEnds, why] of [["failed", /The last model call failed/], ["length", /The reply was cut off/]] as const) {
      plan({ "*": { output: "Sorry, please try again later.", modelEnds } });
      const { all } = await expectCode(1, GO, why);
      assert.doesNotMatch(all, /Passed/);
      assert.equal((await latest()).verdict, "inconclusive");
    }
    plan({});
    await expectCode(0, GO, /Passed/);
  },
  async failing() {
    // The trace of case 2 looks perfect, but the command itself failed.
    save(file(3)); plan({ "Order 2": { exit: 7 } });
    const failed = await expectCode(1, GO, /Blocked\. 1 case could not be checked/);
    assert.match(failed.err, /2 of 3 {2}Case 2: ended with exit code 7/); assert.match(failed.err, /1 run could not be checked:\n {2}Case 2: The command ended with exit code 7/);
    assert.match(failed.out, /unknown {2}Case 2 \(no usable run\)/);
    const { summary, verdict } = await latest(); assert.deepEqual([summary.total, summary.pass, summary.inconclusive, verdict], [3, 2, 1, "inconclusive"]);
    // A failure that the trace proves stays a failure.
    plan({ "Order 2": { exit: 7, output: "no" } }); assert.match((await expectCode(1, GO, /Blocked\. 1 case failed/)).out, /FAILED {2}Case 2\n {10}\S/);
  },

  async hopeless() {
    save(file(3));
    // A first run that fails without a proven reason would fail in the same way every time.
    plan({ "Order 1": { exit: 3 } }); const sent = calls().length;
    await expectCode(2, GO, /The first run left nothing to check\. The command ended with exit code 3\.[^]*2 runs did not start/); assert.equal(calls().length, sent + 1);
  },

  async hanging() {
    save(file(3));
    // One that takes too long is stopped with everything it started, and is unknown.
    plan({ "Order 2": { hang: true } });
    const slow = await expectCode(1, [...GO, "--call-timeout", "3"], /Case 2: The command was stopped at its time limit\. No trace/);
    assert.match(slow.err, /Case 2: stopped at the limit of 3 s/); assert.equal(children().length, 2); await allEnd();
  },

  async cost() {
    save(file(4)); plan({ "*": { costUsd: 0.4 } });
    const over = await expectCode(2, [...GO, "--stop-after-usd", "0.5"], /The captured cost of 0\.80 USD reached the limit of 0\.5 USD\. 2 runs did not start/);
    assert.equal(calls().length, 2); assert.match(over.err, /The run in progress can go over/); assert.match(over.out, /No decision\. Only 2 of 4 cases were run/);
  },

  async costOfPasses() {
    // The limit holds across passes as well.
    save(file(1)); plan({ "*": { costUsd: 1 } });
    await expectCode(2, [...GO, "--runs", "3", "--stop-after-usd", "2"], /Some passes of this batch are missing[^]*1 run did not start/);
  },

  async costInPass() {
    // In the middle of a pass, what is known stays known.
    save(file(2)); plan({ "Order 1": { costUsd: 0.1, output: "no" }, "*": { costUsd: 0.1 } });
    const middle = await expectCode(2, [...GO, "--runs", "2", "--stop-after-usd", "0.3"], /1 run did not start/); assert.match(middle.out, /FAILED {2}Case 1/); assert.doesNotMatch(middle.out, /not consistent/);
  },

  async costSum() {
    // Added as decimals: 0.7 and 0.1 are 0.8, and not a little less.
    save(file(3)); plan({ "Order 1": { costUsd: 0.7 }, "*": { costUsd: 0.1 } });
    await expectCode(2, [...GO, "--stop-after-usd", "0.8"], /reached the limit of 0\.8 USD\. 1 run did not start/);
  },

  async prices() {
    // List prices fill in what a trace does not report. An unknown cost of the last run stops nothing, but it is named.
    save(file(2)); plan({ "Order 1": { model: { name: "gpt-4o-mini", input: 1_000_000, output: 0 } }, "Order 2": { costUsd: null } });
    const priced = await expectCode(0, [...GO, "--stop-after-usd", "5"], /Passed/);
    assert.match(priced.err, /Case 1: ended after .*, 0\.15 USD, 0\.15 USD so far/); assert.match(priced.err, /Case 2: ended after .*, cost unknown/);
  },

  unpriced: () => unpriced([{ costUsd: null }, { silent: true }]),
  unproven: () => unpriced([{ trace: "none" }, { model: { name: "nobody-knows-this-model", input: 10, output: 10 } }]),

  async stopped() {
    save(file(3)); plan({ "Order 2": { hang: true } });
    const child = start(GO);
    await until(async () => children().length, value => value === 2, 20_000);
    child.kill("SIGINT");
    const ended = await result(child);
    if (process.platform !== "win32") { assert.equal(ended.code, 2, ended.all); assert.match(ended.err, /Stopped after 1 of 3 runs\. No result was saved/); }
    await allEnd(); assert.deepEqual(calls(), ["Order 1", "Order 2"]); assert.deepEqual(await experiments(), []);
    // In the second pass: the first stays saved, but it can never look like a finished batch.
    forget(); save(file(1)); plan({ "*": [{}, { hang: true }] });
    const second = start([...GO, "--runs", "2"]);
    await until(async () => children().length, value => value === 4, 20_000);
    second.kill("SIGINT"); await result(second); await allEnd();
    const [{ id }] = await experiments(), report = await api<EvaluationReport>(`/api/evaluations/experiments/${id}/report`);
    assert.deepEqual([report.gate.pass, report.gate.decision], [false, "noDecision"]);
  },

  async interrupted() {
    // While the results are being checked.
    save(file(1)); plan({ "*": { trace: "none" } });
    const waiting = start(GO), before = calls().length, count = (await experiments()).length;
    await until(async () => calls().length, value => value === before + 1); await Bun.sleep(500);
    waiting.kill("SIGINT"); await result(waiting);
    // Windows ends the command at once, so nobody tells the daemon, and it finishes checking what had already run.
    if (process.platform === "win32") return;
    // Longer than the daemon would have waited. It must have given up as well.
    await Bun.sleep(4_000); assert.equal((await experiments()).length, count);
    // An agent that ignores the request ends with the second keypress.
    writeFileSync(path.join(directory, "stubborn.ts"), `process.on("SIGTERM", () => {}); ${holdLifeline(lifelines.port, "stubborn")} (await import("node:fs")).appendFileSync("children.log", process.pid + "\\n"); setInterval(() => {}, 1000);`);
    const known = children().length, stubborn = start(GO, [process.execPath, "--no-env-file", "stubborn.ts"]);
    await until(async () => children().length, value => value === known + 1);
    stubborn.kill("SIGINT"); await Bun.sleep(150); stubborn.kill("SIGINT");
    assert.equal((await result(stubborn)).code, 2); await allEnd();
    // Ctrl+\\ ends this command at once. Its own one is in another session and has to go with it.
    const quit = start(GO, [process.execPath, "--no-env-file", "stubborn.ts"]), more = children().length;
    await until(async () => children().length, value => value === more + 1); quit.kill("SIGQUIT"); await result(quit); await allEnd();
  },

  async passes() {
    const value = file(2, {}, { gate: { minPassRate: 1, mustPassTags: [] } }); value.cases[1].tags = ["money"]; save(value);
    const flaky: Step[] = [{}, { output: "no" }, {}]; plan({ "Order 1": flaky });
    assert.match((await expectCode(0, [...GO, "--runs", "3", "--needs", "2"], /Passed/)).out, /passed {2}Case 1 \(2 of 3 runs passed\)/);
    forget();
    // The first pass was clean. Every pass decides.
    const output = path.join(directory, "report.json"), before = calls().length; writeFileSync(output, "mine");
    // A path that cannot be used is found before anything is paid for.
    await expectCode(2, [...GO, "--output", output], /because it exists/); await expectCode(2, [...GO, "--output", path.join(directory, "none", "r.json")], /folder that exists/); assert.equal(calls().length, before); rmSync(output); plan({ "Order 1": flaky });
    await expectCode(1, [...GO, "--runs", "3", "--output", output], /Blocked/);
    const report = JSON.parse(readFileSync(output, "utf8")) as EvaluationReport; assert.deepEqual([report.gate.decision, report.summary.fail], ["blocked", 1]);
  },

  async baseline() {
    save(file(2));
    // An earlier experiment as the baseline.
    plan({}); await expectCode(0, GO, /Passed/); const baseline = (await experiments())[0].id;
    plan({ "Order 2": { output: "no" } }); await expectCode(1, [...GO, "--baseline", baseline], /Blocked\. 1 regression/);
    // The approved one as a file, on a machine that has never seen this dataset.
    await expectCode(2, [...GO, "--baseline", "file"], /There is no baseline file at/);
    const { datasetId, datasetVersion: version } = await experiment(baseline); await api(`/api/evaluations/datasets/${datasetId}/baselines`, 201, { version, experimentId: baseline });
    const saved = Bun.spawn([...command, "eval", "baseline", target, "--apply", "--url", origin()], { cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PATH: process.env.PATH!, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
    assert.equal(await saved.exited, 0, await new Response(saved.stderr).text());
    await api(`/api/evaluations/datasets/${datasetId}`, 204, undefined, "DELETE");
    const compared = await expectCode(1, [...GO, "--baseline", "file"], /Blocked\. 1 regression/); assert.match(compared.out, /Baseline: .*cases\.baseline\.json, approved/);
    plan({}); await expectCode(0, [...GO, "--baseline", "file"], /no result got worse/);
  },

  async chosen() {
    const value = save(file(2));
    // Some cases only: never a release.
    plan({}); const some = await expectCode(2, [...GO, "--case", "case-2"], /No decision\. Only 1 of 2 cases were run/); assert.match(some.out, /not run {2}Case 1/); assert.match(some.err, /1 case of 2, 1 run/);
    // A case without an input is named, never started and never forgotten.
    delete value.cases[0].input; save(value); const sent = calls().length;
    const silent = await expectCode(1, [...GO, "--apply"], /1 case has no input and cannot be run: Case 1/); assert.equal(calls().length, sent + 1); assert.match(silent.out, /unknown {2}Case 1/);
  },

  async background() {
    // It is over before the next run starts, and its time does not count as the command's.
    save(file(1)); plan({ "*": { background: true } }); assert.match((await expectCode(0, [...GO, "--call-timeout", "3"], /Passed/)).err, /left in the background/); await allEnd();
    // A service leaves the session of its parent, and may hide where it came from.
    if (process.platform === "linux") { plan({ "*": { background: "service" } }); assert.match((await expectCode(0, GO, /Passed/)).err, /left in the background/); await allEnd(); }
  },

  async code() {
    save(file(2)); plan({});
    // Without a repository nothing is claimed about the code.
    assert.match((await expectCode(0, GO, /Passed/)).err, /The code version is not recorded\. The agent's folder is not in a Git repository/);
    const bare = (await experiments())[0].id;
    commitCode();
    assert.match((await expectCode(0, GO, /Passed/)).err, /Code: commit [0-9a-f]{7}\./); const baseline = (await experiments())[0].id;
    // The comparison names exactly what was edited, for every page that asks.
    writeFileSync(path.join(directory, "prompt.md"), "Be brief."); writeFileSync(path.join(directory, "new.ts"), "");
    const edited = await expectCode(0, [...GO, "--baseline", baseline], /Passed/); assert.match(edited.err, /with uncommitted changes/); assert.match(edited.err, /2 files changed since the baseline: prompt\.md, new\.ts/);
    const candidate = (await experiments())[0].id, view = await changes(baseline, candidate);
    assert.deepEqual([view.status, view.complete, view.files.map(item => [item.path, item.change])], ["changed", true, [["prompt.md", "changed"], ["new.ts", "added"]]]);
    assert.equal(JSON.stringify(db().query("SELECT record FROM code_versions").all()).includes("Be brief"), false);
    assert.equal((await changes(bare, candidate)).status, "notRecorded");
    assert.match((await expectCode(0, [...GO, "--baseline", candidate], /Passed/)).err, /No files changed since the baseline/);
  },

  async proved() {
    save(file(2)); plan({ "Order 2": { output: "no" } }); await expectCode(1, GO, /Blocked/);
    const { experiment: failed, proof } = await failure(), [original] = failed.results.filter(item => item.status === "fail"), sent = calls().length;
    // Without a command it says who can run it and how, and starts nothing.
    const told = await prove(2, proof, /Your own command \(\S+ command-agent\.ts\) made this run, so only you can start it again/, []);
    assert.match(told.err, new RegExp(`(?:/bin/runphantom-dev|\\\\src\\\\index\\.ts)" eval prove --experiment ${failed.id} --case ${original.caseId} --url http://127\\.0\\.0\\.1:\\d+ -- YOUR_COMMAND\\n`)); assert.doesNotMatch(told.err, /setup-agent-replay/);
    // The same consent as for the first run, and wrong options are found before anything starts.
    const asked = await prove(2, proof, /Nothing was started\. Add --allow-side-effects/);
    for (const text of ["Case 2: 5 runs of your command", "may call paid models and change real data", "side effects can happen 5 times", "There is no cost limit", directory]) assert.ok(asked.err.includes(text), text);
    await prove(2, [...proof, ...GO], /no-such-program.*not found/, ["no-such-program"]); await prove(2, [...proof, ...GO], /Replace YOUR_COMMAND with the command/, ["YOUR_COMMAND"]); await prove(2, ["--experiment", crypto.randomUUID(), "--case", original.caseId, ...GO], /was not found on this machine/); await prove(2, [...proof, "--stop-after-usd", "1"], /needs your command after --/, []);
    await prove(2, ["--experiment", failed.id, "--case", failed.results[0].caseId, ...GO], /did not fail a check/);
    await prove(2, ["--experiment", failed.id, "--case", "nobody", ...GO], /No case nobody has a result in this experiment\. .*Check my fix/);
    const keyed = await prove(2, ["--experiment", failed.id, "--case", "case-2"], /Your own command/, []); assert.ok(keyed.err.includes(`--case ${original.caseId} `), keyed.err);
    assert.equal(calls().length, sent);
  },

  async provedFix() {
    save(file(2)); plan({ "Order 2": { output: "no" } }); await expectCode(1, GO, /Blocked/);
    const { experiment: failed, proof } = await failure(), [original] = failed.results.filter(item => item.status === "fail"), sent = calls().length;
    // Still broken, then broken once, then fixed. Only the failed case runs, on the input that failed.
    await prove(1, [...proof, ...GO, "--runs", "2"], /Still failing 2 of 2/); assert.deepEqual(calls().slice(sent), ["Order 2", "Order 2"]);
    forget(); plan({ "Order 2": [{}, { output: "no" }] }); await prove(1, [...proof, ...GO, "--runs", "2"], /Still failing 1 of 2/);
    plan({}); const fixed = await prove(0, [...proof, ...GO, "--runs", "2"], /Fixed 2 of 2/); assert.match(fixed.err, /Run 2 of 2: passed {2}http/);
    // The page of the failed run shows the same answers.
    const checks = async () => (await api<FixLoopOverview>(`/api/evaluations/fix-checks?runId=${original.runId}`)).checks;
    assert.deepEqual((await checks()).map(item => item.result.headline), ["Fixed 2 of 2", "Still failing 1 of 2", "Still failing 2 of 2"]);
    // The key in the dataset file names the same case, and the record keeps its ID.
    await prove(0, ["--experiment", failed.id, "--case", "case-2", ...GO, "--runs", "1"], /Fixed 1 of 1/);
    assert.deepEqual((await checks())[0].source, { kind: "experiment", experimentId: failed.id, caseId: original.caseId });
  },

  async provedLater() {
    // The checks that failed decide, also when the dataset asks for something else by now.
    const value = save(file(2)); plan({ "Order 2": { output: "no" } }); await expectCode(1, GO, /Blocked/); const { proof } = await failure();
    save({ ...value, cases: value.cases.map(item => ({ ...item, rules: [noTool] })) }); await expectCode(0, [...GO, "--apply"], /Passed/); const latestFull = (await latest()).id;
    await prove(1, [...proof, ...GO, "--runs", "1"], /Still failing 1 of 1/);
    plan({}); await prove(0, [...proof, ...GO, "--runs", "1"], /Fixed 1 of 1/);
    // One case decides no release.
    const [row] = await api<Array<{ latestExperimentId: string }>>("/api/evaluations/overview"); assert.equal(row.latestExperimentId, latestFull);
    // Runs that were not made to prove this failure are no proof, even of the same case, and neither is a name that nobody knows.
    save({ ...value, cases: value.cases.slice(1) }); await expectCode(0, [...GO, "--apply"], /Passed/); const other = (await latest()).batch!.id, source = { kind: "experiment", experimentId: proof[1], caseId: proof[3] };
    await api("/api/evaluations/fix-checks/command", 409, { source, commandId: other }); await api("/api/evaluations/fix-checks/command", 404, { source, commandId: crypto.randomUUID() });
  },

  async provedAlone() {
    // The only case of a dataset is all of it, and its proof still decides no release, whatever it finds.
    const value = save(file(1)); plan({}); await expectCode(0, GO, /Passed/); const good = await latest();
    await api(`/api/evaluations/datasets/${good.datasetId}/baselines`, 201, { version: good.datasetVersion, experimentId: good.id });
    plan({ "*": { output: "no" } }); await expectCode(1, GO, /Blocked/); const { proof, experiment: failed } = await failure();
    const gate = async () => { const [row] = await api<Array<{ latestExperimentId: string; gate: string | null; outdated: boolean; trend: unknown[] }>>("/api/evaluations/overview"); return [row.latestExperimentId, row.gate, row.outdated, row.trend.length]; };
    const before = await gate(); assert.deepEqual(before, [failed.id, "blocked", false, 2]);
    plan({}); await prove(0, [...proof, ...GO, "--runs", "2"], /Fixed 2 of 2/); assert.deepEqual(await gate(), before);
    // Neither does its own report, and nobody can approve it as the baseline.
    await prove(0, [...proof, ...GO, "--runs", "1"], /Fixed 1 of 1/); const single = await latest(), report = await api<EvaluationReport>(`/api/evaluations/experiments/${single.id}/report?baseline=${good.id}`);
    assert.deepEqual([report.gate.pass, report.gate.decision], [false, "noDecision"]); assert.match(report.gate.reasons.join(" "), /proof of a fix cannot decide a release/);
    assert.match((await api<{ error: string }>(`/api/evaluations/datasets/${good.datasetId}/baselines`, 409, { version: single.datasetVersion, experimentId: single.id, acceptFailures: true })).error, /proof of a fix only repeats one failed case/);
    assert.deepEqual(await gate(), before);
    // A proof of the old failure does not make a newer result look out of date either.
    save({ ...value, cases: value.cases.map(item => ({ ...item, rules: [...item.rules, noTool] })) }); await expectCode(0, [...GO, "--apply"], /Passed/); const now = await gate(); assert.deepEqual(now.slice(1, 3), ["noDecision", false]);
    plan({ "*": { output: "no" } }); await prove(1, [...proof, ...GO, "--runs", "1"], /Still failing 1 of 1/); assert.deepEqual(await gate(), now);
  },

  async unprovable() { await neverProved([[{ trace: "none" }, /No trace arrived/], [{ trace: "twice" }, /More than one trace/], [{ exit: 7 }, /exit code 7/], [{ input: "Order 9" }, /exactly the text from standard input/]]); },
  async unprovableEnd() { await neverProved([[{ output: "" }, /without a reply/], [{ trace: "unended" }, /Could not check/], [{ modelEnds: "failed" }, /The last model call failed/], [{ modelEnds: "length" }, /The reply was cut off/]]); },

  async unprovableRest() {
    save(file(1)); plan({ "*": { output: "no" } }); await expectCode(1, GO, /Blocked/); const { proof } = await failure();
    // The first run that proves nothing stops the rest.
    forget(); plan({ "*": [{}, { trace: "none" }] }); const second = await prove(2, [...proof, ...GO, "--runs", "4"], /This run left nothing to check[^]*2 runs did not start/); assert.equal(calls().length, 2); assert.doesNotMatch(second.all, /--keep-going/); assert.match(second.out, /Could not check 3 of 4/);
    plan({ "*": { trace: "none" } }); const sent = calls().length; await prove(2, [...proof, ...GO, "--runs", "4"], /3 runs did not start/); assert.equal(calls().length, sent + 1);
  },

  async unprovableCost() {
    save(file(1)); plan({ "*": { output: "no" } }); await expectCode(1, GO, /Blocked/); const { proof } = await failure();
    plan({ "*": { costUsd: 0.4 } }); const sent = calls().length, dear = await prove(2, [...proof, ...GO, "--runs", "4", "--stop-after-usd", "0.5"], /The captured cost of 0\.80 USD reached the limit/); assert.equal(calls().length, sent + 2); assert.match(dear.out, /Could not check 2 of 4/);
    // An edit while it runs leaves a run that is not about one version.
    commitCode(); plan({ "*": { edits: "tools.ts" } }); assert.doesNotMatch((await prove(2, [...proof, ...GO, "--runs", "1"], /tools\.ts/)).out, /^Fixed/m);
  },

  async provedUntil() {
    save(file(1)); plan({ "*": { output: "no" } }); await expectCode(1, GO, /Blocked/); const { proof, experiment: failed } = await failure();
    plan({}); await prove(0, [...proof, ...GO, "--runs", "1"], /Fixed 1 of 1/);
    // A step that arrives afterwards takes the answer back.
    const headline = async () => (await api<FixLoopOverview>(`/api/evaluations/fix-checks?runId=${failed.results[0].runId}`)).checks[0].result.headline, now = String(BigInt(Date.now()) * 1_000_000n);
    assert.equal(await headline(), "Fixed 1 of 1");
    await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: (await latest()).results[0].runId, spanId: "eeeeeeeeeeeeeeee", name: "refund", startTimeUnixNano: now, endTimeUnixNano: now }] }] }] });
    assert.equal(await headline(), "Could not check 1 of 1");
  },

  async edited() {
    save(file(2)); plan({}); commitCode();
    await expectCode(0, GO, /Passed/); const baseline = (await experiments())[0].id;
    // An edit while the command runs, also one that is taken back, leaves runs that are not about one version.
    plan({ "Order 1": { edits: "tools.ts" } }); const sent = calls().length;
    await expectCode(2, GO, /Files changed while your command ran: tools\.ts\. [^]*\.gitignore\. 1 run did not start/); assert.equal(calls().length, sent + 1);
    assert.equal((await changes(baseline, (await experiments())[0].id)).status, "notRecorded");
    // After the last run nothing is left to stop. That run proves nothing, for the command and for everyone who opens the result.
    const report = path.join(directory, "report.log"); plan({ "Order 2": { edits: "tools.ts" } });
    await expectCode(1, [...GO, "--output", report], /Files changed while your command ran: tools\.ts[^]*Case 2: Your code was not the same before and after this run/);
    assert.equal((JSON.parse(readFileSync(report, "utf8")) as EvaluationReport).gate.pass, false); assert.equal((await latest()).verdict, "inconclusive");
  },

  async logged() {
    // What this command prints may go to a file in the same folder.
    save(file(2)); writeFileSync(path.join(directory, ".gitignore"), "*.log\nplan.json\ncases.json\n");
    for (const args of [["init", "-q"], ["add", ".gitignore"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first"]]) assert.equal(spawnSync("git", args, { cwd: directory }).status, 0);
    const folder = path.join(directory, "agent"); mkdirSync(folder);
    for (const cwd of [directory, folder]) {
      const log = openSync(path.join(cwd, "run.txt"), "w");
      const logged = Bun.spawn([...command, "eval", "exec", target, "--url", origin(), ...GO, "--", ...AGENT], { cwd, stdin: "ignore", stdout: log, stderr: log, env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PATH: process.env.PATH!, LIFELINE: String(lifelines.port), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
      assert.equal(await logged.exited, 0, readFileSync(path.join(cwd, "run.txt"), "utf8")); closeSync(log);
    }
  },

  async unreadable() {
    const git = (cwd: string, ...args: string[]) => { const { status, stderr } = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd }); assert.equal(status, 0, String(stderr)); };
    save(file(2)); plan({}); writeFileSync(path.join(directory, ".gitignore"), "*.log\nplan.json\ncases.json\n"); git(directory, "init", "-q"); git(directory, "add", ".gitignore"); git(directory, "commit", "-qm", "first");
    // A repository that cannot be read any more proves nothing about the code.
    writeFileSync(path.join(directory, "hide.ts"), `const { renameSync } = await import("node:fs"); renameSync(".git", "gone.log"); await import(${JSON.stringify(AGENT[2])});`);
    await expectCode(2, GO, /Your code could not be read again after this run[^]*1 run did not start/, [process.execPath, "--no-env-file", "hide.ts"]);
    renameSync(path.join(directory, "gone.log"), path.join(directory, ".git"));
    // What is not covered is said before anything runs, and again when two results are compared.
    const inner = path.join(directory, "lib"); mkdirSync(inner); git(inner, "init", "-q"); writeFileSync(path.join(inner, "a.md"), "a"); git(inner, "add", "."); git(inner, "commit", "-qm", "inner");
    assert.match((await expectCode(0, GO, /Passed/)).err, /nested repositories[^]*are not covered/);
    assert.match((await expectCode(0, [...GO, "--baseline", (await experiments())[0].id], /Passed/)).err, /it is not known whether the code changed since the baseline/);
  },

  async judged() {
    // Windows cannot check who owns the file of a local judge.
    if (process.platform === "win32") return;
    const judge = localJudge();
    try {
      await expectCode(2, GO, /use a model judge\. Add --allow-judges/); assert.equal(calls().length + judge.asked, 0);
      assert.match((await expectCode(0, [...GO, ...allowJudge(2)], /Passed/)).err, /Up to 2 judge calls, not priced\./); assert.equal(judge.asked, 2);
      // One limit covers all runs. Without judge calls for the last one there is no decision.
      await expectCode(2, [...GO, ...allowJudge(2), "--runs", "2"], /The limit for judge calls was reached before the last run/); assert.equal(judge.asked, 4);
      await expectCode(0, [...GO, ...allowJudge(4), "--runs", "2"], /Passed/); assert.equal(judge.asked, 8);
      judge.verdict = "no"; await expectCode(1, [...GO, ...allowJudge(2)], /Blocked\. 2 cases failed/);
    } finally { await judge.stop(); }
  },

  async judgedProof() {
    // Windows cannot check who owns the file of a local judge.
    if (process.platform === "win32") return;
    const judge = localJudge();
    try {
      judge.verdict = "no"; await expectCode(1, [...GO, ...allowJudge(2)], /Blocked\. 2 cases failed/);
      // The proof of a fix asks the same judge, with a permission of its own.
      const { proof } = await failure(), sent = calls().length, before = Number(judge.asked); judge.verdict = "yes";
      await prove(2, [...proof, ...GO, "--runs", "2"], /A check uses a model judge\. Add --allow-judges/); await prove(2, [...proof, ...GO, "--runs", "2", "--allow-judges"], /cost limit/); assert.deepEqual([calls().length, judge.asked], [sent, before]);
      await prove(0, [...proof, ...GO, "--runs", "2", "--allow-judges", "--max-judge-cost-usd", "0"], /Fixed 2 of 2/); assert.deepEqual([calls().length, judge.asked], [sent + 2, before + 2]);
      // Without an answer of the judge no other run can prove anything either.
      const again = calls().length; judge.silent = true; await prove(2, [...proof, ...GO, "--runs", "3", "--allow-judges", "--max-judge-cost-usd", "0"], /Run 1 could not be checked\.[^]*2 runs did not start/); assert.equal(calls().length, again + 1);
    } finally { await judge.stop(); }
  },

  async environment() {
    // What the shell gave, not what Bun read from a file in this folder and changed on the way.
    save(file(1)); plan({}); writeFileSync(path.join(directory, ".env"), "SHOP_PASS=pa$word9\nSHOP_SHELL=file\n"); writeFileSync(path.join(directory, ".env.development"), "SHOP_WHO=dev\n");
    writeFileSync(path.join(directory, "seen.ts"), `await Bun.write("env.json", JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => /^SHOP_|^http_proxy$|^HTTP_PROXY$/.test(name))))); await import(${JSON.stringify(AGENT[2])});`);
    // The proxy does not exist, so a request to this machine that took it would fail.
    const child = Bun.spawn([...command.filter(word => word !== "--no-env-file"), "eval", "exec", target, "--url", origin(), ...GO, "--", process.execPath, "--no-env-file", "seen.ts"], { cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PATH: process.env.PATH!, LIFELINE: String(lifelines.port), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), SHOP_SHELL: "shell", HTTP_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9" } });
    const ended = await result(child); assert.equal(ended.code, 0, ended.all);
    const seen = JSON.parse(readFileSync(path.join(directory, "env.json"), "utf8")) as Record<string, string>;
    assert.equal(seen.SHOP_SHELL, "shell"); assert.equal("SHOP_PASS" in seen, false); assert.equal("SHOP_WHO" in seen, false); assert.equal(seen.HTTP_PROXY ?? seen.http_proxy, "http://127.0.0.1:9");
  },

  async resent() {
    // The same step again, with the same times and another answer. Only its content shows the change.
    save(file(1)); plan({ "*": [{}, { hang: true }] });
    const child = start([...GO, "--runs", "2", "--call-timeout", "4"]), saved = await until(experiments, items => items[0]?.batch?.passes === 2 && items[0].status === "completed", 20_000);
    const { runId } = (await experiment(saved[0].id)).results[0], root = db().query("SELECT id,start_time_ms started,end_time_ms ended FROM spans WHERE run_id=? AND parent_span_id IS NULL").get(runId) as { id: string; started: number; ended: number };
    const at = (ms: number) => String(BigInt(ms) * 1_000_000n);
    await api("/v1/traces", 200, { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: runId, spanId: root.id, name: "Agent", kind: 1, status: { code: 1 }, startTimeUnixNano: at(root.started), endTimeUnixNano: at(root.ended),
      attributes: Object.entries({ "runphantom.span.kind": "agent_root", "runphantom.input": "Order 1", "runphantom.output": "no" }).map(([key, stringValue]) => ({ key, value: { stringValue } })) }] }] }] });
    const ended = await result(child); assert.equal(ended.code, 2, ended.all); assert.match(ended.err, /changed after grading: Case 1/);
  },

  async kept() {
    // Nobody can delete the dataset under a running command.
    save(file(1)); plan({ "*": { hang: true } });
    const child = start([...GO, "--call-timeout", "3"]);
    await until(async () => children().length, value => value === 2, 20_000);
    const [{ id }] = await api<Array<{ id: string }>>("/api/evaluations/datasets"); await api(`/api/evaluations/datasets/${id}`, 409, undefined, "DELETE");
    assert.equal((await result(child)).code, 1); await api(`/api/evaluations/datasets/${id}`, 204, undefined, "DELETE");
    // A claim is remembered however many other traces arrive after it.
    save(file(2)); plan({ "Order 1": { trace: "renamed" }, "Order 2": { hang: true } });
    const known = children().length, flooded = start([...GO, "--keep-going", "--call-timeout", "4"]);
    await until(async () => children().length, value => value === known + 2, 20_000);
    const at = String(BigInt(Date.now()) * 1_000_000n), hex = (value: number, size: number) => value.toString(16).padStart(size, "0");
    await api("/v1/traces", 200, { resourceSpans: Array.from({ length: 1_100 }, (_, index) => ({ resource: { attributes: [{ key: "runphantom.event.id", value: { stringValue: `other-${index}` } }] },
      scopeSpans: [{ spans: [{ traceId: hex(index + 1, 32), spanId: hex(index + 1, 16), name: "x", startTimeUnixNano: at, endTimeUnixNano: at }] }] })) });
    const ended = await result(flooded); assert.match(ended.err, /Case 1: More than one trace arrived/);
  },

  async slow() {
    // A reader that takes its time still gets the whole report.
    const rules: Rule[] = Array.from({ length: 8 }, (_, index) => ({ kind: "output", operation: "notContains", value: `never ${index} ${"x".repeat(200)}` }));
    save(file(50, { rules })); plan({});
    const words = [...command, "eval", "exec", target, "--url", origin(), ...GO, "--format", "json", "--", ...AGENT], received = path.join(directory, "received.log");
    // Bun reads a pipe as soon as it can, so another program has to be the slow one. Windows has no such shell.
    if (process.platform === "win32") writeFileSync(received, (await result(start([...GO, "--format", "json"]))).out);
    else {
      const child = Bun.spawn(["sh", "-c", '"$@" | (while [ ! -e done.log ]; do sleep 0.2; done; sleep 6; cat > received.log)', "sh", ...words], { cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { HOME: os.homedir(), PATH: process.env.PATH! } });
      let shown = ""; const decoder = new TextDecoder();
      for await (const part of child.stderr) { shown += decoder.decode(part, { stream: true }); if (shown.includes("Waiting for traces")) writeFileSync(path.join(directory, "done.log"), ""); if (shown.includes("Passed.")) break; }
      await child.exited;
    }
    if (process.platform === "linux") {
      // A full disk must not leave a passed run without its report.
      const full = openSync("/dev/full", "w"), child = Bun.spawn(words, { cwd: directory, stdin: "ignore", stdout: full, stderr: "pipe", env: { HOME: os.homedir(), PATH: process.env.PATH! } });
      const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]); closeSync(full);
      assert.equal(code, 2, err); assert.match(err, /The report could not be written/);
    }
    const text = readFileSync(received, "utf8"); assert.ok(text.length > 70_000, String(text.length)); assert.equal((JSON.parse(text) as EvaluationReport).cases.length, 50);
  },

  async cleared() {
    save(file(2)); plan({ "Order 1": { hang: true } });
    const child = start([...GO, "--call-timeout", "3"]);
    await until(async () => children().length, value => value === 2, 20_000);
    await api("/api/clear", 200, {});
    const ended = await result(child);
    assert.equal(ended.code, 2, ended.all); assert.match(ended.err, /no longer known|does not have what this command needs/); assert.deepEqual(calls(), ["Order 1"]); assert.deepEqual(await experiments(), []); await allEnd();
    assert.equal((db().query("SELECT count(*) n FROM evaluation_experiments").get() as { n: number }).n, 0);
  },
});
