import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { executionCandidates } from "../../app/src/components/evaluations/execution-candidates";
import type { DatasetExecution, ExecutionCapabilities } from "../../src/evaluations/execution-protocol";
import { ExecutionStore } from "../../src/evaluations/execution-store";
import { freezeExecution, parseExecutionRequest } from "../../src/evaluations/executor";
import { LateStepWatch } from "../../src/evaluations/late-watch";
import { getExperiment, listExperiments } from "../../src/evaluations/store";
import type { DatasetRevision, ExecutionBatch, Experiment, ExperimentSummary, Rule } from "../../src/evaluations/protocol";
import type { EvaluationReport } from "../../src/evaluations/report";
import { _clearReplayTraces, getReplayTraces, setReplayTrace } from "../../src/replay-map";
import { agent, answer, api, batch, BATCHES, calls, db, experiment, file, importDataset, isOk, newTrace, origin, play, policy, request, restart, run, send, sendRoot, sendTool, until, type Dispatch, type Trace } from "./batch-daemon";

const oneRefund: Rule = { kind: "toolCount", name: "refund", groupBy: "", max: 1 };
const statuses = (value: ExecutionBatch) => value.cases.map(item => item.status);
const report = (id: string, baseline?: string) => api<EvaluationReport>(`/api/evaluations/experiments/${id}/report${baseline ? `?baseline=${baseline}` : ""}`);
const single = async (revision: DatasetRevision, changes = {}) => {
  const { runsPerCase: _runs, callTimeoutMs: _call, ...body } = await request(revision, changes);
  const { id } = await api<DatasetExecution>("/api/evaluations/executions", 202, { ...body, timeoutMs: 60_000, maxAttempts: 1, maxTotalCostUsd: 0, maxCostPerAttemptUsd: 0 });
  return until(() => api<DatasetExecution>(`/api/evaluations/executions/${id}`), value => !["queued", "running"].includes(value.status));
};
/** Work an exporter does after the agent has answered. A failure there must fail the test. */
const after: Promise<unknown>[] = [];
const later = (ms: number, work: () => Promise<unknown>) => { after.push(Bun.sleep(ms).then(work)); };

