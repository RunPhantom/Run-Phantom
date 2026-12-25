import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

const UNAVAILABLE = { status: 503, json: { error: "Run Phantom is restarting" } };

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

const caseRow = (page: Page, name: string) => page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("table").getByRole("button", { name: `Passed ${name}`, exact: true });

async function openExperiment(page: Page, url: string, name = "Release check") {
  await page.goto(`${url}/evaluations/experiments`);
  await page.getByRole("button", { name: `Open experiment ${name}`, exact: true }).click();
  const form = page.getByRole("region", { name: "Human review", exact: true });
  await expect(page.getByRole("region", { name: "Review coverage" })).toBeVisible();
  return {
    form,
    coverage: page.getByRole("region", { name: "Review coverage" }),
    reviewCase: form.getByRole("combobox", { name: "Review case" }),
    rating: form.getByRole("combobox", { name: "Human rating" }),
    note: form.getByRole("textbox", { name: "Review note" }),
    save: form.getByRole("button", { name: "Save human review" }),
  };
}

test("saving from a filter names the reviewed case and moves on to the next one in that filter", async ({ page, request, runPhantom }) => {
  await startCases(request, runPhantom.url, ["Shape", "Value", "Total"]);
  const { form, coverage, reviewCase, rating, note, save } = await openExperiment(page, runPhantom.url);
  await coverage.getByRole("button", { name: "Unreviewed 3" }).click();
  await caseRow(page, "Value").click();
  await expect(page.getByRole("article", { name: "Value: pass" }).getByRole("heading", { name: "Value", exact: true })).toBeFocused();
  await page.keyboard.press("p");
  await expect(rating).toBeFocused();
  for (const [reviewed, next] of [["Value", "Total"], ["Total", "Shape"]]) {
    await note.fill(`Checked ${reviewed}`);
    await rating.selectOption("pass");
    await save.press("Enter");
    await expect(form.getByRole("status")).toContainText(`Human review saved for ${reviewed}`);
    await expect(reviewCase.locator("option:checked")).toHaveText(next);
    await expect(rating).toBeFocused();
    await expect(note).toHaveValue("");
    await expect(rating).toHaveValue("");
    await expect(save).toBeDisabled();
  }
  await rating.selectOption("pass");
  await save.press("Enter");
  await expect(form.getByRole("status")).toContainText("Human review saved for Shape");
  await expect(coverage.getByRole("button", { name: "All cases 3" })).toHaveAttribute("aria-pressed", "true");
  await expect(form.getByRole("status")).toBeFocused();
});

test("saving a case that stays listed keeps keyboard focus in the review form", async ({ page, request, runPhantom }) => {
  await startCases(request, runPhantom.url, ["Shape", "Value"]);
  const { form, reviewCase, rating, note, save } = await openExperiment(page, runPhantom.url);
  await caseRow(page, "Shape").click();
  await expect(reviewCase.locator("option:checked")).toHaveText("Shape");
  await note.fill("Totals match the receipt.");
  await rating.selectOption("pass");
  let fail = true;
  await page.route("**/experiments/*/reviews", route => fail && route.request().method() === "POST" ? route.fulfill(UNAVAILABLE) : route.continue());
  await save.press("Enter");
  await expect(form.getByRole("alert")).toContainText("The review for Shape was not saved. Run Phantom is restarting");
  await expect(save).toBeFocused();
  fail = false;
  await save.press("Enter");
  await expect(form.getByRole("status")).toContainText("Human review saved for Shape");
  await expect(form.getByRole("status")).toBeFocused();
  await expect(reviewCase.locator("option:checked")).toHaveText("Shape");
});

