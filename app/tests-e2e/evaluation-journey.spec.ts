import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

test("clearing the workspace removes linked evidence, result notes, draft inputs and stale selection URLs", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }], "Private reference");
  const experiment = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Private run");
  await page.goto(`${url}/evaluations?datasetId=${revision.datasetId}&version=2&runId=${EVALUATION_RUNS.baseline}`);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  await expect(page.getByRole("region", { name: "Source snapshot" })).toContainText('{"status":"paid"}');
  await page.getByRole("textbox", { name: "Case name", exact: true }).fill("Private case");
  await page.getByRole("combobox", { name: "View experiment" }).selectOption(experiment.id);
  await page.getByRole("textbox", { name: "Review note" }).fill("Private note");
  await page.getByRole("button", { name: "New dataset", exact: true }).click();
  await page.getByRole("textbox", { name: "Dataset name", exact: true }).fill("Private draft");

  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  await expect(page.getByRole("button", { name: "Create a dataset", exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${url}/evaluations`);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Source snapshot" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Experiment results" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("Private");
  await page.getByRole("button", { name: "Create a dataset" }).click();
  await expect(page.getByRole("textbox", { name: "Dataset name" })).toHaveValue("");
});

test("a dataset creation response delivered after clear cannot restore old data", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await page.goto(`${url}/evaluations`);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  await page.getByRole("button", { name: "Create a dataset" }).click();
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Cleared before delivery");
  let release!: () => void, created!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { created = resolve; });
  await page.route("**/api/evaluations/datasets", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    created();
    await held;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Create dataset", exact: true }).click();
  await pending;
  const response = page.waitForResponse(item => item.request().method() === "POST" && item.url().endsWith("/api/evaluations/datasets"));
  try {
    expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    release();
  }
  expect((await response).status()).toBe(201);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByRole("button", { name: "Create a dataset" })).toBeVisible();
  await expect(page).toHaveURL(`${url}/evaluations`);
  await expect(page.locator("body")).not.toContainText("Cleared before delivery");
});
