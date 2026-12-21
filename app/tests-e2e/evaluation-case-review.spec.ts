import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";
import type { DatasetRevision } from "../src/api/evaluations";

test("one summary request per page and keyboard review of frozen evidence", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const first = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  const dataset = await request.put(`${url}/api/evaluations/datasets/${first.datasetId}`, { data: {
    expectedVersion: first.version,
    cases: ["Payment state", "Submitted"].map((name, i) => ({ name, sourceRunId: EVALUATION_RUNS.baseline,
      rules: i ? [{ kind: "tools", operation: "required", names: ["submit_order"] }] : first.cases[0].rules })),
  } });
  expect(dataset.status()).toBe(201);
  const rev = await dataset.json() as DatasetRevision;
  await startEvaluation(request, url, rev, EVALUATION_RUNS.baseline, "Approved");
  await startEvaluation(request, url, rev, EVALUATION_RUNS.rejected, "Declined");
  await startEvaluation(request, url, rev, EVALUATION_RUNS.repaired, "Recovered");
  const calls: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/api/evaluations/compare")) calls.push(new URL(req.url()).pathname);
  });
  await page.goto(url + "/evaluations");
  const show = page.getByRole("button", { name: "Show 1 regression against Approved" });
  await expect(show).toBeVisible();
  expect(calls).toEqual(["/api/evaluations/compare-summaries"]);
  await show.click();
  const pane = page.getByRole("region", { name: "Experiment comparison", exact: true });
  await expect(pane.locator("del")).toContainText("paid");
  await expect(pane.locator("ins")).toContainText("declined");
  await expect(pane.getByRole("link", { name: "2. submit_order" })).toHaveCount(2);
  await pane.getByRole("button", { name: "All 2", exact: true }).click();
  const cases = pane.getByRole("list", { name: "Compared cases" }).getByRole("button");
  await cases.first().press("ArrowDown");
  await expect(cases.last()).toBeFocused();
  await expect(pane.getByText("No rule verdict changed.")).toBeVisible();
  await cases.last().press("k");
  await expect(cases.first()).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pane.getByRole("link", { name: "Open candidate run" })).toBeVisible();
  expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});
