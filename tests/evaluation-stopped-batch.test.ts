import { describe, expect, test } from "bun:test";
import { loadSnapshot } from "../src/evaluations/loader";
import type { DatasetRevision, ExperimentSummary } from "../src/evaluations/protocol";
import { pendingCase } from "../src/evaluations/service";
import { batchName, batchText, experimentRows, previousComparable, rowState, savedRuns } from "../app/src/components/evaluations/overview-model";
import { daemon, sql } from "./helpers/evaluation-w3-c-daemon";
import { batch as passesOf, lettered } from "./helpers/evaluation-w3-c";

const app = daemon();
const { run, dataset, grade, api } = app;
const list = async () => (await api("/experiments")).body as ExperimentSummary[];
let batches = 0;
async function save(revision: DatasetRevision, runs: string[], passes: number, status: string, minPassing = passes) {
  // The identity of a batch outlives a clear, so each one needs its own.
  const id = `batch-${++batches}`;
  sql().query("INSERT INTO dataset_execution_batches VALUES(?,?,?,?,'[]','[]',NULL,1)").run(id, id, "0".repeat(64), status);
  const queued = runs.map((run, index) => app.service.enqueue({ name: `Batch · run ${index + 1} of ${passes}`, revision, results: revision.cases.map(item => pendingCase(item, run, loadSnapshot(run))), origin: { batch: { id, pass: index + 1, passes, minPassing } } }));
  await Promise.all(queued.map(item => item.finished));
}

describe("the experiments list", () => {
  test("says that a batch was stopped and how many passes were saved", async () => {
    run("a"); await save(dataset([{}, {}, {}]), ["a"], 4, "cancelled");
    const [row] = experimentRows(await list());
    expect(row.experiment.batchResult).toMatchObject({ state: "stopped", saved: 1 });
    expect(rowState(row)).toEqual({ state: "stopped", verdict: null });
    expect(batchText(row)).toEqual({ status: "Stopped · 1 of 4 runs saved", rate: "3 of 3 in the saved run", note: "No result" });
  });
  test("a batch between two passes is still running", async () => {
    run("a"); await save(dataset([{}]), ["a"], 2, "running");
    const [row] = experimentRows(await list());
    expect(rowState(row)).toEqual({ state: "active", verdict: null });
    expect(batchText(row).status).toBe("Running · 1 of 2 runs saved");
  });
  test("a finished batch has the verdict of all its passes", async () => {
    run("a"); run("b", "Refused"); run("c"); const revision = dataset([{}, {}]);
    await save(revision, ["a", "b", "c"], 3, "completed", 2);
    let [row] = experimentRows(await list());
    expect(row.experiment.batchResult).toEqual({ state: "finished", saved: 3, pass: 2, fail: 0, inconclusive: 0, total: 2 });
    expect([rowState(row), batchText(row)]).toEqual([{ state: "completed", verdict: "pass" }, { status: "Finished", rate: "2 of 2 cases passed", note: null }]);
    sql().query("DELETE FROM evaluation_experiments").run();
    await save(revision, ["a", "b"], 2, "completed"); [row] = experimentRows(await list());
    expect(rowState(row)).toEqual({ state: "completed", verdict: "fail" });
  });
  test("an ordinary experiment carries no batch result", async () => {
    run("a"); await grade(dataset([{}]), ["a"]);
    const [row] = experimentRows(await list());
    expect(row.experiment.batchResult).toBeUndefined(); expect(rowState(row)).toEqual({ state: "completed", verdict: "pass" });
  });
});

test("a stopped batch is no earlier result to compare with", () => {
  const [stopped] = passesOf("s", ["pp", "pp"], 2, { createdAt: 5 }), whole = lettered("w", "pp", { createdAt: 1 }), next = lettered("n", "pp", { createdAt: 9 });
  const listed = [next, { ...stopped, batchResult: { state: "stopped" as const, saved: 1, pass: 0, fail: 0, inconclusive: 2, total: 2 } }, whole];
  expect(previousComparable(next, listed)?.id).toBe("w");
  expect(previousComparable(listed[1], listed)).toBeNull();
});

test("a row names the whole batch, whichever words its passes were saved with", () => {
  for (const name of ["Agent 2.0 · run 2 of 3", "Agent 2.0 · pass 2 of 3"]) expect(batchName({ ...passesOf("b", ["p", "p", "p"])[1], name })).toBe("Agent 2.0");
});

test("saved runs are counted against the whole batch", () => {
  expect(savedRuns({ saved: 1 }, { passes: 3 })).toBe("1 of 3 runs per case");
});
