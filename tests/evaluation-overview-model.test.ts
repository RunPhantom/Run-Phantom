import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { DatasetsTable, PassRateHistogram } from "../app/src/components/evaluations/EvaluationOverview";
import { datasetRows, experimentRefreshInterval, passRateBins, percent, previousComparable } from "../app/src/components/evaluations/overview-model";
import type { Dataset, ExperimentSummary } from "../src/evaluations/protocol";

function experiment(id: string, overrides: Partial<ExperimentSummary> = {}): ExperimentSummary {
  return {
    evaluationVersion: 1, snapshotVersion: 1, id, name: id, datasetId: "d1", datasetName: "Checkout", datasetVersion: 2, datasetHash: "h2",
    status: "completed", verdict: "pass", createdAt: 1_000, completedAt: 1_500,
    summary: { total: 4, pass: 4, fail: 0, inconclusive: 0, passRate: 1 }, error: null, ...overrides,
  };
}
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

  test("bins finished pass rates into ten buckets with 100% in the last one", () => {
    const bins = passRateBins([
      experiment("all", { summary: { total: 2, pass: 2, fail: 0, inconclusive: 0, passRate: 1 } }),
      experiment("none", { summary: { total: 2, pass: 0, fail: 2, inconclusive: 0, passRate: 0 } }),
      experiment("third", { summary: { total: 3, pass: 1, fail: 2, inconclusive: 0, passRate: 1 / 3 } }),
      experiment("running", { status: "running" }),
      experiment("empty", { summary: { total: 0, pass: 0, fail: 0, inconclusive: 0, passRate: 0 } }),
    ]);
    expect(bins).toHaveLength(10);
    expect(bins.map(bin => bin.count)).toEqual([1, 0, 0, 1, 0, 0, 0, 0, 0, 1]);
    expect(passRateBins([experiment("running", { status: "running" })])).toEqual([]);
  });

  test("formats pass rates to one decimal place", () => {
    expect(percent(1 / 3)).toBe("33.3%");
    expect(percent(1)).toBe("100%");
  });

  test("the perfect count excludes 90% and 98% results in the same chart bin as 100%", () => {
    const experiments = [
      experiment("perfect"),
      experiment("one failed", { verdict: "fail", summary: { total: 10, pass: 9, fail: 1, inconclusive: 0, passRate: 0.9 } }),
      experiment("one ungraded", { verdict: "inconclusive", summary: { total: 50, pass: 49, fail: 0, inconclusive: 1, passRate: 0.98 } }),
      experiment("cancelled", { status: "cancelled" }),
      experiment("empty", { summary: { total: 0, pass: 0, fail: 0, inconclusive: 0, passRate: 0 } }),
    ];
    expect(passRateBins(experiments)[9].count).toBe(3);
    const html = renderToStaticMarkup(createElement(PassRateHistogram, { experiments }));
    expect(html).toContain("3 finished experiments. 1 passed every case.");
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

  test("an absent dataset in a capped experiment list does not imply it was never run", () => {
    const experiments = Array.from({ length: 50 }, (_, i) => experiment(String(i)));
    const html = renderToStaticMarkup(createElement(DatasetsTable, {
      datasets: [dataset("d2")], experiments, selectedId: "", onOpen() {},
    }));
    expect(html).toContain("None in newest 50");
    expect(html).not.toContain("Not run yet");
    expect(html).not.toContain("0 experiments");
  });
});