test("a filter that empties out stays off until it is chosen again", async ({ page, request, runPhantom }) => {
  await startCases(request, runPhantom.url, ["Shape", "Value", "Total"]);
  const { coverage, reviewCase, rating, save } = await openExperiment(page, runPhantom.url);
  const results = page.getByRole("region", { name: "Experiment results" }).getByRole("table").getByRole("rowheader");
  await expect(results).toHaveCount(3);
  await caseRow(page, "Shape").click();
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

test("unfinished review notes survive a short daemon outage", async ({ page, request, runPhantom }) => {
  await startCases(request, runPhantom.url, ["Shape", "Value"]);
  const { form, reviewCase, rating, note } = await openExperiment(page, runPhantom.url);
  await caseRow(page, "Shape").click();
  await rating.selectOption("fail");
  await note.fill("Shape is missing the refund line.");
  await reviewCase.selectOption({ label: "Value" });
  await note.fill("Value looks rounded.");

  const list = "**/api/evaluations/experiments";
  await page.route(list, route => route.fulfill(UNAVAILABLE));
  await expect(page.getByText("Showing the experiments loaded before this error.")).toBeVisible({ timeout: 15_000 });
  await expect(form).toBeVisible();
  await page.unroute(list);
  await expect(page.getByText("Showing the experiments loaded before this error.")).toHaveCount(0, { timeout: 15_000 });

  await expect(note).toHaveValue("Value looks rounded.");
  await reviewCase.selectOption({ label: "Shape" });
  await expect(rating).toHaveValue("fail");
  await expect(note).toHaveValue("Shape is missing the refund line.");
});

test("refreshing during an outage keeps the last results and unfinished notes", async ({ page, request, runPhantom }) => {
  const { datasetId } = await startCases(request, runPhantom.url, ["Shape"]);
  const { reviewCase, rating, note, save } = await openExperiment(page, runPhantom.url);
  const results = page.getByRole("region", { name: "Experiment results" });
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await caseRow(page, "Shape").click();
  await expect(reviewCase.locator("option:checked")).toHaveText("Shape");
  await note.fill("Shape is missing the refund line.");
  await rating.selectOption("fail");
  // With every dataset deleted, only the experiment list keeps this panel open.
  expect((await request.delete(`${runPhantom.url}/api/evaluations/datasets/${datasetId}`)).ok()).toBe(true);
  await refresh.click();
  await expect.poll(async () => (await request.get(`${runPhantom.url}/api/evaluations/datasets`)).json()).toEqual([]);
  await expect(note).toHaveValue("Shape is missing the refund line.");

  await page.route("**/api/evaluations/**", route => route.fulfill(UNAVAILABLE));
  await refresh.click();
  await expect(page.getByText("Showing the experiments loaded before this error.")).toBeVisible({ timeout: 15_000 });
  await expect(results).toContainText("These results could not be refreshed. Run Phantom is restarting", { timeout: 15_000 });
  const retry = results.getByRole("button", { name: "Retry reviews" });
  await expect(retry).toBeVisible({ timeout: 15_000 });
  await expect(note).toHaveValue("Shape is missing the refund line.");

  await page.unroute("**/api/evaluations/**");
  await expect(results).not.toContainText("could not be refreshed", { timeout: 15_000 });
  await retry.click();
  await expect(save).toBeEnabled();
  await expect(note).toHaveValue("Shape is missing the refund line.");
});

test("clearing the workspace erases unfinished review notes", async ({ page, request, runPhantom }) => {
  await startCases(request, runPhantom.url, ["Shape"]);
  const { form, reviewCase, note } = await openExperiment(page, runPhantom.url);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  await caseRow(page, "Shape").click();
  await expect(reviewCase.locator("option:checked")).toHaveText("Shape");
  await note.fill("Private customer detail");
  expect((await request.post(`${runPhantom.url}/api/clear`)).ok()).toBe(true);
  await expect(form).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Experiment results" })).toHaveCount(0);
  await expect(page).toHaveURL(`${runPhantom.url}/evaluations/experiments`);
  await expect(page.getByText(/^No experiments yet\./)).toBeVisible();
});

test("a workspace clear missed during an outage erases unfinished review notes on reconnect", async ({ page, request, runPhantom }) => {
  let online = true;
  const sockets: Array<{ close(): Promise<void> }> = [];
  await page.routeWebSocket(/\/ws$/, socket => {
    if (!online) { void socket.close(); return; }
    socket.connectToServer();
    sockets.push(socket);
  });
  await startCases(request, runPhantom.url, ["Shape"]);
  const { reviewCase, note } = await openExperiment(page, runPhantom.url);
  // The offline notice makes the page inert, which hides it from role locators.
  const form = page.locator('section[aria-label="Human review"]');
  const connection = page.locator("[data-connection-status]");
  await expect(connection).toHaveAttribute("data-connection-status", "connected");
  await caseRow(page, "Shape").click();
  await expect(reviewCase.locator("option:checked")).toHaveText("Shape");
  await note.fill("Private customer detail");

  online = false;
  await page.route("**/api/evaluations/**", route => route.fulfill(UNAVAILABLE));
  await Promise.all(sockets.map(socket => socket.close()));
  await expect(connection).toHaveAttribute("data-connection-status", "disconnected");
  expect((await request.post(`${runPhantom.url}/api/clear`)).ok()).toBe(true);
  await expect(form.locator("textarea")).toHaveValue("Private customer detail");

  online = true;
  await page.unroute("**/api/evaluations/**");
  await expect(connection).toHaveAttribute("data-connection-status", "connected", { timeout: 15_000 });
  await expect(form).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText("Experiment not found")).toBeVisible();
});

test("long case and experiment names wrap inside a narrow screen", async ({ page, request, runPhantom }) => {
  const caseName = "mcp__linear_server__update_pull_request_review_finding_status".repeat(2).slice(0, 100);
  const experimentName = `nightly_${"checkout_regression_".repeat(5)}`.slice(0, 100);
  await startCases(request, runPhantom.url, [caseName], experimentName);
  const { form, rating, save } = await openExperiment(page, runPhantom.url, experimentName);
  await caseRow(page, caseName).click();
  await rating.selectOption("pass");
  await save.click();
  await expect(form.getByRole("status")).toBeVisible();
  await form.getByText("Review history (1)").click();
  // At these widths the open case is a modal, which hides the results behind it from role locators.
  const areas = { results: page.locator('section[aria-label="Experiment results"]'), case: page.getByRole("article", { name: `${caseName}: pass` }) };
  for (const width of [390, 320]) for (const [name, area] of Object.entries(areas)) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole("dialog", { name: "Case details" })).toBeVisible();
    await area.locator("details", { hasText: "Review history (1)" }).evaluateAll(items => items.forEach(item => { (item as HTMLDetailsElement).open = true; }));
    const overflowing = await area.evaluate(section => {
      const edge = section.getBoundingClientRect().right + 0.5;
      const texts = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
      const found: string[] = [];
      while (texts.nextNode()) {
        const parent = texts.currentNode.parentElement!;
        if (parent.closest("select, details:not([open]), .sr-only")) continue;
        const range = document.createRange();
        range.selectNodeContents(texts.currentNode);
        if ([...range.getClientRects()].some(box => box.width && box.right > edge)) found.push(`${parent.tagName}: ${texts.currentNode.textContent}`);
      }
      return found;
    });
    expect(overflowing, `text past the ${name} edge at ${width}px`).toEqual([]);
  }
});
