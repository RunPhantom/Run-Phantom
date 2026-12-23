import { describe, expect, test } from "bun:test";
import { indexOlder } from "../src/evaluations/case-history";
import { loadSnapshot } from "../src/evaluations/loader";
import { withdrawResults } from "../src/evaluations/late-steps";
import { pendingCase } from "../src/evaluations/service";
import type { DatasetRevision } from "../src/evaluations/protocol";
import { daemon, says, sql } from "./helpers/evaluation-w3-c-daemon";

const app = daemon();
const { run, dataset, edit, grade, regrade, api, approve } = app;
const history = async (revision: DatasetRevision, index = 0, query = "") => (await api(`/datasets/${revision.datasetId}/cases/${revision.cases[index].id}/history${query}`)).body;
async function batch(revision: DatasetRevision, runs: string[], minPassing = runs.length) {
  const passes = runs.map((id, index) => app.service.enqueue({ name: `Batch ${index + 1}`, revision, results: revision.cases.map(item => pendingCase(item, id, loadSnapshot(id))), origin: { batch: { id: `batch-${runs.join()}`, pass: index + 1, passes: runs.length, minPassing } } }));
  await Promise.all(passes.map(item => item.finished)); return passes.map(item => item.experiment);
}

describe("the history of a case", () => {
  test("marks a changed input, changed checks and a changed check engine, and not a new name", async () => {
    run("a"); run("b", "Answer", { input: "Other" }); const first = dataset([{}]); await grade(first, ["a"], "one");
    const renamed = edit(first, cases => cases.map(item => ({ ...item, name: "Renamed", tags: ["x"] }))); await grade(renamed, ["a"], "two");
    const checks = edit(renamed, cases => cases.map(item => ({ ...item, rules: [says("Refused")] }))); await grade(checks, ["a"], "three");
    const input = edit(checks, cases => cases.map(item => ({ ...item, input: "Other" }))); await grade(input, ["b"], "four");
    const last = await grade(input, ["b"], "five");
    sql().query("UPDATE evaluation_case_index SET evaluator_versions='[\"code:3\"]' WHERE experiment_id=?").run(last.id);
    const { entries, caseName, hasMore, notIndexed } = await history(input);
    expect({ caseName, hasMore, notIndexed }).toEqual({ caseName: "Renamed", hasMore: false, notIndexed: 0 });
    expect(entries.map((item: { experimentName: string; changes: string[]; definitionChanged: boolean }) => [item.experimentName, item.changes.join(), item.definitionChanged]))
      .toEqual([["five", "versions", false], ["four", "input", true], ["three", "checks", true], ["two", "", false], ["one", "", false]]);
    expect(entries[2]).toMatchObject({ status: "fail", version: 4, runId: "a", totalTokens: 10, firstFailure: expect.any(String), partial: false, derivedFrom: null, origin: "agentRun" });
    // A shorter page still knows what changed at its last row.
    const page = await history(input, 0, "?limit=3"); expect(page.hasMore).toBe(true); expect(page.entries[2].changes).toEqual(["checks"]);
  });
  test("labels regrades and single passes", async () => {
    run("a"); run("b"); const first = dataset([{}]), before = await grade(first, ["a"]); await regrade(before.id, first.version); await batch(first, ["a", "b"]);
    const { entries } = await history(first);
    expect(entries.map((item: { derivedFrom: string | null; batch?: object }) => item.batch ?? item.derivedFrom)).toEqual([{ pass: 2, passes: 2 }, { pass: 1, passes: 2 }, before.id, null]);
  });
  test("older experiments are added 20 at a time, and one that cannot be read stays in the count", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    for (let index = 0; index < 25; index++) {
      const value = { ...before, id: `old-${index}`, createdAt: index }, { results: _, ...summary } = value;
      sql().query("INSERT INTO evaluation_experiments VALUES(?,'completed','t',1,?,?,?,1)").run(value.id, index === 24 ? "{}" : JSON.stringify(value), JSON.stringify(summary), value.createdAt);
    }
    const one = await history(first); expect(one.notIndexed).toBe(6); expect(one.entries).toHaveLength(20);
    const two = await history(first); expect(two.notIndexed).toBe(1); expect(two.entries).toHaveLength(25);
    expect(indexOlder(first.datasetId)).toBe(1);
  });
  test("an unknown case, a bad limit and a deleted dataset are refused", async () => {
    const first = dataset([{}]);
    expect((await api(`/datasets/${first.datasetId}/cases/nope/history`)).status).toBe(404);
    expect((await api(`/datasets/${first.datasetId}/cases/${first.cases[0].id}/history?limit=51`)).status).toBe(400);
    expect((await history(first)).entries).toEqual([]);
    expect((await api(`/datasets/nope/history`)).status).toBe(404);
  });
});

