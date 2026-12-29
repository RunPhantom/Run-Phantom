import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, reviewRuns, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

// Each action follows the one before it inside the page, so the result does not depend on how fast the machine is.

const RUN = "00000000-0000-4000-8000-00000000abcd";
const importRun = { run: { id: RUN, name: "checkout", event_name: "checkout", started_at: 1000, last_updated_at: 1100 },
  spans: [{ id: "step", run_id: RUN, name: "charge", span_type: "TOOL_CALL", status: "OK", input_payload: "{}", output_payload: "{}", start_time_ms: 1000, end_time_ms: 1100, duration_ms: 100 }], liveEvents: [] };

test("a run says Saved only once the bookmark is stored", async ({ page, request, runPhantom: { url } }) => {
  expect((await request.post(`${url}/api/import-run`, { data: importRun })).ok()).toBe(true);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/saved-runs/events/*", async route => { await held; await route.continue(); });
  await page.goto(`${url}/runs/${RUN}`);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saving…", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toHaveCount(0);
  release();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
});

test("the menu of a phone says Saved only once the bookmark is stored", async ({ page, request, runPhantom: { url } }) => {
  expect((await request.post(`${url}/api/import-run`, { data: importRun })).ok()).toBe(true);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/saved-runs/events/*", async route => { await held; await route.continue(); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/runs/${RUN}`);
  const more = page.getByRole("button", { name: "More actions", exact: true });
  await more.click();
  await page.getByRole("menuitem", { name: "Save", exact: true }).click();
  await page.keyboard.press("Escape");
  await more.click();
  await expect(page.getByRole("menuitem", { name: "Saving…", exact: true })).toBeVisible();
  release();
  await expect(page.getByRole("menuitem", { name: "Saved", exact: true })).toBeVisible();
});

test("a preview that arrives late does not open a list the reader has closed", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations?datasetId=${revision.datasetId}&version=${revision.version}`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  const dialog = await reviewRuns(page), review = dialog.locator("details").filter({ hasText: "Review choices" });
  await dialog.getByRole("combobox", { name: "Candidate run for Checkout result", exact: true }).selectOption(EVALUATION_RUNS.baseline);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/snapshot**", async route => { await held; await route.continue(); });
  const answered = page.waitForResponse(response => response.url().includes("/snapshot"));
  await dialog.getByRole("button", { name: "Preview candidate for Checkout result", exact: true }).click();
  await review.locator("summary").first().click();
  await expect(review).not.toHaveAttribute("open");
  release();
  await answered;
  await expect(dialog.getByRole("region", { name: "Candidate snapshot", exact: true, includeHidden: true })).toHaveCount(1);
  await expect(review).not.toHaveAttribute("open");
});

test("Back right after opening a case closes it, and Escape right after opening it does too", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const experiment = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "First run");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/evaluations/experiments/${experiment.id}`);
  const row = page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("table").getByRole("button", { name: "Passed Checkout result", exact: true });
  const dialog = page.getByRole("dialog", { name: "Case details" });

  await row.evaluate(button => { (button as HTMLElement).click(); history.back(); });
  await expect(page).toHaveURL(`${url}/evaluations/experiments/${experiment.id}`);
  await expect(dialog).toHaveCount(0);

  await row.evaluate(async button => {
    (button as HTMLElement).click();
    while (!document.querySelector("[role=dialog]")) await new Promise(resolve => { const channel = new MessageChannel(); channel.port1.onmessage = resolve; channel.port2.postMessage(0); });
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await expect(dialog).toHaveCount(0);
});
