import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatasetFileV2, DatasetRevision, ExecutionBatch, Rule } from "../../src/evaluations/protocol";
import type { EvaluationReport } from "../../src/evaluations/report";
import { agent, answer, api, BATCHES, calls, db, experiment, file, newTrace, origin, play, policy, run, sendRoot, sendTool, until, type Trace } from "./batch-daemon";

const root = path.resolve(import.meta.dir, "../.."), directory = mkdtempSync(path.join(os.tmpdir(), "rp-eval-cli-")), target = path.join(directory, "refunds.json");
// A compiled binary can be tested with the same scenarios.
const command = process.env.RUNPHANTOM_TEST_BINARY ? [process.env.RUNPHANTOM_TEST_BINARY] : [process.execPath, "--no-env-file", path.join(root, "src/index.ts")];
const save = (value: unknown) => writeFileSync(target, JSON.stringify(value, null, 2));
/** A place where it is another day than in UTC now, so that a date in UTC shows. */
const elsewhere = new Date().getUTCHours() < 10 ? "Pacific/Pago_Pago" : "Pacific/Kiritimati", today = () => new Date().toLocaleDateString("sv-SE", { timeZone: elsewhere });
const start = (args: string[], url = origin()) => Bun.spawn([...command, "eval", ...args, "--url", url], { cwd: directory, stdout: "pipe", stderr: "pipe", env: { HOME: os.homedir(), PATH: process.env.PATH!, TZ: elsewhere } });
async function evaluate(...args: string[]) {
  const child = start(args), [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}
const RUN = ["run", target, "--agent", "local", "--trace-wait", "0"], GO = [...RUN, "--allow-side-effects"];
/** Passes everything on to the daemon, and lets a test act right after one answer and before the command sees it. */
async function between(act: (request: { method: string; url: string; body: string }, answer: string) => unknown) {
  const proxy = http.createServer((req, res) => { void (async () => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const response = await fetch(origin() + req.url, { method: req.method, ...(body ? { body, headers: { "content-type": "application/json" } } : {}) }), text = await response.text();
    await act({ method: req.method!, url: req.url!, body }, text);
    res.writeHead(response.status, { "content-type": "application/json" }).end(text);
  })(); });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, close: () => { proxy.closeAllConnections(); proxy.close(); } };
}
async function expectCode(code: number, args: string[], text: RegExp) {
  const result = await evaluate(...args);
  assert.equal(result.code, code, `${args.slice(2).join(" ")}\n${result.out}\n${result.err}`);
  assert.match(result.out + result.err, text);
  return result;
}
/** Moves the approval of this machine into the past, as on a machine that has not seen the newest one. */
const ageApproval = () => { db().query("UPDATE evaluation_baselines SET approved_at=approved_at-86400000 WHERE ended_at IS NULL").run(); };
const revisions = async () => (await api<Array<{ latestVersion: number }>>("/api/evaluations/datasets")).map(item => item.latestVersion);

