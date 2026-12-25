import { describe, expect, test } from "bun:test";
import { loadSnapshot } from "../src/evaluations/loader";
import type { DatasetRevision, MissingReason } from "../src/evaluations/protocol";
import { NOT_STARTED } from "../src/evaluations/case-history";
import { pendingCase } from "../src/evaluations/service";
import { daemon, sql } from "./helpers/evaluation-w3-c-daemon";

const app = daemon();
const { run, dataset, grade, api, approve } = app;
const read = async () => (await api("/overview")).body[0];

/** One pass of a batch, as the daemon saves it when the agent gave no usable run for some cases. */
async function pass(revision: DatasetRevision, runs: readonly string[], batch: { id: string; pass: number; passes: number }) {
  const given = revision.cases.flatMap((item, index) => ["noRun", "notSelected", "notStarted"].includes(runs[index]) ? [] : [pendingCase(item, runs[index], loadSnapshot(runs[index]))]);
  const missing = revision.cases.flatMap((item, index) => given.some(result => result.caseId === item.id) ? [] : [{ caseId: item.id, caseName: item.name, ...(runs[index] === "notStarted" ? { reason: "notSelected" as const, detail: NOT_STARTED } : { reason: runs[index] as MissingReason }) }]);
  const { experiment, finished } = app.service.enqueue({ name: `${batch.id} ${batch.pass}`, revision, results: given, missing, origin: { batch: { ...batch, minPassing: batch.passes } } });
  await finished;
  return app.service.getExperiment(experiment.id);
}
async function passed() {
  run("a"); run("b"); run("bad", "Sorry");
  const first = dataset([{}, {}]), before = await grade(first, ["a", "a"], "before");
  await approve(before);
  const after = await grade(first, ["b", "b"], "after");
  expect(await read()).toMatchObject({ latestExperimentId: after.id, gate: "passes" });
  return { first, after };
}

describe("a newest run of the whole dataset that did not finish every case", () => {
  test("replaces an older result that passed, and blocks", async () => {
    const { first } = await passed(), broken = await pass(first, ["bad", "noRun"], { id: "one", pass: 1, passes: 1 });
    expect(await read()).toMatchObject({ latestExperimentId: broken.id, gate: "blocked", regressions: 1, latest: { pass: 0, fail: 1, inconclusive: 1, total: 2 }, summary: "1 regression. 1 case could not be checked." });
  });

  test("counts when every pass of a batch is there and one of them lacks a case", async () => {
    const { first } = await passed();
    run("c"); run("d");
    await pass(first, ["c", "c"], { id: "two", pass: 1, passes: 2 }); await pass(first, ["d", "noRun"], { id: "two", pass: 2, passes: 2 });
    const row = await read();
    expect(app.service.getExperiment(row.latestExperimentId).batch?.id).toBe("two");
    expect(row).toMatchObject({ gate: "blocked", latest: { pass: 1, fail: 0, inconclusive: 1, total: 2 }, summary: "1 case could not be checked." });
  });

  test("is shown without a baseline too", async () => {
    run("bad", "Sorry");
    const first = dataset([{}, {}]), broken = await pass(first, ["bad", "noRun"], { id: "one", pass: 1, passes: 1 });
    expect(await read()).toMatchObject({ latestExperimentId: broken.id, gate: null, latest: { fail: 1, inconclusive: 1, total: 2 } });
  });

  test("is replaced by the next full run", async () => {
    const { first } = await passed();
    await pass(first, ["bad", "noRun"], { id: "one", pass: 1, passes: 1 });
    const fresh = await grade(first, ["b", "b"], "fresh");
    expect(await read()).toMatchObject({ latestExperimentId: fresh.id, gate: "passes" });
  });

  test("a run of chosen cases only never replaces the latest result", async () => {
    const { first, after } = await passed();
    await pass(first, ["bad", "notSelected"], { id: "one", pass: 1, passes: 1 });
    expect(await read()).toMatchObject({ latestExperimentId: after.id, gate: "passes" });
  });

  test("is no point of the trend, which compares full results", async () => {
    const { first } = await passed(), { trend } = await read();
    await pass(first, ["bad", "noRun"], { id: "one", pass: 1, passes: 1 });
    expect((await read()).trend).toEqual(trend);
  });

  test("counts when a batch stopped before its last pass", async () => {
    const { first } = await passed();
    run("c"); await pass(first, ["bad", "c"], { id: "stopped", pass: 1, passes: 3 });
    const row = await read();
    expect(app.service.getExperiment(row.latestExperimentId).batch?.id).toBe("stopped");
    expect(row.gate).toBe("noDecision");
  });

  test("counts when it was cancelled or ended with an error", async () => {
    const { first } = await passed();
    for (const [state, error] of [["cancelled", null], ["completed", "Evaluation interrupted by an internal error"]] as const) {
      const last = await grade(first, ["bad", "b"], state);
      sql().query("UPDATE evaluation_experiments SET status=$state,data=json_set(data,'$.status',$state,'$.error',$error),summary=json_set(summary,'$.status',$state,'$.error',$error) WHERE id=$id").run({ $state: state, $error: error, $id: last.id });
      expect(await read()).toMatchObject({ latestExperimentId: last.id, gate: "noDecision" });
    }
  });

  test("counts when an own command stopped at its first run, which leaves the other cases unstarted", async () => {
    const { first } = await passed(), broken = await pass(first, ["bad", "notStarted"], { id: "one", pass: 1, passes: 1 });
    expect(await read()).toMatchObject({ latestExperimentId: broken.id, gate: "noDecision" });
  });

  test("a hand-picked run for some cases replaces a result only with a failure", async () => {
    const { first, after } = await passed(), some = async (id: string) => app.finished((await api("/experiments", { datasetId: first.datasetId, name: id, assignments: [{ caseId: first.cases[0].id, runId: id }], allowMissing: true })).body.id as string);
    await some("b");
    expect(await read()).toMatchObject({ latestExperimentId: after.id, gate: "passes" });
    const failed = await some("bad");
    expect(await read()).toMatchObject({ latestExperimentId: failed.id, gate: "blocked", regressions: 1 });
  });
});