await play({
  /** The second refund arrives a second after the reply, which is exactly the one that matters. */
  async late() {
    agent.reply = async body => {
      const trace = newTrace(body);
      await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage);
      later(1000, () => sendTool(trace, "refund"));
    };
    const revision = await importDataset(file(1, { rules: [oneRefund] }));
    const graded = await run(revision, { traceWaitMs: 10_000 });
    assert.deepEqual(statuses(graded), ["fail"]);
    const saved = await experiment(graded.experimentIds[0]);
    assert.equal(saved.results[0].snapshot.tools.length, 2);
    assert.equal(graded.cases[0].lateSteps, undefined);
    // A single execution waits the same way when it is asked to.
    assert.equal((await single(revision, { traceWaitMs: 10_000 })).cases[0].grading.status, "fail");
    await Promise.all(after);
  },

  /** Someone who asks for a fixed wait knows that the agent still works after its answer. */
  async fixed() {
    agent.reply = async body => {
      const trace = newTrace(body);
      await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage);
      later(4000, () => body.userMessage === "Order 1" ? sendTool(trace, "refund") : sendRoot(newTrace(body), body.userMessage));
    };
    const revision = await importDataset(file(2, { rules: [oneRefund] })), graded = await run(revision, { traceWaitMs: 7000, traceWaitFull: true });
    assert.deepEqual(statuses(graded), ["fail", "inconclusive"]);
    assert.deepEqual(graded.cases[1].problems, ["More than one trace claims this call."]);
    const good = await request(revision);
    for (const change of [{ traceWaitFull: true }, { traceWaitMs: 5000, traceWaitFull: false }]) await api(BATCHES, 400, { ...good, ...change });
    await Promise.all(after);
  },

  /** Every case without a usable run says why, wherever it is shown, and keeps its place in the dataset. */
  async problems() {
    agent.reply = async body => {
      if (body.userMessage === "Order 1") throw new Error("the agent is broken");
      if (body.userMessage === "Order 3") await Bun.sleep(1500);
      if (body.userMessage !== "Order 2") await answer(body.userMessage === "Order 5" ? "no" : "ok")(body, 0);
    };
    const revision = await importDataset(file(5)), graded = await run(revision, { callTimeoutMs: 600, concurrency: 1 }), [id] = graded.experimentIds;
    const wanted = [["The agent did not complete the call."], ["The agent replied, but no trace with the ID of this call arrived."], ["The agent did not reply within the time for one call."], undefined, undefined];
    assert.deepEqual(graded.cases.map(item => item.problems), wanted);
    assert.deepEqual((await experiment(id)).partial?.missing.map(item => [item.detail]), wanted.slice(0, 3));
    const { evidence } = await report(id);
    assert.deepEqual(evidence!.cases.map(item => item.caseName), revision.cases.map(item => item.name));
    const text = async (format: string) => (await fetch(`${origin()}/api/evaluations/experiments/${id}/report?format=${format}`)).text();
    assert.match(await text("markdown"), /\| Not met \| 5 \|[\s\S]*\| 1, 2, 3 \|/);
    const junit = await text("junit");
    assert.match(junit, /The agent did not complete the call/); assert.doesNotMatch(junit, /Quality gate incomplete|No run was given/);
  },

  /** Which saved pass a person must open to see why, when passes fail in different ways and some failures are tolerated. */
  async explained() {
    const plays = async (outcomes: string[][], minPassing: number) => {
      const seen = new Map<string, number>();
      agent.reply = async (body, count) => {
        const pass = seen.get(body.userMessage) ?? 0; seen.set(body.userMessage, pass + 1);
        const outcome = outcomes[Number(body.userMessage.slice(6)) - 1][pass];
        if (outcome !== "none") await answer(outcome)(body, count);
      };
      const revision = await importDataset(file(outcomes.length)), graded = await run(revision, { runsPerCase: 3, minPassing, allowRepeatSideEffects: true, concurrency: 1 });
      const { explainedBy } = graded;
      return [explainedBy && graded.experimentIds.indexOf(explainedBy.experimentId) + 1, explainedBy && revision.cases.findIndex(item => item.id === explainedBy.caseId) + 1];
    };
    // A tolerated failure of another case must not hide the case that decided.
    assert.deepEqual(await plays([["ok", "no", "ok"], ["ok", "none", "none"], ["ok", "ok", "no"]], 2), [2, 2]);
    assert.deepEqual(await plays([["no", "ok", "ok"], ["ok", "no", "no"]], 2), [2, 2]);
    assert.deepEqual(await plays([["ok", "ok", "ok"]], 3), [1, 0]);
    assert.deepEqual(await plays([["no", "ok", "ok"], ["ok", "no", "ok"], ["ok", "ok", "no"]], 2), [1, 0]);
  },

  /** An exporter that sends every few seconds: the first part is quiet for longer than the quiet time. */
  async exporter() {
    agent.reply = async body => {
      const trace = newTrace(body);
      await sendTool(trace, "refund");
      later(4000, async () => { await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage); });
    };
    const graded = await run(await importDataset(file(1, { rules: [oneRefund] })), { traceWaitMs: 10_000 });
    assert.deepEqual(statuses(graded), ["fail"]);
    await Promise.all(after);
  },

  /** A trace that grows after it was graded was graded on part of the evidence. */
  async grown() {
    const traces: Trace[] = [];
    agent.reply = async body => { const trace = newTrace(body); traces.push(trace); await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage); };
    const revision = await importDataset(file(1, { rules: [oneRefund] }));
    const graded = await run(revision), record = await single(revision);
    assert.deepEqual(statuses(graded), ["pass"]);
    assert.ok(executionCandidates(record, revision), "an unchanged capture can be saved");
    for (const trace of traces) await sendTool(trace, "refund");
    const grown = await batch(graded.id);
    assert.deepEqual([grown.cases[0].status, grown.cases[0].lateSteps, grown.cases[0].pass], ["inconclusive", true, 0]);
    const marked = await api<DatasetExecution>(`/api/evaluations/executions/${record.id}`);
    assert.equal(marked.cases[0].grading.lateSteps, true);
    assert.equal(executionCandidates(marked, revision), null);
  },

  /** After grading, each way a trace can stop being what was graded reaches everything that was saved about it. */
  async unsettled() {
    const traces: Trace[] = [];
    agent.reply = async body => { const trace = newTrace(body); traces.push(trace); await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage); };
    const changes: Array<(trace: Trace) => Promise<unknown>> = [
      trace => sendTool(trace, "refund"),
      // The same step again, at the same time, with another answer.
      async trace => { await sendRoot(trace, "Order 1", "BAD"); },
      async trace => { await sendRoot({ ...newTrace({ replayRunId: trace.event } as Dispatch) }, "Order 1", "BAD"); },
    ];
    for (const change of changes) {
      const revision = await importDataset(file(1, { rules: [oneRefund, isOk] })), clean = await run(revision), baseline = await run(revision), trace = traces.at(-2)!;
      assert.equal((await report(clean.experimentIds[0])).gate.decision, "passes");
      const record = await single(revision), alone = traces.at(-1)!;
      // An exporter that sends the same bytes twice has changed nothing.
      db().query("UPDATE runs SET last_updated_at=last_updated_at+1").run();
      assert.equal((await api<DatasetExecution>(`/api/evaluations/executions/${record.id}`)).cases[0].grading.lateSteps, undefined);
      await change(trace); await change(alone);
      const saved = await experiment(clean.experimentIds[0]), again = await report(clean.experimentIds[0]);
      assert.deepEqual([saved.verdict, saved.summary.pass, saved.summary.inconclusive, saved.results[0].snapshot.complete], ["inconclusive", 0, 1, false]);
      assert.match(saved.results[0].checks[0].reason, /changed after it was graded/);
      assert.equal(again.gate.decision, "blocked");
      const listed = (await api<Experiment[]>("/api/evaluations/experiments")).find(item => item.id === saved.id)!;
      assert.equal(listed.verdict, "inconclusive");
      assert.deepEqual(db().query("SELECT status FROM evaluation_case_index WHERE experiment_id=?").all(saved.id), [{ status: "inconclusive" }]);
      // As a baseline it proves nothing either.
      assert.notEqual((await report(baseline.experimentIds[0], saved.id)).gate.decision, "passes");
      assert.equal((await batch(clean.id)).cases[0].lateSteps, true);
      assert.equal((await batch(baseline.id)).cases[0].lateSteps, undefined);
      assert.equal((await api<DatasetExecution>(`/api/evaluations/executions/${record.id}`)).cases[0].grading.lateSteps, true);
    }
    // A regrade of that evidence is taken back too, and so is a result that is still being decided.
    const many = await importDataset(file(20, { rules: [oneRefund, isOk] })), done = await run(many);
    db().query(`INSERT INTO evaluation_experiments SELECT 'regrade',status,job_token,completed_checks,json_set(data,'$.id','regrade','$.derivedFrom',json(?1)),json_set(summary,'$.id','regrade','$.derivedFrom',json(?1)),created_at+1,completed_at
      FROM evaluation_experiments WHERE id=?2`).run(JSON.stringify({ experimentId: done.experimentIds[0], mode: "rules", removedCases: [] }), done.experimentIds[0]);
    await sendTool(traces.at(-1)!, "refund");
    assert.deepEqual((await experiment("regrade")).summary.inconclusive, 1);
    const { id } = await api<ExecutionBatch>(BATCHES, 202, await request(many));
    await until(async () => db().query("SELECT status FROM evaluation_experiments WHERE json_extract(summary,'$.batch.id')=?").get(id), value => value !== null);
    await sendTool(traces.at(-1)!, "refund");
    const settled = await until(() => batch(id), value => value.status !== "running");
    assert.deepEqual([(await experiment(settled.experimentIds[0])).summary.inconclusive, settled.cases.filter(item => item.lateSteps).length], [1, 1]);

    // The next daemon still knows which traces it once graded.
    const revision = await importDataset(file(1)), kept = await run(revision);
    await restart();
    await sendTool(traces.at(-1)!, "refund");
    assert.equal((await experiment(kept.experimentIds[0])).verdict, "inconclusive");
  },

  /** A change is never forgotten because the database was busy, the daemon ended first or a clear failed. */
  async remembered() {
    const traces: Trace[] = [];
    agent.reply = async body => { const trace = newTrace(body); traces.push(trace); await sendTool(trace, "refund"); await sendRoot(trace, body.userMessage); };
    const revision = await importDataset(file(1, { rules: [oneRefund] }));
    const block = (when: string) => db().run(`CREATE TRIGGER blocked BEFORE ${when} BEGIN SELECT RAISE(ABORT,'busy'); END`), unblock = () => db().run("DROP TRIGGER blocked");
    const stored = (id: string) => (db().query("SELECT json_extract(data,'$.verdict') verdict FROM evaluation_experiments WHERE id=?").get(id) as { verdict: string }).verdict;
    const withdrawn = (value: ExecutionBatch) => until(async () => stored(value.experimentIds[0]), verdict => verdict === "inconclusive", 10_000);
    for (const [between, table] of [[async () => {}, "dataset_execution_batches"], [restart, "dataset_execution_batches"], [restart, "evaluation_experiments"]] as const) {
      const graded = await run(revision), [id] = graded.experimentIds, other = await importDataset(file(1)), healthy = await run(other);
      const [trace, beside] = traces.slice(-2);
      block(`UPDATE ON ${table} WHEN new.id IN ('${graded.id}','${id}')`);
      await sendTool(trace, "refund");
      // Nothing can be written now, and still no reader may get the pass.
      assert.equal(stored(id), "pass");
      const honest = async () => {
        assert.deepEqual([(await experiment(id)).verdict, (await report(id)).gate.decision], ["inconclusive", "blocked"]);
        assert.deepEqual((await api<Experiment[]>("/api/evaluations/experiments")).filter(item => item.id === id || item.id === healthy.experimentIds[0]).map(item => item.verdict), ["pass", "inconclusive"]);
        for (const value of [await batch(graded.id), ...(await api<{ items: ExecutionBatch[] }>(`${BATCHES}?datasetId=${revision.datasetId}`)).items.filter(item => item.id === graded.id)]) assert.deepEqual([value.cases[0].status, value.cases[0].lateSteps], ["inconclusive", true]);
      };
      await honest(); assert.equal(stored(id), "pass");
      await between(); await honest(); unblock();
      await withdrawn(graded);
      // One result that cannot be written does not hold up another.
      block(`UPDATE ON evaluation_experiments WHEN new.id='${id}'`); await sendTool(beside, "late"); await withdrawn(healthy); unblock();
    }
    // The first read after a start comes before the daemon has compared anything by itself.
    const unread = await run(revision), trace = traces.at(-1)!;
    block("UPDATE ON dataset_execution_batches"); await sendTool(trace, "refund");
    const started = new LateStepWatch(db(), () => {});
    assert.deepEqual([getExperiment(unread.experimentIds[0]).verdict, listExperiments().find(item => item.id === unread.experimentIds[0])!.verdict], ["inconclusive", "inconclusive"]);
    const listed = new LateStepWatch(db(), () => {});
    assert.equal(listExperiments().find(item => item.id === unread.experimentIds[0])!.verdict, "inconclusive");
    started.forget(); listed.forget(); unblock(); await restart();
    await withdrawn(unread);

    // A claim by replay ID is only in memory, and a new process starts without it. The trace may have an event ID of its own.
    const mentioned = await run(revision), body = JSON.stringify({ replayRunId: traces.at(-1)!.event }), web = newTrace({ replayRunId: "of-a-server" } as Dispatch);
    // The request that started the agent names the ID too, and a server may record it. That is not a claim.
    await send(web, "POST /replay", web.root, { "http.request.body": body });
    const claimed = await run(revision), { event } = traces.at(-1)!, second = newTrace({ replayRunId: "of-its-own" } as Dispatch);
    block("UPDATE ON dataset_execution_batches"); await send(second, "Agent", second.root, { "runphantom.replay.run_id": event });
    assert.equal((await experiment(claimed.experimentIds[0])).verdict, "inconclusive");
    // Other traces push no claim on such a call out of memory. Only the end of the process does.
    for (let index = 0; index < 1000; index++) setReplayTrace(`filler-${index}`, "filler");
    assert.equal(getReplayTraces(event).length, 2);
    _clearReplayTraces(); assert.deepEqual(getReplayTraces(event), []);
    await restart();
    assert.equal((await report(claimed.experimentIds[0])).gate.decision, "blocked");
    unblock(); await withdrawn(claimed);
    assert.equal((await report(mentioned.experimentIds[0])).gate.decision, "passes");

    // One damaged record leaves the list of all others readable.
    const damaged = await run(revision), whole = await run(revision);
    const { record } = db().query("SELECT record FROM dataset_execution_batches WHERE id=?").get(damaged.id) as { record: string }, write = (value: string) => db().query("UPDATE dataset_execution_batches SET record=? WHERE id=?").run(value, damaged.id);
    const kept = new LateStepWatch(db(), () => {});
    write("{");
    const verdicts = new Map(listExperiments().map(item => [item.id, item.verdict]));
    assert.deepEqual([damaged, whole].map(item => verdicts.get(item.experimentIds[0])), ["inconclusive", "pass"]);
    kept.forget(); await restart(); write(record); await restart();

    const graded = await run(revision);
    block("DELETE ON runs"); await api("/api/clear", 500, {}); unblock();
    await sendTool(traces.at(-1)!, "refund");
    await withdrawn(graded);
  },

  /** Two runs claim one call while the daemon waits, and one of them is gone again long before the wait ends. */
  async claims() {
    let open = true;
    agent.reply = async body => {
      const trace = newTrace(body);
      if (body.userMessage === "Order 2") { later(4000, async () => { assert.equal(open, false, "the second claim is gone before the wait ends"); await sendRoot(trace, body.userMessage); }); return; }
      await sendRoot(trace, body.userMessage);
      const other = newTrace(body);
      later(600, () => sendRoot(other, body.userMessage));
      later(1500, async () => { await api(`/api/runs/${other.id}`, 200, undefined, "DELETE"); open = false; });
    };
    const revision = await importDataset(file(2)), graded = await run(revision, { traceWaitMs: 10_000 });
    await Promise.all(after);
    assert.deepEqual(statuses(graded), ["inconclusive", "pass"]);
    assert.deepEqual((await experiment(graded.experimentIds[0])).partial?.missing.map(item => item.reason), ["noRun"]);
    const execution = await api<DatasetExecution>(`/api/evaluations/executions/${graded.executionIds[0]}`);
    assert.match(execution.cases[0].grading.reason, /more than one/);
  },

  async rerun() {
    const broken = new Set(["Order 2", "Order 5", "Order 9"]);
    agent.reply = answer(body => broken.has(body.userMessage) ? "no" : "ok");
    const revision = await importDataset(file(11)), whole = await run(revision);
    assert.equal((await report(whole.experimentIds[0])).gate.decision, "blocked");
    agent.reply = answer("ok");
    const before = calls.length, again = await run(revision, { rerunFailedFrom: whole.experimentIds[0] });
    assert.deepEqual(calls.slice(before).map(item => item.userMessage).sort(), [...broken].sort());
    assert.deepEqual([again.omittedCases, again.rerunOf, statuses(again)], [8, whole.experimentIds[0], ["pass", "pass", "pass"]]);
    const { gate } = await report(again.experimentIds[0]);
    assert.deepEqual([gate.decision, gate.pass], ["noDecision", false]);
    assert.match(gate.reasons.join(), /Only 3 of 11 cases were run/);
    // Nothing failed in the rerun, and the cases it left out were never asked about.
    await api(BATCHES, 409, await request(revision, { rerunFailedFrom: again.experimentIds[0] }));
    // One failed pass of three is enough to run a case again.
    agent.reply = answer((_body, count) => count === before + 3 + 3 ? "no" : "ok");
    const passes = await run(revision, { runsPerCase: 3, minPassing: 3, allowRepeatSideEffects: true, caseIds: [revision.cases[0].id, revision.cases[1].id], concurrency: 1 });
    agent.reply = answer("ok");
    assert.equal((await run(revision, { rerunFailedFrom: passes.experimentIds[2] })).cases.length, 1);
  },

  async mustPass() {
    agent.reply = answer(body => calls.filter(item => item.caseId === body.caseId).length === 3 ? "no" : "ok");
    const value = file(2, {}, { gate: { minPassRate: 1, mustPassTags: ["money"] } });
    value.cases[0].tags = ["money"];
    const revision = await importDataset(value), graded = await run(revision, { runsPerCase: 5, minPassing: 4, allowRepeatSideEffects: true });
    assert.equal(calls.length, 10);
    assert.deepEqual(graded.cases.map(({ pass, fail, needed, status }) => [pass, fail, needed, status]), [[4, 1, 5, "fail"], [4, 1, 4, "pass"]]);
    assert.deepEqual([graded.executionIds.length, graded.experimentIds.length], [5, 5]);
    // Whichever pass is asked about, all five decide.
    for (const id of graded.experimentIds) assert.equal((await report(id)).gate.decision, "blocked");
    assert.equal(new Set(calls.map(item => item.replayRunId)).size, 10);
  },

  /** Nothing is ever sent again, whether the daemon was closed or lost its power. */
  async restart() {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    agent.reply = async (body, count) => { if (count > 2) await held; await answer("ok")(body, count); };
    const revision = await importDataset(file(2)), body = await request(revision, { runsPerCase: 3, allowRepeatSideEffects: true });
    const { id } = await api<ExecutionBatch>(BATCHES, 202, body);
    await until(async () => calls.length, count => count === 4);
    const closing = restart(); release(); await closing;
    const stopped = await batch(id);
    assert.equal(stopped.status, "interrupted"); assert.match(stopped.problem!, /Nothing was sent again/);
    // The one saved pass is clean, so it does not show why there is no verdict.
    assert.deepEqual([stopped.experimentIds.length, stopped.explainedBy], [1, null]);
    assert.deepEqual(stopped.cases.map(({ pass, inconclusive, status }) => [pass, inconclusive, status]), [[1, 2, "inconclusive"], [1, 2, "inconclusive"]]);
    // The missing passes leave no decision, although every saved one is clean.
    assert.equal((await report(stopped.experimentIds[0])).gate.decision, "noDecision");
    // The same request is answered with the stopped batch.
    assert.equal((await api<ExecutionBatch>(BATCHES, 202, body)).status, "interrupted");
    await api(BATCHES, 409, { ...body, concurrency: 1 });

    const record = db().query("SELECT record FROM dataset_execution_batches WHERE id=?").get(id) as { record: string }, lost = randomUUID();
    db().query("INSERT INTO dataset_execution_batches VALUES(?,?,?,'running','[]','[]',?,1)").run(lost, lost, "0".repeat(64), record.record);
    await restart();
    assert.equal((await batch(lost)).status, "interrupted");
    await Bun.sleep(300);
    assert.equal(calls.length, 4);
    assert.equal((await run(revision)).status, "completed");
  },

  async stop() {
    let release!: () => void, held = new Promise<void>(resolve => { release = resolve; });
    agent.reply = async (body, count) => { if (count > 2) await held; await answer("ok")(body, count).catch(() => {}); };
    const revision = await importDataset(file(2)), body = await request(revision, { runsPerCase: 2, allowRepeatSideEffects: true });
    const { id } = await api<ExecutionBatch>(BATCHES, 202, body);
    await api(BATCHES, 409, await request(revision));
    await until(async () => calls.length, count => count === 4);
    const running = await batch(id);
    assert.deepEqual([running.status, running.progress], ["running", { pass: 2, answered: 0, total: 2, waiting: false }]);
    assert.deepEqual((await api<{ items: ExecutionBatch[] }>(`${BATCHES}?datasetId=${revision.datasetId}`)).items.map(item => item.id), [id]);
    await api(`/api/evaluations/datasets/${revision.datasetId}`, 409, undefined, "DELETE");
    const cancelled = await api<ExecutionBatch>(`${BATCHES}/${id}/cancel`, 200, {});
    assert.deepEqual([cancelled.status, cancelled.experimentIds.length, statuses(cancelled)], ["cancelled", 1, ["inconclusive", "inconclusive"]]);
    const [saved] = await api<ExperimentSummary[]>("/api/evaluations/experiments");
    assert.deepEqual([saved.id, saved.status, saved.batchResult], [cancelled.experimentIds[0], "completed", { state: "stopped", saved: 1, pass: 0, fail: 0, inconclusive: 2, total: 2 }]);
    release();
    await Bun.sleep(200);
    assert.equal(calls.length, 4);
    assert.equal((await batch(id)).status, "cancelled");

    // A clear in the middle leaves the identity and nothing else, and what finishes afterwards writes nothing.
    held = new Promise<void>(resolve => { release = resolve; });
    const next = await request(revision, { runsPerCase: 2, allowRepeatSideEffects: true, name: "PRIVATE-MARKER" }), sent = calls.length;
    agent.reply = async (value, count) => { if (count > sent + 2) await held; await answer("ok")(value, count).catch(() => {}); };
    const cleared = await api<ExecutionBatch>(BATCHES, 202, next);
    await until(async () => calls.length, count => count === sent + 4);
    const clearing = api("/api/clear", 200, {}); await Bun.sleep(50); release(); await clearing;
    await Bun.sleep(300);
    await api(`${BATCHES}/${cleared.id}`, 410);
    assert.deepEqual(db().query("SELECT status,record FROM dataset_execution_batches WHERE id=?").get(cleared.id), { status: "interrupted", record: null });
    assert.equal((db().query("SELECT count(*) n FROM evaluation_experiments").get() as { n: number }).n, 0);
    const fresh = await importDataset(file(1));
    assert.equal((await run(fresh)).status, "completed");
  },

  /** One slow call loses its own case and nothing else, and every refusal comes before the agent acts. */
  async limits() {
    agent.reply = async (body, count) => { if (body.userMessage === "Order 2") await Bun.sleep(1500); await answer("ok")(body, count); };
    const revision = await importDataset(file(3)), graded = await run(revision, { callTimeoutMs: 400, concurrency: 1 });
    assert.deepEqual(statuses(graded), ["pass", "inconclusive", "pass"]);
    assert.equal((await api<DatasetExecution>(`/api/evaluations/executions/${graded.executionIds[0]}`)).cases[1].attempts[0].status, "timed_out");
    assert.equal((await report(graded.experimentIds[0])).gate.decision, "blocked");
    const large = await importDataset(file(50)), sent = calls.length;
    agent.reply = answer("ok");
    const slow = await run(large, { callTimeoutMs: 20_000 });
    const { deadline } = db().query("SELECT max(a.deadline_at-r.created_at) deadline FROM dataset_execution_attempts a JOIN dataset_execution_receipts r USING(execution_id) WHERE execution_id=?").get(slow.executionIds[0]) as { deadline: number };
    assert.ok(deadline >= 25 * 20_000, `${deadline}`);
    assert.equal(calls.length, sent + 50);

    const rubric = await importDataset(file(1, { rules: [isOk, { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Polite?", threshold: 1 }] }));
    await api(BATCHES, 400, await request(rubric));
    const unpriced = await importDataset(file(1, { rules: [isOk, { kind: "rubric", provider: "openai", model: "nobody-priced-this", rubric: "Polite?", threshold: 1 }] }));
    await api(BATCHES, 400, await request(unpriced, { judgeConsent: { maxCalls: 1, maxCostUsd: 1 } }));
    const good = await request(revision);
    for (const change of [{ runsPerCase: 0 }, { runsPerCase: 11, allowRepeatSideEffects: true }, { runsPerCase: 2 }, { minPassing: 2 }, { callTimeoutMs: 120_001 }, { traceWaitMs: 2999 }, { traceWaitMs: 30_001 }, { concurrency: 3 }, { allowSideEffects: false },
      { caseIds: [] }, { caseIds: ["unknown"] }, { caseIds: [revision.cases[0].id], rerunFailedFrom: "x" }, { extra: 1 }, { operationKey: "x" }, { name: null }]) await api(BATCHES, 400, { ...good, ...change });
    await api(BATCHES, 409, { ...good, datasetHash: "0".repeat(64) });
    await api(BATCHES, 409, { ...good, policyDigest: "0".repeat(64) });
    assert.equal(calls.length, sent + 50);
    // A policy that changes between two passes ends the batch with the reason.
    agent.reply = async (body, count) => { await answer("ok")(body, count); if (count === sent + 53) policy(["local"], true, "r2"); };
    const changed = await run(revision, { runsPerCase: 2, allowRepeatSideEffects: true, concurrency: 1 });
    assert.equal(changed.status, "interrupted"); assert.match(changed.problem!, /policy changed/); assert.equal(calls.length, sent + 53);
  },

  /** Exactly enough calls, and a cost limit that holds only when nothing is counted twice. */
  async judged() {
    const real = globalThis.fetch; let asked = 0;
    process.env.OPENAI_API_KEY = "synthetic-batch-key";
    globalThis.fetch = ((url: string, init: RequestInit) => {
      if (!String(url).startsWith("https://")) return real(url, init);
      asked++;
      return Promise.resolve(Response.json({ model: "gpt-6-luna", usage: { prompt_tokens: 20_000, completion_tokens: 1000 }, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ requirements: [{ id: "R1", note: "Polite", step: 0, met: "yes" }] }) } }] }));
    }) as typeof fetch;
    try {
      agent.reply = answer("ok");
      const revision = await importDataset(file(1, { rules: [isOk, { kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Polite", threshold: 1, evidence: {}, requirements: [{ id: "polite", text: "The reply is polite." }] }] }));
      const repeated = (judgeConsent: object) => run(revision, { runsPerCase: 3, allowRepeatSideEffects: true, judgeConsent });
      const exact = await repeated({ maxCalls: 3, maxCostUsd: 1 });
      assert.deepEqual([exact.status, exact.problem, exact.cases[0].pass, asked], ["completed", null, 3, 3]);
      const { reserved, charged } = db().query("SELECT reserved_microusd reserved,charged_microusd charged FROM provider_spend WHERE operation_id=? LIMIT 1").get(exact.id) as { reserved: number; charged: number };
      assert.equal((await repeated({ maxCalls: 3, maxCostUsd: (reserved + 2 * charged) / 1_000_000 })).cases[0].pass, 3);
      const short = await repeated({ maxCalls: 3, maxCostUsd: (reserved + 2 * charged - 1) / 1_000_000 });
      assert.deepEqual([short.cases[0].pass, short.cases[0].inconclusive, asked], [2, 1, 8]);
      // The agent can change real data, so it is not called for a pass that can no longer be judged.
      const acted = calls.length, poor = await repeated({ maxCalls: 3, maxCostUsd: (reserved + charged - 1) / 1_000_000 });
      assert.equal(poor.status, "interrupted"); assert.match(poor.problem!, /cost limit for the judge/); assert.deepEqual([calls.length - acted, asked], [2, 9]);
      const before = calls.length, stopped = await repeated({ maxCalls: 2, maxCostUsd: 1 });
      assert.equal(stopped.status, "interrupted"); assert.match(stopped.problem!, /limit for judge calls/); assert.deepEqual([calls.length - before, asked], [2, 11]);
      const idle = calls.length; delete process.env.OPENAI_API_KEY;
      await api(BATCHES, 400, await request(revision, { judgeConsent: { maxCalls: 1, maxCostUsd: 1 } })); assert.equal(calls.length, idle);
    } finally { globalThis.fetch = real; delete process.env.OPENAI_API_KEY; }
  },

  /** A profile that already holds everything it may keep. Limits that counted a lifetime would end dataset execution here for good. */
  async full() {
    agent.reply = answer("ok");
    const revision = await importDataset(file(50)), first = await run(revision), store = new ExecutionStore(db(), { assertCurrent() {} });
    const { callTimeoutMs: _call, runsPerCase: _runs, ...draft } = await request(revision);
    for (let index = 0; index < 99; index++) {
      const execution = freezeExecution(revision, parseExecutionRequest({ ...draft, operationKey: randomUUID(), timeoutMs: 1000 }));
      store.admit(execution, { costAccount: "a", policyDigest: draft.policyDigest, maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0 }); store.cancel(execution.id);
    }
    db().query(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<199) INSERT INTO evaluation_experiments
      SELECT 'filler-'||i,status,job_token,completed_checks,json_remove(data,'$.batch'),json_remove(summary,'$.batch'),1,1 FROM evaluation_experiments,n WHERE id=?`).run(first.experimentIds[0]);
    const kept = async () => (await api<ExecutionCapabilities>("/api/evaluations/executions/capabilities")).retained;
    assert.deepEqual((await kept()).attempts, { used: 5000, limit: 5000 });
    // A single execution is refused, so that a person chooses what to delete. A batch would otherwise stop halfway.
    const done = await run(revision, { runsPerCase: 5, allowRepeatSideEffects: true });
    assert.deepEqual([done.status, done.problem], ["completed", null]);
    assert.equal(done.cases.every(item => item.pass === 5), true);
    assert.equal((await kept()).attempts.used <= 5000, true);
    assert.deepEqual(db().query("SELECT count(*) n FROM evaluation_experiments").get(), { n: 200 });
    assert.equal((await report(done.experimentIds[4])).gate.decision, "passes");
  },
});