await play({
  async codes() {
    agent.reply = answer("ok");
    const value = file(3); save(value);
    // Everything that ends with 2 before consent, and sends nothing.
    await expectCode(2, RUN, /Nothing was sent/);
    await expectCode(2, ["run", target], /--agent/);
    await expectCode(2, [...GO, "--agent", "old"], /twice/);
    await expectCode(2, ["run", target, "--agent", "missing", "--allow-side-effects"], /missing is not ready/);
    policy(["local"], false);
    const off = await expectCode(2, GO, /local is not ready\. Dataset execution is switched off in ~\/\.runphantom\/dataset-execution-policy\.json\./); assert.doesNotMatch(off.err, /does not exist/);
    rmSync(path.join(os.homedir(), ".runphantom", "dataset-execution-policy.json"));
    await expectCode(2, GO, /local is not ready\. .*~\/\.runphantom\/dataset-execution-policy\.json does not exist\. .*https:\/\/github\.com\/RunPhantom\/Run-Phantom\/blob\/main\/docs\/dataset-execution\.md[^]*runphantom eval exec/);
    policy();
    await expectCode(2, ["run", path.join(directory, "none.json"), "--agent", "local"], /Cannot read/);
    for (const [args, text] of [[["--runs", "11"], /--runs/], [["--needs", "2"], /--needs/], [["--runs", "3", "--needs", "4"], /--needs/], [["--trace-wait", "1"], /twice/], [["--min-pass-rate", "1.5"], /--min-pass-rate/], [["--allow-judges"], /all three/],
      [["--format", "xml"], /--format/], [["--baseline", "x", "--baseline-agent", "old"], /not both/], [["--baseline-agent", "local"], /another agent/], [["--baseline", "x"], /does not exist/], [["--baseline", "approved"], /no approved baseline/], [["--unknown"], /Unknown option/]] as const) await expectCode(2, [...GO, ...args], text);
    await expectCode(2, [...GO, "--url", "http://127.0.0.1:1"], /twice/);
    assert.equal(calls.length, 0);
    const down = Bun.spawnSync([...command, "eval", ...GO, "--url", "http://127.0.0.1:1"], { cwd: directory, env: { HOME: os.homedir(), PATH: process.env.PATH! } });
    assert.equal(down.exitCode, 2); assert.match(down.stderr.toString(), /Start it with: .* start\n/);

    const good = await expectCode(0, GO, /Passed\. All 3 cases passed/);
    assert.match(good.err, /policy [a-f0-9]{64}/); assert.match(good.err, /3 agent calls/);
    assert.equal(calls.length, 3);
    agent.reply = answer(body => body.userMessage === "Order 2" ? "no" : "ok");
    await expectCode(1, GO, /Blocked\. 1 case failed/);
    // The output says what failed, so nobody has to open the app to find out.
    assert.match((await expectCode(1, GO, /FAILED {2}Case 2/)).out, /FAILED {2}Case 2\n {10}\S/);
    // A case that never answers blocks as well.
    agent.reply = body => body.userMessage === "Order 2" ? undefined : answer("ok")(body, 0);
    await expectCode(1, GO, /no usable run\)\n {10}The agent replied, but no trace with the ID of this call arrived/);
    // A changed policy ends the run without a decision.
    agent.reply = async (body, count) => { await answer("ok")(body, count); policy(["local", "old"], true, "r2"); };
    await expectCode(2, [...GO, "--runs", "2"], /policy changed/);
    policy();
  },

  async gate() {
    const flaky = answer(body => calls.filter(item => item.caseId === body.caseId).length % 5 === 3 ? "no" : "ok");
    const value = file(2, {}, { gate: { minPassRate: 0.5, mustPassTags: [] } }); value.cases[0].tags = ["money"]; save(value);
    agent.reply = flaky;
    await expectCode(0, [...GO, "--runs", "5", "--needs", "4"], /4 of 5 runs passed/);
    const must = await expectCode(1, [...GO, "--runs", "5", "--needs", "4", "--must-pass", "money"], /must-pass case did not pass/);
    assert.match(must.out, /FAILED {2}Case 1/); assert.match(must.out, /passed {2}Case 2/);
    // A flag may not weaken a reviewed gate, and that is found before anything is sent.
    const sent = calls.length;
    await expectCode(2, [...GO, "--min-pass-rate", "0.4"], /looser/);
    assert.equal(calls.length, sent);

    // Every format shows the verdict of all passes, although the first pass was clean.
    for (const [format, blocked] of [["json", /"decision": "blocked"/], ["junit", /<failure message/], ["markdown", /\*\*FAIL\*\*/]] as const) {
      const output = path.join(directory, `report.${format}`);
      await expectCode(1, [...GO, "--runs", "5", "--format", format, "--output", output], /Blocked/);
      assert.match(readFileSync(output, "utf8"), blocked);
      const asked = calls.length;
      await expectCode(2, [...GO, "--format", format, "--output", output], /Could not create the report/);
      assert.equal(calls.length, asked);
    }
    // A case that ran once and then left no trace says so in the report for CI too.
    const partly = path.join(directory, "partly.xml");
    agent.reply = (body, count) => calls.filter(item => item.caseId === body.caseId).length % 5 === 2 ? undefined : answer("ok")(body, count);
    calls.length = 0;
    await expectCode(1, [...GO, "--runs", "5", "--format", "junit", "--output", partly], /Blocked/);
    assert.match(readFileSync(partly, "utf8"), /run:1: The agent replied, but no trace/);
    const before = calls.length;
    await expectCode(2, [...GO, "--output", path.join(directory, "no-folder", "report.json")], /Could not create the report/);
    assert.equal(calls.length, before);
    const report = JSON.parse(readFileSync(path.join(directory, "report.json"), "utf8")) as EvaluationReport;
    assert.deepEqual([report.summary.fail, report.cases.map(item => item.checks[0].status)], [2, ["fail", "fail"]]);
  },

  async baseline() {
    const value = file(3); save(value);
    const broken = new Map([["old", "Order 1"], ["local", "Order 2"]]);
    agent.reply = answer(body => broken.get((body as unknown as { agent: string }).agent) === body.userMessage ? "no" : "ok");
    await expectCode(1, [...GO, "--baseline-agent", "old", "--runs", "2"], /1 regression/);
    assert.deepEqual([calls.filter(item => item.agent === "old").length, calls.length], [3, 9]);
    // A baseline that could not be checked proves nothing, so the candidate is not even run.
    agent.reply = (body, count) => (body as unknown as { agent: string }).agent === "old" ? undefined : answer("ok")(body, count);
    const before = calls.length;
    await expectCode(2, [...GO, "--baseline-agent", "old"], /could not be checked/);
    assert.equal(calls.slice(before).some(item => item.agent === "local"), false);
    // An experiment of the same revision can be the baseline. One of an older revision cannot.
    agent.reply = answer("ok");
    const [{ id }] = await api<Array<{ id: string }>>("/api/evaluations/datasets"), saved = await run(await api<DatasetRevision>(`/api/evaluations/datasets/${id}`));
    await expectCode(0, [...GO, "--baseline", saved.experimentIds[0]], /no result got worse/);
    value.cases[0].name = "Renamed"; save(value);
    await expectCode(2, [...GO, "--apply", "--baseline", saved.experimentIds[0]], /Regrade/);
    // Only the newest regrade of the approved baseline counts. One that stopped is found before anything is sent.
    await api(`/api/evaluations/datasets/${id}/baselines`, 201, { version: 1, experimentId: saved.experimentIds[0] });
    const regrade = async (name: string) => {
      const { id: started } = await api<{ id: string }>(`/api/evaluations/experiments/${saved.experimentIds[0]}/regrade`, 202, { name, version: 2, mode: "rules" });
      await until(() => experiment(started), item => item.status === "completed");
      return started;
    };
    await regrade("First");
    await expectCode(0, [...GO, "--baseline", "approved"], /no result got worse/);
    db().query("UPDATE evaluation_experiments SET summary=json_set(summary,'$.error','Interrupted by daemon restart') WHERE id=?").run(await regrade("Second"));
    const sent = calls.length;
    await expectCode(2, [...GO, "--baseline", "approved"], /Regrade it in the app first/);
    assert.equal(calls.length, sent);
  },
  /** After an upgrade the saved verdicts can come from older checks. The daemon refuses to compare them, so the agent must not run first. */
  async olderChecks() {
    const value = file(2); save(value); agent.reply = answer("ok");
    await expectCode(0, [...GO, "--apply"], /All 2 cases passed/);
    const [{ id }] = await api<Array<{ id: string }>>("/api/evaluations/datasets"), [{ id: approved }] = await api<Array<{ id: string }>>("/api/evaluations/experiments");
    await api(`/api/evaluations/datasets/${id}/baselines`, 201, { version: 1, experimentId: approved });
    await expectCode(0, [...GO, "--baseline", "approved"], /no result got worse/);
    db().query(`UPDATE evaluation_experiments SET data=replace(data,'"evaluatorVersion":"code:2"','"evaluatorVersion":"code:1"') WHERE id=?`).run(approved);
    const sent = calls.length;
    await expectCode(2, [...GO, "--baseline", "approved"], /graded by another version of Run Phantom/);
    await expectCode(2, [...GO, "--baseline", approved], /graded by another version of Run Phantom/);
    assert.equal(calls.length, sent);
    const { id: started } = await api<{ id: string }>(`/api/evaluations/experiments/${approved}/regrade`, 202, { name: "New checks", version: 1, mode: "rules" });
    await until(() => experiment(started), item => item.status === "completed");
    await expectCode(0, [...GO, "--baseline", "approved"], /no result got worse/);
  },

  async repository() {
    // Order 2 fails and is accepted, which the gate of the file allows.
    const value = file(3, {}, { gate: { minPassRate: 0.5, mustPassTags: [] } }), kept = path.join(directory, "refunds.baseline.json"), SAVE = ["baseline", target]; save(value);
    let wrong = ["Order 2"];
    agent.reply = answer(body => wrong.includes(body.userMessage) ? "no" : "ok");
    const datasets = () => api<Array<{ id: string }>>("/api/evaluations/datasets");
    const approve = async (more = {}) => {
      const [{ id }] = await datasets(), revision = await api<DatasetRevision>(`/api/evaluations/datasets/${id}`), saved = await run(revision);
      await api(`/api/evaluations/datasets/${id}/baselines`, 201, { version: revision.version, experimentId: saved.experimentIds[0], acceptFailures: true, ...more });
    };
    const fresh = async () => { for (const { id } of await datasets()) await api(`/api/evaluations/datasets/${id}`, 204, undefined, "DELETE"); };

    await expectCode(2, SAVE, /This machine has no dataset with the key/);
    await expectCode(1, GO, /Without a baseline, every case must pass/);
    await expectCode(2, SAVE, /This machine has no approved baseline/);
    await approve({ note: "First" });
    // Nothing is written without a clear yes.
    await expectCode(0, SAVE, /does not exist yet\.\nNothing was written/); assert.equal(existsSync(kept), false);
    await expectCode(0, [...SAVE, "--apply", "--approved-by", "Dana"], new RegExp(`approved ${today()} by Dana[^]*Saved .*refunds\\.baseline\\.json`));
    const text = readFileSync(kept, "utf8");
    await expectCode(0, [...SAVE, "--apply"], /already holds this baseline/); assert.equal(readFileSync(kept, "utf8"), text);
    for (const secret of ["Order 1", "Case 1", "local", directory, os.hostname(), (await datasets())[0].id]) assert.equal(text.includes(secret), false, secret);

    // The same decisions here and on a machine that has never seen this dataset.
    const answers: Array<[string[], number, RegExp]> = [[["Order 2"], 0, /Passed\. 2 of 3 cases passed and no result got worse\. 1 case also failed/], [["Order 1"], 1, /Blocked\. 1 regression/], [[], 0, /Passed\. All 3 cases passed/]];
    for (const baseline of ["approved", "file"]) {
      if (baseline === "file") await fresh();
      for (const [broken, code, words] of answers) { wrong = broken; await expectCode(code, [...GO, "--baseline", baseline], words); }
    }
    const output = path.join(directory, "with-file.md"), shown = await expectCode(0, [...GO, "--baseline", "file", "--format", "markdown", "--output", output], new RegExp(`Baseline: .*refunds\\.baseline\\.json, approved ${today()} by Dana\\.\\nPassed`));
    assert.match(readFileSync(output, "utf8"), new RegExp(`Compared with the baseline file that was approved on ${today()}\\.`)); assert.doesNotMatch(readFileSync(output, "utf8") + shown.out, /Dana/);
    // Neither baseline stands in for the other, and the one that is left out is named.
    await expectCode(2, [...GO, "--baseline", "approved"], /This machine has no approved baseline/);
    await expectCode(0, GO, /refunds\.baseline\.json was not used\. Add --baseline file/);
    wrong = ["Order 1"]; await approve(); wrong = [];
    await expectCode(0, [...GO, "--baseline", "file"], /This machine has another approved baseline, which was not used/);
    await expectCode(0, [...GO, "--baseline", "approved"], new RegExp(`Baseline: the one approved on this machine, ${today()}\\..*refunds\\.baseline\\.json was not used`));

    // A newer approval in the file is never replaced by an older one, and each changed verdict is named.
    await expectCode(0, SAVE, /changed {2}case-1, from pass to fail\n {2}changed {2}case-2, from fail to pass/); assert.equal(readFileSync(kept, "utf8"), text);
    await expectCode(0, [...SAVE, "--apply"], /Saved/); const newer = readFileSync(kept, "utf8");
    ageApproval(); await expectCode(2, [...SAVE, "--apply"], /holds a newer approval/); assert.equal(readFileSync(kept, "utf8"), newer);

    // Whatever cannot be read may be worth keeping, so only a person removes it.
    for (const other of [JSON.stringify(value), "my notes", newer.replace("baseline/v1", "baseline/v2"), `<<<<<<< HEAD\n${newer}`]) {
      writeFileSync(kept, other); await expectCode(2, [...SAVE, "--apply"], /was not replaced/); assert.equal(readFileSync(kept, "utf8"), other);
    }
    writeFileSync(kept, newer); await expectCode(0, ["baseline", "--help"], /--approved-by/);

    // Without a baseline that fits, nothing is sent.
    const sent = calls.length;
    for (const [change, words] of [
      [() => writeFileSync(kept, newer.replace('"fail"', '"pass"')), /edited or is damaged/], [() => writeFileSync(kept, newer.slice(0, -40)), /not valid JSON/],
      [() => writeFileSync(kept, newer.replace("baseline/v1", "baseline/v0")), /has the format/], [() => rmSync(kept), /There is no baseline file at/],
      [() => { writeFileSync(kept, newer); value.cases[0].input = "Order 9"; save(value); }, /has changed since the baseline file was approved/], [() => { value.cases.pop(); save(value); }, /removed: case-3/],
    ] as const) { change(); await expectCode(2, [...GO, "--apply", "--baseline", "file"], words); }
    assert.equal(calls.length, sent);
  },

  async sync() {
    const value = file(3), other: DatasetFileV2 = structuredClone(value); save(value);
    agent.reply = answer("ok");
    await expectCode(0, ["sync", target], /Nothing was saved/); assert.deepEqual(await revisions(), []);
    await expectCode(0, ["sync", target, "--apply"], /revision 1/);
    await expectCode(0, ["sync", target, "--apply"], /In sync/); assert.deepEqual(await revisions(), [1]);
    other.cases[1].key = "renamed"; other.cases[2].tags = ["money"]; other.gate = { minPassRate: 1, mustPassTags: ["money"] }; save(other);
    // The failing case could leave by a renamed key. It is named, and nothing runs until someone accepts that.
    const refused = await expectCode(2, GO, /removed {2}case-2/);
    assert.match(refused.err, /added {4}renamed/); assert.match(refused.err, /changed {2}case-3/); assert.match(refused.err, /release gate, from none to 100% must pass, must-pass tags: money/);
    assert.equal(calls.length, 0); assert.deepEqual(await revisions(), [1]);
    const applied = await expectCode(0, [...GO, "--apply"], /Passed/);
    assert.ok(applied.err.indexOf("removed  case-2") < applied.err.indexOf("calls ended"));
    assert.deepEqual(await revisions(), [2]);
    // Only the gate or the name differs, which needs no new revision.
    other.name = "Renamed"; save(other);
    await expectCode(0, ["sync", target], /dataset name, from Controlled to Renamed/); await expectCode(0, ["sync", target, "--apply"], /revision 2/);
    assert.equal((await api<Array<{ name: string }>>("/api/evaluations/datasets"))[0].name, "Renamed");
    delete other.gate; save(other);
    await expectCode(0, ["sync", target, "--apply"], /revision 2/); await expectCode(0, ["sync", target], /In sync/);
  },

  async races() {
    const value = file(2); save(value);
    agent.reply = answer(body => body.userMessage === "Order 2" ? "no" : "ok");
    // Someone saves another revision without the failing case, right after this command saved its own.
    let raced = false;
    const edit = await between(async ({ url, body }, text) => {
      if (raced || !url.endsWith("/sync") || !(JSON.parse(body) as { apply?: boolean }).apply) return;
      raced = true;
      await api("/api/evaluations/datasets/sync", 200, { dataset: { ...value, cases: [value.cases[0]] }, apply: true, expectedVersion: (JSON.parse(text) as { toVersion: number }).toVersion });
    });
    const child = start([...GO, "--apply"], edit.url), code = await child.exited;
    assert.equal(raced, true); assert.equal(code, 1, await new Response(child.stderr).text());
    assert.deepEqual(calls.map(item => item.userMessage), ["Order 1", "Order 2"]);
    edit.close();

    // Ctrl+C arrives as the baseline finishes. The new agent must not be called any more.
    agent.reply = answer("ok");
    await api("/api/evaluations/datasets/sync", 200, { dataset: value, apply: true, expectedVersion: 2 });
    let hit = false;
    const running: { child?: ReturnType<typeof start> } = {};
    const interrupt = await between(async ({ method, url }, text) => {
      if (hit || method !== "GET" || !url.includes("/batches/") || (JSON.parse(text) as ExecutionBatch).status !== "completed") return;
      hit = true; running.child!.kill("SIGINT"); await Bun.sleep(100);
    });
    const sent = calls.length;
    const stopped = running.child = start([...GO, "--baseline-agent", "old"], interrupt.url);
    assert.equal(await stopped.exited, 2); assert.match(await new Response(stopped.stderr).text(), /Stopped/);
    await Bun.sleep(300);
    assert.equal(hit, true); assert.deepEqual(calls.slice(sent).map(item => item.agent), ["old", "old"]);
    interrupt.close();

    // The saved baseline is taken back while its comparison is on the way to this command.
    const traces: Trace[] = [];
    agent.reply = async body => { const trace = newTrace(body); traces.push(trace); await sendRoot(trace, body.userMessage); };
    const [{ id }] = await api<Array<{ id: string }>>("/api/evaluations/datasets"), saved = await run(await api<DatasetRevision>(`/api/evaluations/datasets/${id}`)), [trace] = traces;
    let changed = false;
    const withdraw = await between(async ({ url }) => { if (changed || !url.includes("/report?baseline")) return; changed = true; await sendTool(trace, "late"); });
    const compared = start([...GO, "--baseline", saved.experimentIds[0]], withdraw.url);
    assert.equal(await compared.exited, 2); assert.match(await new Response(compared.stderr).text(), /baseline changed/); assert.equal(changed, true);
    withdraw.close();
  },

  async stopped() {
    const refund: Rule = { kind: "toolCount", name: "refund", groupBy: "", max: 1 };
    save(file(1, { rules: [refund] }));
    let late: Promise<unknown> = Promise.resolve();
    // The step comes after the grading of the first pass, while the second pass still runs.
    agent.reply = async (body, count) => {
      const trace = newTrace(body);
      await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage);
      if (count === 1) late = until(async () => calls.length, value => value === 2).then(() => sendTool(trace, "refund"));
      else await late;
    };
    await expectCode(2, [...GO, "--runs", "2"], /The trace of 1 case changed after grading/);
    // Ctrl+C stops the batch in the daemon too.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), sent = calls.length;
    agent.reply = () => held;
    const child = start([...GO]);
    await until(async () => calls.length, value => value === sent + 1);
    await until(async () => (await api<{ items: ExecutionBatch[] }>(`${BATCHES}?datasetId=${(await api<Array<{ id: string }>>("/api/evaluations/datasets"))[0].id}`)).items[0].status, value => value === "running");
    await Bun.sleep(300); child.kill("SIGINT");
    assert.equal(await child.exited, 2); assert.match(await new Response(child.stderr).text(), /Stopped/);
    release();
    const [{ id }] = await api<Array<{ id: string }>>("/api/evaluations/datasets");
    assert.equal((await api<{ items: ExecutionBatch[] }>(`${BATCHES}?datasetId=${id}`)).items[0].status, "cancelled");
  },
});
