import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

test("review a failure group, reconcile a disagreement and preview a rubric", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const rev = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  await startEvaluation(request, url, rev, EVALUATION_RUNS.rejected, "Declined");
  await page.goto(url + "/evaluations?section=experiments&datasetId=" + rev.datasetId);
  await page.getByRole("button", { name: "Open experiment Declined", exact: true }).click();
  const coverage = page.getByRole("region", { name: "Review coverage" });
  await coverage.getByRole("button", { name: "JSON value 1" }).click();
  await expect(coverage.getByRole("button", { name: "20% sample 1" })).toBeVisible();
  await page.getByRole("combobox", { name: "Review case", exact: true }).selectOption({ label: "Checkout result" });
  const save = page.getByRole("button", { name: "Save human review", exact: true });
  await save.click();
  await coverage.getByRole("button", { name: "Disagreements 1" }).click();
  await expect(coverage).toContainText("agree on 0 of 1");
  await page.getByRole("combobox", { name: "Human rating", exact: true }).selectOption("fail");
  await save.click();
  await expect(coverage).toContainText("agree on 1 of 1");
  await expect(coverage.getByRole("button", { name: "All cases 1" })).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${url}/evaluations/datasets/${rev.datasetId}`);
  await page.getByRole("combobox", { name: "Rule type", exact: true }).first().selectOption("rubric");
  await page.getByRole("combobox", { name: "How it is judged", exact: true }).first().selectOption("score");
  await page.getByText("Start with a rubric template").first().click();
  await page.getByRole("combobox", { name: "Rubric template", exact: true }).first().selectOption({ label: "Grounding in supplied context" });
  const text = page.getByRole("textbox", { name: "Rubric", exact: true }).first();
  await expect(text).toHaveValue("");
  await page.getByRole("button", { name: "Use this template" }).first().click();
  await expect(text).toHaveValue(/Use only facts/);
});

test("a hidden case cannot receive a rating from a filtered review", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const rev = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const update = await request.put(`${url}/api/evaluations/datasets/${rev.datasetId}`, { data: {
    expectedVersion: rev.version, cases: [
      { name: "Shape", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] },
      { name: "Value", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "jsonPath", path: "status", equals: "paid" }] },
    ],
  } });
  expect(update.ok()).toBe(true);
  await startEvaluation(request, url, await update.json(), EVALUATION_RUNS.rejected, "Mixed");
  await page.goto(url + "/evaluations/experiments");
  await page.getByRole("button", { name: "Open experiment Mixed", exact: true }).click();
  const select = page.getByRole("combobox", { name: "Review case", exact: true });
  const note = page.getByRole("textbox", { name: "Review note" });
  const rating = page.getByRole("combobox", { name: "Human rating" });
  await select.selectOption({ label: "Shape" });
  await note.fill("For Shape only");
  await rating.selectOption("fail");
  await page.getByRole("button", { name: "JSON value 1" }).click();
  await expect(select).toHaveValue("");
  await expect(select.getByRole("option", { name: "Shape" })).toHaveCount(0);
  const save = page.getByRole("button", { name: "Save human review", exact: true });
  await expect(save).toBeDisabled();
  await expect(note).toHaveValue("");
  await select.selectOption({ label: "Value" });
  await expect(rating).toHaveValue("pass");
  await expect(note).toHaveValue("");
  await note.fill("For Value only");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/experiments/*/reviews", async route => {
    if (route.request().method() === "POST") await held;
    await route.continue();
  });
  try {
    await save.click();
    await expect(note).toBeDisabled();
    await expect(select).toBeDisabled();
    await expect(rating).toBeDisabled();
  } finally { release(); }
  await expect(page.getByText(/Latest human review: Pass — For Value only/)).toBeVisible();
  await page.getByRole("button", { name: "All cases 2" }).click();
  await select.selectOption({ label: "Shape" });
  await expect(note).toHaveValue("For Shape only");
  await expect(rating).toHaveValue("fail");
});

test("a failed review keeps its case, rating and note ready to retry", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const saved = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Manual triage");
  await page.goto(url + "/evaluations?section=experiments&datasetId=" + revision.datasetId);
  await page.getByRole("button", { name: "Open experiment Manual triage", exact: true }).click();
  const coverage = page.getByRole("region", { name: "Review coverage" });
  await coverage.getByRole("combobox", { name: "Sample", exact: true }).selectOption("50");
  await expect(coverage.getByRole("button", { name: "50% sample 1" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Review case Checkout result" }).click();
  const form = page.getByRole("region", { name: "Human review", exact: true });
  const rating = form.getByRole("combobox", { name: "Human rating" });
  const note = form.getByRole("textbox", { name: "Review note" });
  const save = form.getByRole("button", { name: "Save human review" });
  await expect(rating).toBeFocused();
  await rating.selectOption("fail");
  await note.fill("Ask the customer for a receipt.");
  let fail = true;
  await page.route("**/experiments/*/reviews", async route => {
    if (fail && route.request().method() === "POST") {
      fail = false;
      return route.fulfill({ status: 409, json: { error: "Review could not be recorded." } });
    }
    await route.continue();
  });
  await save.click();
  await expect(form.getByRole("alert")).toContainText("Review could not be recorded.");
  await expect(note).toHaveValue("Ask the customer for a receipt.");
  await expect(rating).toHaveValue("fail");
  await save.click();
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.getByRole("status")).toContainText("Human review saved");
  await expect(note).toHaveValue("");
  await expect(coverage).toContainText("False passes 1");
  const history = await request.get(url + "/api/evaluations/experiments/" + saved.id + "/reviews");
  expect(await history.json()).toMatchObject([{ rating: "fail", note: "Ask the customer for a receipt." }]);
});
