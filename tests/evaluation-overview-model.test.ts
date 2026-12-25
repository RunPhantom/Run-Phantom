import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { DatasetRows } from "../app/src/components/evaluations/EvaluationOverview";
import { datasetRows, experimentRefreshInterval, experimentRows, percent, previousComparable, rowState } from "../app/src/components/evaluations/overview-model";
import type { Dataset, ExperimentSummary } from "../src/evaluations/protocol";

function experiment(id: string, overrides: Partial<ExperimentSummary> = {}): ExperimentSummary {
  return {
    evaluationVersion: 1, snapshotVersion: 1, id, name: id, datasetId: "d1", datasetName: "Checkout", datasetVersion: 2, datasetHash: "h2",
    status: "completed", verdict: "pass", createdAt: 1_000, completedAt: 1_500,
    summary: { total: 4, pass: 4, fail: 0, inconclusive: 0, passRate: 1 }, error: null, ...overrides,
  };
}
test("a prompt run whose checks all passed reads as passed, and one with an open check does not", () => {
  const shown = (pass: number, inconclusive: number, origin?: "promptRun") => { const item = experiment("a", { origin, verdict: "inconclusive", summary: { total: 2, pass, fail: 0, inconclusive, passRate: pass / 2 } }); return rowState({ experiment: item, passes: [item] }).verdict; };
  expect([shown(2, 0, "promptRun"), shown(1, 1, "promptRun"), shown(1, 0, "promptRun"), shown(2, 0)]).toEqual(["pass", "inconclusive", "inconclusive", "inconclusive"]);
});
const dataset = (id: string): Dataset => ({ id, name: id, latestVersion: 2, caseCount: 4, createdAt: 0 });
const appRequire = createRequire(new URL("../app/package.json", import.meta.url));
const { renderToStaticMarkup } = appRequire("react-dom/server");
const { createElement } = appRequire("react");

describe("evaluation overview model", () => {
  test("joins each dataset with its newest experiment and newest finished experiment", () => {
    const rows = datasetRows([dataset("d1"), dataset("d2")], [
      experiment("old", { createdAt: 100 }),
      experiment("running", { createdAt: 300, status: "running", verdict: null }),
      experiment("finished", { createdAt: 200 }),
    ]);
    expect(rows[0]).toMatchObject({ experimentCount: 3, latest: { id: "running" }, latestCompleted: { id: "finished" } });
    expect(rows[1]).toMatchObject({ experimentCount: 0, latest: null, latestCompleted: null });
  });

  test("compares only with the previous finished experiment on the same dataset revision", () => {
    const list = [
      experiment("a", { createdAt: 100 }),
      experiment("other-revision", { createdAt: 150, datasetVersion: 1, datasetHash: "h1" }),
      experiment("cancelled", { createdAt: 160, status: "cancelled" }),
      experiment("b", { createdAt: 200 }),
      experiment("c", { createdAt: 300 }),
    ];
    expect(previousComparable(list[4], list)?.id).toBe("b");
    expect(previousComparable(list[3], list)?.id).toBe("a");
    expect(previousComparable(list[0], list)).toBeNull();
    expect(previousComparable(experiment("live", { status: "running", createdAt: 400 }), list)).toBeNull();
  });

  test("skips older experiments graded with a different evaluation or snapshot version", () => {
    const list = [
      experiment("a", { createdAt: 100 }),
      experiment("old-evaluator", { createdAt: 200, evaluationVersion: 0 as unknown as 1 }),
      experiment("old-snapshot", { createdAt: 250, snapshotVersion: 0 as unknown as 1 }),
      experiment("c", { createdAt: 300 }),
    ];
    expect(previousComparable(list[3], list)?.id).toBe("a");
    expect(previousComparable(list[1], list)).toBeNull();
  });

  test("formats pass rates to one decimal place", () => {
    expect(percent(1 / 3)).toBe("33.3%");
    expect(percent(1)).toBe("100%");
  });

  test("skips partial, regraded, prompt and interrupted results, and other passes of the same batch", () => {
    const batch = (pass: number) => ({ batch: { id: "b", pass, passes: 2, minPassing: 2 } });
    const list = [
      experiment("full", { createdAt: 100 }), experiment("partial", { createdAt: 110, partial: { missing: [] } }), experiment("prompt", { createdAt: 120, origin: "promptRun" }),
      experiment("regrade", { createdAt: 130, derivedFrom: { experimentId: "full", mode: "rules", removedCases: [] } }), experiment("broken", { createdAt: 140, error: "Interrupted" }),
      experiment("one", { createdAt: 150, ...batch(1) }), experiment("two", { createdAt: 160, ...batch(2) }),
    ];
    expect(previousComparable(list[6], list)?.id).toBe("full");
  });

  test("lists a batch once, with every pass in order", () => {
    const batch = (pass: number, passes = 2) => ({ batch: { id: `b${passes}`, pass, passes, minPassing: passes } });
    const rows = experimentRows([experiment("two", batch(2)), experiment("single", batch(1, 1)), experiment("one", batch(1)), experiment("plain")]);
    expect(rows.map(row => [row.experiment.id, row.passes.length])).toEqual([["one", 2], ["single", 1], ["plain", 1]]);
  });

  test("the experiment list polls fast for outstanding work, slowly when idle or failing, and never stops", () => {
    expect(experimentRefreshInterval(undefined)).toBe(5000);
    expect(experimentRefreshInterval([])).toBe(5000);
    expect(experimentRefreshInterval([experiment("score"), experiment("stop", { status: "cancelled" })])).toBe(5000);
    for (const status of ["queued", "running"] as const) {
      expect(experimentRefreshInterval([experiment("score"), experiment("busy", { status })])).toBe(1500);
      expect(experimentRefreshInterval([experiment("busy", { status })], true)).toBe(5000);
    }
  });

  test("a full experiment list does not claim that a dataset was never run", () => {
    const render = (count: number) => renderToStaticMarkup(createElement(DatasetRows, { datasets: [dataset("d2")], experiments: Array.from({ length: count }, (_, i) => experiment(String(i))), overview: [], onOpen() {} }));
    expect(render(200)).toContain("No saved result");
    expect(render(200)).not.toContain("Not run yet");
    expect(render(3)).toContain("Not run yet");
  });
});