test("the history of a dataset counts each full run once and a batch by its own rule", async () => {
  run("a"); run("b", "Refused"); run("c"); const first = dataset([{}, {}]), one = await grade(first, ["a", "b"], "one");
  await regrade(one.id, first.version); await grade(first, ["a"], "partial", { allowMissing: true });
  const [pass] = await batch(first, ["a", "b", "c"], 2);
  const { body } = await api(`/datasets/${first.datasetId}/history`);
  expect(body.experiments.map((item: { name: string; pass: number; total: number }) => [item.name, item.pass, item.total])).toEqual([["Batch 3", 2, 2], ["one", 1, 2]]);
  expect(body.cases).toEqual([{ caseId: first.cases[0].id, statuses: ["pass", "pass"] }, { caseId: first.cases[1].id, statuses: ["pass", "fail"] }]);
  sql().query("DELETE FROM evaluation_experiments WHERE id=?").run(pass.id);
  expect((await api(`/datasets/${first.datasetId}/history`)).body.experiments).toHaveLength(1);
});

test("the overview gives the gate of the newest full run against the approved baseline", async () => {
  run("a"); run("b", "Refused"); const first = dataset([{}, {}]), read = async () => (await api("/overview")).body[0];
  expect(await read()).toMatchObject({ datasetId: first.datasetId, latestExperimentId: null, baselineId: null, gate: null, trend: [] });
  const before = await grade(first, ["a", "a"], "1.2"); await approve(before);
  expect(await read()).toMatchObject({ latestExperimentId: before.id, baselineId: before.id, baselineName: "1.2", gate: null });
  const after = await grade(first, ["b", "a"], "1.3"); await grade(first, ["a"], "partial", { allowMissing: true, caseIds: [first.cases[0].id] });
  expect(await read()).toMatchObject({ gate: "blocked", regressions: 1 });
  const second = edit(first, cases => cases.map(item => ({ ...item, name: "Renamed" }))), later = await grade(second, ["b", "a"]);
  expect(await read()).toMatchObject({ latestExperimentId: later.id, gate: "noDecision", waitingFor: "needsRegrade" });
  await regrade(before.id, second.version);
  expect(await read()).toMatchObject({ latestExperimentId: later.id, gate: "blocked", regressions: 1, summary: "1 regression. 1 case could not be compared." });
  expect(after.id).not.toBe(later.id);
  await app.extensions.beginClear(); app.service.reset(); (await import("../src/db")).clearAll(); app.extensions.finishClear();
  expect((await api("/overview")).body).toEqual([]);
});

test("steps that arrive after the grading change the overview, the history and the baseline at once", async () => {
  run("a"); run("b"); const first = dataset([{}, {}]), read = async () => (await api("/overview")).body[0], passed = async () => (await api(`/datasets/${first.datasetId}/history`)).body.experiments.map((item: { pass: number }) => item.pass);
  const [before] = await batch(first, ["a"]); await approve(app.service.getExperiment(before.id)); const [after] = await batch(first, ["b"]);
  expect(await read()).toMatchObject({ latestExperimentId: after.id, gate: "passes" }); expect(await passed()).toEqual([2, 2]);
  expect(withdrawResults(sql(), after.id, new Set([first.cases[0].id]))).toBe(true);
  expect(await read()).toMatchObject({ gate: "blocked", inconclusive: 1 }); expect(await passed()).toEqual([1, 2]);
  run("c"); const [later] = await batch(first, ["c"]);
  expect(await read()).toMatchObject({ latestExperimentId: later.id, gate: "passes" });
  withdrawResults(sql(), before.id, new Set([first.cases[1].id]));
  expect(await read()).toMatchObject({ gate: "blocked", summary: "1 case could not be compared." });
});
