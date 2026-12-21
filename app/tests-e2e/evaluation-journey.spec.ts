import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

test("section links, saved experiments and comparisons move keyboard focus and survive reload", async ({ page, request, runPhantom }, testInfo) => {
  const url = runPhantom.url;
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }], "Checkout quality");
  await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Approved");
  const candidate = await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Declined");
  await page.goto(`${url}/evaluations?datasetId=${revision.datasetId}&version=2`);
  const sections = page.getByRole("navigation", { name: "Evaluation sections" });
  const launch = page.getByRole("button", { name: "New experiment", exact: true });
  const result = page.getByRole("group", { name: "Selected experiment", exact: true });
  const comparison = page.getByRole("region", { name: "Experiment comparison", exact: true });
  const change = page.getByRole("button", { name: "Show 1 regression against Approved" });
  await expect(change).toBeVisible();
  await expect(launch).toBeEnabled();
  await expect(launch).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("overview-desktop.png"), animations: "disabled" });

  await sections.getByRole("link", { name: "Experiments" }).press("Enter");
  await expect(page.getByRole("region", { name: "Saved experiments" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("searchbox", { name: "Search experiments" })).toBeFocused();
  await page.getByRole("button", { name: "Open experiment Declined" }).press("Enter");
  await expect(result).toBeFocused();
  await expect(result.getByRole("heading", { name: "Declined", exact: true })).toBeInViewport({ ratio: 1 });
  const params = new URL(page.url()).searchParams;
  expect(params.get("experimentId")).toBe(candidate.id);
  expect(params.get("datasetId")).toBe(revision.datasetId);
  expect(params.get("version")).toBe("2");
  await page.reload();
  await expect(result).toBeFocused();
  await expect(result.getByRole("article", { name: "Checkout result: fail" })).toBeVisible();
  await expect(launch).toBeInViewport({ ratio: 1 });
  await result.getByRole("combobox", { name: "Review case", exact: true }).selectOption({ label: "Checkout result" });
  const note = result.getByRole("textbox", { name: "Review note" });
  await note.fill("Keep the review draft when jumping between sections.");
  await sections.getByRole("link", { name: "Experiments" }).press("Enter");
  await expect(page.getByRole("region", { name: "Saved experiments" })).toBeFocused();
  await page.getByRole("button", { name: "Inspect latest result for Declined, 0% passed" }).press("Enter");
  await expect(result).toBeFocused();
  await expect(note).toHaveValue("Keep the review draft when jumping between sections.");

  await change.press("Enter");
  await expect(comparison).toBeFocused();
  await expect(comparison.getByRole("button", { name: "Regressions 1" })).toHaveAttribute("aria-pressed", "true");
  await expect(comparison.getByRole("heading", { name: "Compare experiments", exact: true })).toBeInViewport({ ratio: 1 });
  await sections.getByRole("link", { name: "Analysis" }).press("Enter");
  await expect(page.getByRole("region", { name: "Score distribution analysis" })).toBeFocused();
  await page.goBack();
  await expect(comparison).toBeFocused();
  await sections.getByRole("link", { name: "Dataset" }).press("Enter");
  await expect(page.getByRole("region", { name: "Selected dataset", exact: true })).toBeFocused();
  await expect(launch).toBeInViewport({ ratio: 1 });
  await launch.press("Enter");
  await page.keyboard.press("Escape");
  await expect(launch).toBeFocused();
});

