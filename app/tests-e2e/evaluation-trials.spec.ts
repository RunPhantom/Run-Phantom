import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { seedEvaluationRuns, createEvaluationDataset, startEvaluation, EVALUATION_RUNS } from "./evaluation-fixture";
import type { DatasetRevision, Experiment } from "../../src/evaluations/protocol";

/** Ticks experiments in the experiment list and opens them as repeats. */
async function viewAsRepeats(page: Page, url: string, names: readonly string[]) {
  await page.goto(`${url}/evaluations/experiments`);
  for (const name of names) await page.getByRole("checkbox", { name: `Select ${name}`, exact: true }).check();
  const selection = page.getByRole("group", { name: "Selected experiments", exact: true });
  await expect(selection.getByRole("status").first()).toHaveText(`${names.length} selected`);
  await selection.getByRole("button", { name: "View as repeats", exact: true }).click();
}

for (const caseCount of [1, 2]) test(`explicit repeated trials preserve mixed outcomes and export the displayed selection (${caseCount} cases)`, async ({ page, request, runPhantom }, testInfo) => {
  await seedEvaluationRuns(request, runPhantom.url);
  let revision = await createEvaluationDataset(request, runPhantom.url, [{ kind: "output", operation: "equals", value: '{"status":"paid"}' }]);
  if (caseCount === 2) {
    const response = await request.put(`${runPhantom.url}/api/evaluations/datasets/${revision.datasetId}`, { data: {
      expectedVersion: revision.version,
      cases: ["Checkout result", "Second checkout result"].map(name => ({ name, sourceRunId: EVALUATION_RUNS.baseline, rules: revision.cases[0].rules })),
    } });
    expect(response.status()).toBe(201);
    revision = await response.json() as DatasetRevision;
  }
  const trials: Array<{ id: string; name: string }> = [];
  for (const [index, runId] of [EVALUATION_RUNS.baseline, EVALUATION_RUNS.rejected, EVALUATION_RUNS.mismatch, EVALUATION_RUNS.baseline].entries()) {
    const name = `Trial ${index + 1}`;
    const response = await request.post(`${runPhantom.url}/api/evaluations/experiments`, { data: { datasetId: revision.datasetId, name, assignments: revision.cases.map(item => ({ caseId: item.id, runId })) } });
    expect(response.status()).toBe(202); const value = await response.json() as Experiment;
    await expect.poll(async () => (await (await request.get(`${runPhantom.url}/api/evaluations/experiments/${value.id}`)).json() as Experiment).status).toBe("completed");
    trials.push({ id: value.id, name });
  }
  await viewAsRepeats(page, runPhantom.url, trials.slice(0, 3).map(trial => trial.name));
  const panel = page.getByRole("region", { name: "Repeated trial analysis" });
  const result = panel.getByLabel("Repeated trial results");
  await expect(result).toContainText(`3 selected trials · ${caseCount === 1 ? "1 case" : "2 cases"} · ${3 * caseCount} case-trial outcomes`);
  await expect(result).toContainText(`Pass: ${caseCount} · Fail: ${caseCount} · Could not check: ${caseCount}`);
  await expect(result).toContainText("not a confidence interval");
  const downloadPromise = page.waitForEvent("download"); await panel.getByRole("button", { name: "Download trial analysis JSON" }).click();
  const download = await downloadPromise; const file = testInfo.outputPath(download.suggestedFilename()); await download.saveAs(file);
  const text = await readFile(file, "utf8"); const report = JSON.parse(text);
  expect(report.format).toBe("runphantom-repeated-trial-analysis/v1"); expect(report.trials.map((item: { experimentId: string }) => item.experimentId)).toEqual(trials.slice(0, 3).map(item => item.id));
  expect(report.summary).toMatchObject({ pass: caseCount, fail: caseCount, inconclusive: caseCount, total: 3 * caseCount }); expect(text).not.toContain("Describe the result of this checkout.");
  await result.screenshot({ path: testInfo.outputPath(`repeated-trial-results-${caseCount}-cases.png`) });
  await result.getByRole("button", { name: "Trial 1: Passed", exact: true }).first().click();
  await expect(page).toHaveURL(`${runPhantom.url}/evaluations/experiments/${trials[0].id}?case=${revision.cases[0].id}`);
  await expect(page.getByRole("article", { name: "Checkout result: pass", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Experiment results", exact: true })).toContainText(caseCount === 1 ? "1 / 1 case passed" : "2 / 2 cases passed");
  await page.getByRole("region", { name: "Experiment results", exact: true }).getByText(caseCount === 1 ? "1 / 1 case passed" : "2 / 2 cases passed").screenshot({ path: testInfo.outputPath(`experiment-summary-${caseCount}-cases.png`) });
  await page.goBack();
  await expect(panel.getByLabel("Repeated trial results")).toBeVisible();
  await viewAsRepeats(page, runPhantom.url, trials.map(trial => trial.name));
  await expect(panel.getByRole("alert")).toContainText("same captured run");
  await expect(panel.getByRole("alert").getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(panel.getByLabel("Repeated trial results")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Download trial analysis JSON" })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("trial matrix isolates repeated check failures and reviewed disagreements across screen sizes", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const initial = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const response = await request.put(`${url}/api/evaluations/datasets/${initial.datasetId}`, { data: {
    expectedVersion: initial.version,
    cases: [
      { name: "Payment status", rules: [{ kind: "jsonPath", path: "status", equals: "paid" }] },
      { name: "No submission before approval", rules: [{ kind: "json" }, { kind: "tools", operation: "forbidden", names: ["submit_order"] }] },
      { name: "Valid response", rules: [{ kind: "json" }] },
      { name: "Token ceiling", rules: [{ kind: "budget", metric: "totalTokens", max: 200 }] },
    ].map(item => ({ ...item, sourceRunId: EVALUATION_RUNS.baseline })),
  } });
  expect(response.status()).toBe(201);
  const revision = await response.json() as DatasetRevision;
  const runs = [EVALUATION_RUNS.baseline, EVALUATION_RUNS.rejected, EVALUATION_RUNS.missing];
  const trials: Experiment[] = [];
  for (const [index, name] of ["Before update", "After update", "After retry"].entries()) {
    trials.push(await startEvaluation(request, url, revision, runs[index], name));
  }
  for (const [trial, index, rating] of [[0, 0, "fail"], [1, 1, "pass"], [2, 2, "pass"], [2, 3, "fail"]] as const) {
    const saved = await request.post(`${url}/api/evaluations/experiments/${trials[trial].id}/reviews`, { data: {
      caseId: revision.cases[index].id, rating, note: "Private reviewer detail",
    } });
    expect(saved.status()).toBe(201);
  }
  await viewAsRepeats(page, url, trials.map(trial => trial.name));
  const panel = page.getByRole("region", { name: "Repeated trial analysis" });
  const result = panel.getByLabel("Repeated trial results");
  const matrix = result.getByRole("table", { name: "Case outcomes by experiment" });
  await expect(matrix.getByRole("row")).toHaveCount(5);
  for (const label of ["Always passed", "Sometimes passed", "Never passed", "Unresolved"]) {
    await expect(result.getByRole("button", { name: label + " 1", exact: true })).toBeVisible();
  }
  await expect(result).toContainText("1 false pass");
  await expect(result).toContainText("1 false fail");
  await expect(result).toContainText("1 excluded");
  await expect(result).not.toContainText("Private reviewer detail");
  await page.setViewportSize({ width: 1280, height: 1200 });
  await panel.screenshot({ path: testInfo.outputPath("trial-matrix-desktop.png") });
  await result.getByRole("button", { name: "Disagreements 2" }).click();
  await expect(matrix.getByRole("row")).toHaveCount(3);
  await result.getByRole("button", { name: "Repeated failures 1" }).click();
  await expect(matrix.getByRole("row")).toHaveCount(2);
  const inspect = matrix.getByRole("button", { name: "Inspect No submission before approval" });
  await inspect.focus();
  await page.keyboard.press("Enter");
  const details = page.getByRole("dialog", { name: "No submission before approval" });
  await expect(details).toContainText("Check 2 · Tool path");
  await expect(details).toContainText("3 of 3 trials failed");
  await expect(details.getByRole("link", { name: "Open run" }).first()).toHaveAttribute("href", `/runs/${runs[0]}`);
  await expect(details.getByRole("link", { name: "Review in queue" }).first()).toHaveAttribute("href", `/review-queues?runId=${runs[0]}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await details.screenshot({ path: testInfo.outputPath("trial-evidence-mobile.png") });
  expect(await details.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(inspect).toBeFocused();
  for (const trial of trials.slice(0, 2)) {
    await inspect.press("Enter");
    await details.getByRole("button", { name: `Open experiment ${trial.name}`, exact: true }).press("Enter");
    await expect(details).toHaveCount(0);
    await expect(page).toHaveURL(`${url}/evaluations/experiments/${trial.id}?case=${revision.cases[1].id}`);
    const opened = page.getByRole("dialog", { name: "Case details", exact: true }).getByRole("article", { name: "No submission before approval: fail", exact: true });
    await expect(opened.getByRole("heading", { name: "No submission before approval", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("heading", { name: trial.name, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Failed No submission before approval", exact: true })).toBeFocused();
    await page.goBack();
    await expect(inspect).toBeVisible();
  }
  await result.getByRole("button", { name: "All cases 4" }).click();
  await expect(matrix.getByRole("row")).toHaveCount(5);
  await page.setViewportSize({ width: 390, height: 1200 });
  await result.screenshot({ path: testInfo.outputPath("trial-matrix-mobile.png") });
  for (const width of [768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  const scroll = result.getByRole("region", { name: "Trial outcomes" });
  await scroll.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => scroll.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await result.getByRole("button", { name: "Unresolved 1" }).click();
  await expect(matrix.getByRole("row")).toHaveCount(2);
  await expect(matrix).toContainText("Token ceiling");
  const corrected = await request.post(`${url}/api/evaluations/experiments/${trials[0].id}/reviews`, { data: {
    caseId: revision.cases[0].id, rating: "pass", note: "Updated private rating",
  } });
  expect(corrected.status()).toBe(201);
  const download = page.waitForEvent("download");
  await panel.getByRole("button", { name: "Download trial analysis JSON" }).click();
  const file = testInfo.outputPath("filtered-analysis.json");
  await (await download).saveAs(file);
  const text = await readFile(file, "utf8");
  expect(text).not.toContain("Private reviewer detail");
  const report = JSON.parse(text);
  expect(report.cases).toHaveLength(4);
  expect(report.reviews).toEqual({ agree: 1, falsePass: 1, falseFail: 1, excluded: 1 });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(result).toContainText("2 of 3 agreed");
  await expect(result).toContainText("0 false passes");
  await expect(result).not.toContainText("Updated private rating");
  await expect(matrix.getByRole("row")).toHaveCount(2);
  await result.getByRole("button", { name: "All cases 4" }).click();
  await expect(matrix.getByRole("row")).toHaveCount(5);
  await page.goto(url + "/evaluations/experiments");
  const selection = page.getByRole("group", { name: "Selected experiments", exact: true });
  await page.getByRole("checkbox", { name: "Select Before update", exact: true }).check();
  await expect(selection.getByRole("status").first()).toHaveText("1 selected");
  await expect(selection.getByRole("button", { name: "View as repeats", exact: true })).toHaveCount(0);
  await selection.getByRole("button", { name: "Clear selection", exact: true }).click();
  await expect(selection).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Select Before update", exact: true })).not.toBeChecked();
  await page.goto(`${url}/evaluations/experiments/repeats?ids=${trials[0].id}`);
  await expect(panel).toContainText("Choose at least two finished experiments in the list");
  await expect(result).toHaveCount(0);
});

test("trial pagination resets when filtering and the picker guards against a different revision", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const original = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await startEvaluation(request, url, original, EVALUATION_RUNS.baseline, "Old revision");
  const response = await request.put(`${url}/api/evaluations/datasets/${original.datasetId}`, { data: {
    expectedVersion: original.version,
    cases: Array.from({ length: 9 }, (_, index) => ({
      name: `Checkout ${index + 1}`, sourceRunId: EVALUATION_RUNS.baseline,
      rules: index === 8 ? [{ kind: "jsonPath", path: "status", equals: "paid" }] : [{ kind: "json" }],
    })),
  } });
  expect(response.status()).toBe(201);
  const current = await response.json() as DatasetRevision;
  await startEvaluation(request, url, current, EVALUATION_RUNS.baseline, "Capture A");
  await startEvaluation(request, url, current, EVALUATION_RUNS.rejected, "Capture B");
  const panel = page.getByRole("region", { name: "Repeated trial analysis" });
  const result = panel.getByLabel("Repeated trial results");
  await viewAsRepeats(page, url, ["Capture B", "Old revision"]);
  await expect(panel.getByRole("alert")).toContainText("identical dataset revisions");
  await expect(result).toHaveCount(0);
  await panel.getByRole("alert").getByRole("link", { name: "Choose experiments", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Select Old revision", exact: true })).toBeEnabled();
  await viewAsRepeats(page, url, ["Capture B", "Capture A"]);
  await expect(result).toContainText("1–8 of 9 cases");
  await expect(result.getByRole("button", { name: "Previous cases" })).toBeDisabled();
  await result.getByRole("button", { name: "Next cases" }).click();
  await expect(result).toContainText("Case 9 of 9");
  await expect(result.getByRole("button", { name: "Inspect Checkout 9" })).toBeVisible();
  await result.getByRole("button", { name: "Always passed 8" }).click();
  await expect(result.getByRole("button", { name: "Inspect Checkout 1" })).toBeVisible();
  await expect(result.getByRole("button", { name: "Next cases" })).toHaveCount(0);
  await expect(result.getByRole("button", { name: "Repeated failures 0" })).toBeDisabled();
  await page.route("**/api/evaluations/analyses/repeated-trials", async route => {
    const response = await route.fetch();
    const report = await response.json();
    delete report.patterns;
    delete report.reviews;
    await route.fulfill({ response, json: report });
  }, { times: 1 });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Update the Run Phantom daemon");
  await expect(result).toHaveCount(0);
});

test("review links keep the source run and a workspace clear removes every retained result", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Before update");
  await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "After update");
  expect((await request.post(`${url}/api/review-queues`, { data: { name: "Checkout failures" } })).status()).toBe(201);
  const result = page.getByLabel("Repeated trial results");
  const analyze = () => viewAsRepeats(page, url, ["Before update", "After update"]);
  await analyze();
  await result.getByRole("button", { name: "Inspect Checkout result" }).click();
  await page.getByRole("dialog").getByRole("listitem").filter({ hasText: "After update" }).getByRole("link", { name: "Review in queue" }).click();
  await page.getByRole("button", { name: "Open queue Checkout failures" }).click();
  await expect(page.getByRole("combobox", { name: "Source run", exact: true })).toHaveValue(EVALUATION_RUNS.rejected);

  await analyze();
  await expect(result).toContainText("Checkout result");
  await result.getByRole("button", { name: "Inspect Checkout result" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect((await request.post(url + "/api/clear")).ok()).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(result).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Download trial analysis JSON" })).toHaveCount(0);
  await page.goto(url + "/evaluations/experiments");
  await expect(page.getByText(/^No experiments yet\./)).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /update/ })).toHaveCount(0);
});
