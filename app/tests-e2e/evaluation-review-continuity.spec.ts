import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

async function startCases(request: APIRequestContext, url: string, names: string[], experiment = "Release check") {
  await seedEvaluationRuns(request, url);
  const initial = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const update = await request.put(`${url}/api/evaluations/datasets/${initial.datasetId}`, { data: {
    expectedVersion: initial.version,
    cases: names.map(name => ({ name, sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] })),
  } });
  expect(update.ok()).toBe(true);
  return startEvaluation(request, url, await update.json(), EVALUATION_RUNS.baseline, experiment);
}

async function openExperiment(page: Page, url: string, name = "Release check") {
  await page.goto(`${url}/evaluations`);
  await page.getByRole("button", { name: `Open experiment ${name}`, exact: true }).click();
  const form = page.getByRole("region", { name: "Human review", exact: true });
  await expect(form).toBeVisible();
  return {
    form,
    coverage: page.getByRole("region", { name: "Review coverage" }),
    reviewCase: form.getByRole("combobox", { name: "Review case" }),
    rating: form.getByRole("combobox", { name: "Human rating" }),
    note: form.getByRole("textbox", { name: "Review note" }),
    save: form.getByRole("button", { name: "Save human review" }),
  };
}

test("a filter that empties out stays off until it is chosen again", async ({ page, request, runPhantom }) => {
  await startCases(request, runPhantom.url, ["Shape", "Value", "Total"]);
  const { coverage, reviewCase, rating, save } = await openExperiment(page, runPhantom.url);
  const results = page.getByRole("region", { name: "Experiment results" }).getByRole("article");
  await reviewCase.selectOption({ label: "Shape" });
  await rating.selectOption("fail");
  await save.click();
  await coverage.getByRole("button", { name: "Disagreements 1" }).click();
  await expect(results).toHaveCount(1);
  await reviewCase.selectOption({ label: "Shape" });
  await rating.selectOption("pass");
  await save.click();
  await expect(coverage.getByRole("button", { name: "All cases 3" })).toHaveAttribute("aria-pressed", "true");
  await reviewCase.selectOption({ label: "Value" });
  await rating.selectOption("fail");
  await save.click();
  await expect(coverage.getByRole("button", { name: "Disagreements 1" })).toHaveAttribute("aria-pressed", "false");
  await expect(coverage.getByRole("button", { name: "All cases 3" })).toHaveAttribute("aria-pressed", "true");
  await expect(results).toHaveCount(3);
});