test("narrow screens expose every workspace, touch targets and linked-run instructions", async ({ page, request, runPhantom }, testInfo) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "output", operation: "contains", value: "paid" }]);
  await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Approved");
  await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Declined");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/evaluations?runId=${EVALUATION_RUNS.baseline}`);
  const picker = page.getByRole("combobox", { name: "Source run", exact: true });
  await expect(picker).toBeFocused();
  await expect(picker).toBeInViewport({ ratio: 1 });
  const jump = page.getByRole("combobox", { name: "Jump to section", exact: true });
  await expect(jump).toBeInViewport({ ratio: 1 });
  await jump.selectOption("overview");
  await expect(page.getByRole("heading", { name: "Evaluations", exact: true })).toBeFocused();
  const linked = page.getByRole("region", { name: "Run to evaluate" });
  await expect(linked).toContainText("preselected as the source run");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("navigation", { name: "Evaluation workspaces" }).scrollIntoViewIfNeeded();
    const widths = await page.getByRole("navigation", { name: "Evaluation workspaces" }).evaluate(element => ({
      allVisible: [...element.querySelectorAll("button")].every(button => {
        const box = button.getBoundingClientRect();
        return box.left >= 0 && box.right <= window.innerWidth && box.height >= 44;
      }),
      page: document.documentElement.scrollWidth,
    }));
    expect(widths).toEqual({ allVisible: true, page: width });
    const dataset = page.getByRole("region", { name: "Dataset list", exact: true });
    expect(await dataset.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await expect(dataset.getByRole("button", { name: "Open dataset Checkout reference" })).toBeVisible();
    await expect(dataset.getByText("Declined", { exact: true })).toBeVisible();
    expect(await linked.getByRole("heading").evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(width * 0.6);
    for (const control of [jump, linked.getByRole("button", { name: "Dismiss" }), page.getByRole("button", { name: "Open experiment Declined" }),
      page.getByRole("button", { name: "Show 1 regression against Approved" })]) {
      expect(await control.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    await page.screenshot({ path: testInfo.outputPath(`linked-${width}.png`), animations: "disabled" });
  }
  await jump.selectOption("compare");
  await expect(page.getByRole("region", { name: "Experiment comparison" })).toBeFocused();
  await page.addInitScript(() => localStorage.setItem("runphantom:theme", "dark"));
  await page.goto(`${url}/evaluations`);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("button", { name: "Open experiment Declined" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("overview-mobile-dark.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await jump.selectOption("experiments");
  await expect(page.getByRole("region", { name: "Saved experiments" })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("experiments-mobile-dark.png"), animations: "disabled" });
});

test("dataset choices follow new revisions on reload while a numbered link stays pinned", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Other dataset" } });
  await page.goto(`${url}/evaluations`);
  const dataset = page.getByRole("combobox", { name: "Dataset", exact: true });
  const version = page.getByRole("combobox", { name: "Revision", exact: true });
  await dataset.selectOption(revision.datasetId);
  await expect(page).toHaveURL(/version=latest/);
  await expect(version).toHaveValue("2");
  const save = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: { expectedVersion: 2, cases: [] } });
  expect(save.status()).toBe(201);
  await page.reload();
  await expect(dataset).toHaveValue(revision.datasetId);
  await expect(version).toHaveValue("3");
  await version.selectOption("2");
  await expect(page).toHaveURL(/version=2/);
  await page.reload();
  await expect(dataset).toHaveValue(revision.datasetId);
  await expect(version).toHaveValue("2");
  await expect(page.getByRole("button", { name: "New experiment", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Use latest revision" }).click();
  await expect(version).toHaveValue("3");
});

test("a failed experiment list leaves datasets usable and does not claim a false zero", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "First run");
  await page.route("**/api/evaluations/experiments", route => route.fulfill({ status: 503, json: { error: "Experiment storage unavailable" } }));
  await page.goto(`${url}/evaluations`);
  await expect(page.getByRole("alert")).toContainText("Experiment storage unavailable");
  await expect(page.getByLabel("Evaluation summary", { exact: true })).toHaveCount(0);
  const datasets = page.getByRole("region", { name: "Dataset list", exact: true });
  await expect(datasets).toContainText("Unavailable");
  await expect(datasets).not.toContainText("Not run yet");
  await datasets.getByRole("button", { name: "Open dataset Checkout reference" }).click();
  await expect(page.getByRole("region", { name: "Selected dataset", exact: true })).toBeFocused();
  await page.unroute("**/api/evaluations/experiments");
  await page.getByRole("button", { name: "Refresh evaluations" }).click();
  await expect(datasets).toContainText("First run");
  await expect(page.getByLabel("Evaluation summary", { exact: true })).toContainText("1 finished");
});

test("experiment links recover retained results without substituting a different result for unavailable IDs", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const retained = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Retained checkout");
  await page.route("**/api/evaluations/experiments", route => route.fulfill({ json: [] }));
  await page.goto(`${url}/evaluations?experimentId=${retained.id}`);
  await expect(page.getByRole("heading", { name: "Retained checkout" })).toBeVisible();
  await page.goto(`${url}/evaluations?experimentId=missing`);
  await expect(page.getByRole("alert")).toContainText("This experiment is unavailable");
  await expect(page.getByRole("region", { name: "Experiment results" })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear selection" }).click();
  await expect(page).not.toHaveURL(/experimentId=/);
  await page.goto(`${url}/evaluations?experimentId=${retained.id}&experimentId=other`);
  await expect(page.getByRole("alert")).toContainText("Invalid experiment link");
  await expect(page.getByRole("region", { name: "Experiment results" })).toHaveCount(0);
});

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
  await page.getByRole("combobox", { name: "Review case", exact: true }).selectOption({ label: "Checkout result" });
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

for (const width of [1440, 390]) {
  test(`section jumps keep the workspace header in place at ${width} px`, async ({ page, request, runPhantom }) => {
    const url = runPhantom.url;
    await seedEvaluationRuns(request, url);
    const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "First run");
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations`);
    const header = page.locator("[data-workspace-header]");
    await expect(page.getByRole("button", { name: "Open experiment First run" })).toBeVisible();
    const top = await header.evaluate(element => element.getBoundingClientRect().top);
    const sections = page.getByRole("navigation", { name: "Evaluation sections" });
    for (const [section, target] of [
      ["Dataset", page.getByRole("region", { name: "Selected dataset", exact: true })],
      ["Compare", page.getByRole("region", { name: "Experiment comparison", exact: true })],
      ["Analysis", page.getByRole("region", { name: "Score distribution analysis", exact: true })],
      ["Overview", page.getByRole("heading", { name: "Evaluations", exact: true })],
    ] as const) {
      if (width === 390) await sections.getByRole("combobox", { name: "Jump to section" }).selectOption({ label: section });
      else await sections.getByRole("link", { name: section }).click();
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      expect(await header.evaluate(element => element.getBoundingClientRect().top), `${section} moved the header`).toBe(top);
    }
    await expect(header.getByRole("button", { name: "Toggle Sidebar" }).first()).toBeInViewport({ ratio: 1 });
  });

  test(`a revision saved elsewhere opens as the editable latest at ${width} px`, async ({ page, request, runPhantom }) => {
    const url = runPhantom.url;
    await seedEvaluationRuns(request, url);
    const first = await createEvaluationDataset(request, url, [{ kind: "json" }], "First");
    const second = await createEvaluationDataset(request, url, [{ kind: "json" }], "Second");
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations`);
    const dataset = page.getByRole("combobox", { name: "Dataset", exact: true });
    const version = page.getByRole("combobox", { name: "Revision", exact: true });
    const edit = page.getByRole("button", { name: "Edit case Checkout result" });
    await dataset.selectOption(first.datasetId);
    await expect(edit).toBeEnabled();
    await dataset.selectOption(second.datasetId);
    await expect(page.getByLabel("Selected dataset revision")).toContainText("Second");
    const saved = await request.put(`${url}/api/evaluations/datasets/${first.datasetId}`, { data: { expectedVersion: 2, cases: first.cases.map(item => ({
      id: item.id, name: item.name, sourceRunId: EVALUATION_RUNS.baseline, tags: [], rules: item.rules,
    })) } });
    expect(saved.status(), await saved.text()).toBe(201);
    // Cached revisions stay fresh for two seconds; only a later visit reads the new one.
    await page.waitForTimeout(2_100);
    await dataset.selectOption(first.datasetId);
    await expect(page.getByRole("heading", { name: "Cases · revision 3" })).toBeVisible();
    await expect(page.getByText(/immutable historical revision/)).toHaveCount(0);
    await expect(edit).toBeEnabled();
    await expect(version).toHaveValue("3");
    await expect(version.getByRole("option", { name: "Revision 3 (latest)" })).toHaveCount(1);
    await expect(page.getByLabel("Selected dataset revision")).toContainText("Revision 3 · Latest");
    await expect(page.getByRole("button", { name: "New experiment", exact: true })).toBeEnabled();
    await expect(page.getByRole("region", { name: "Dataset list", exact: true }).getByRole("row").filter({ hasText: "First" })).toContainText("Revision 3");
  });

  test(`experiments started by other clients appear while the page is idle at ${width} px`, async ({ page, request, runPhantom }) => {
    const url = runPhantom.url;
    await seedEvaluationRuns(request, url);
    const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "First run");
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations`);
    await expect(page.getByRole("button", { name: "Open experiment First run" })).toBeVisible();
    await startEvaluation(request, url, revision, EVALUATION_RUNS.repaired, "Started from the CLI");
    await expect(page.getByRole("button", { name: "Open experiment Started from the CLI" })).toBeVisible({ timeout: 15_000 });
  });

  test(`a failed experiment refresh keeps results and the review note, then recovers at ${width} px`, async ({ page, request, runPhantom }) => {
    const url = runPhantom.url;
    await seedEvaluationRuns(request, url);
    const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    const opened = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "First run");
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations?experimentId=${opened.id}`);
    const result = page.getByRole("group", { name: "Selected experiment", exact: true });
    const note = result.getByRole("textbox", { name: "Review note" });
    await result.getByRole("combobox", { name: "Review case" }).selectOption({ label: "Checkout result" });
    await note.fill("Refund wording needs a second look.");
    await page.route("**/api/evaluations/experiments", route => route.fulfill({ status: 503, json: { error: "Experiment storage unavailable" } }));
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    const failure = page.getByRole("alert").filter({ hasText: "Experiment storage unavailable" });
    await expect(failure).toBeVisible();
    await expect(note).toHaveValue("Refund wording needs a second look.");
    await expect(page.getByRole("button", { name: "Open experiment First run" })).toBeVisible();
    await expect(page.getByText("Showing the experiments loaded before this error.")).toBeVisible();
    await page.unroute("**/api/evaluations/experiments");
    await expect(failure).toHaveCount(0, { timeout: 15_000 });
    await expect(note).toHaveValue("Refund wording needs a second look.");
  });

  test(`a case link opens its experiment results at ${width} px`, async ({ page, request, runPhantom }) => {
    const url = runPhantom.url;
    await seedEvaluationRuns(request, url);
    const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    const experiment = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Linked run");
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations?experimentId=${experiment.id}&caseId=${revision.cases[0].id}`);
    const result = page.getByRole("group", { name: "Selected experiment", exact: true });
    await expect.poll(() => result.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await expect(result.getByRole("article", { name: "Checkout result: pass" })).toBeInViewport();
  });
}
