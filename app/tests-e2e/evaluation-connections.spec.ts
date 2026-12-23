import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";
import { expect, test } from "./fixtures";

const STATUS = { kind: "jsonPath", path: "status", equals: "paid" } as const;

for (const width of [1440, 390]) {
  test(`a failed case leads to the fix check, the fix brief and a review at ${width} pixels`, async ({ page, request, context, runPhantom: { url } }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: 900 });
    await seedEvaluationRuns(request, url);
    const dataset = await createEvaluationDataset(request, url, [STATUS]);
    const before = await startEvaluation(request, url, dataset, EVALUATION_RUNS.baseline, "Version 1.2"), after = await startEvaluation(request, url, dataset, EVALUATION_RUNS.rejected, "Version 1.3"), caseId = dataset.cases[0].id;

    await page.goto(`${url}/evaluations/experiments/${after.id}?case=${caseId}`);
    const fix = page.getByRole("region", { name: "Fix this" });
    await fix.getByRole("button", { name: "Copy fix brief" }).click();
    await expect(fix.getByRole("status")).toContainText("Fix brief copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`runphantom eval prove --experiment ${after.id} --case ${caseId}`);
    await fix.getByRole("button", { name: "Check my fix" }).click();
    const panel = page.getByRole("dialog", { name: "Check my fix" });
    await expect(panel.getByRole("radio", { name: /Checkout result Failed in Version 1\.3/ })).toBeChecked();
    await expect(panel.getByRole("region", { name: "On the original run" })).toContainText("It was “declined”, not “paid”.");
    await page.keyboard.press("Escape");
    await expect(fix.getByRole("button", { name: "Check my fix" })).toBeFocused();

    await page.goto(`${url}/evaluations/compare?baseline=${before.id}&candidate=${after.id}`);
    await expect(page.getByText("Code version not recorded")).toBeVisible();
    await expect(page.getByRole("group", { name: "Case evidence" }).getByRole("button", { name: "Copy fix brief" })).toBeVisible();

    await page.goto(`${url}/runs/${EVALUATION_RUNS.rejected}`);
    const header = page.locator("[data-run-actions]");
    await expect(header.getByRole("button", { name: "Check my fix" })).toBeVisible();
    await expect(header.getByRole("button", { name: "Create regression case" })).toHaveCount(1);
    await expect(header.getByRole("button", { name: "Review run" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`run-header-${width}.png`) });
    await header.getByRole("button", { name: "Check my fix" }).click();
    await panel.getByRole("radio", { name: /Other checks/ }).check();
    await panel.getByRole("button", { name: "Add check" }).click();
    await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^Response contains some text/ }).click();
    await panel.getByLabel("Text", { exact: true }).last().fill("paid");
    expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`fix-panel-${width}.png`) });
  });
}

test("chosen runs can be reviewed together, and without a key nothing can be sent to a model", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  await page.goto(`${url}/runs`);
  for (const name of [/Evaluation baseline/, /Evaluation rejected/]) await page.getByRole("checkbox", { name }).first().check();
  await page.getByRole("region", { name: "Selected runs" }).getByRole("button", { name: "Review" }).click();
  await expect(page.getByRole("dialog", { name: "Review of 2 runs" })).toBeVisible();
  await page.goto(`${url}/runs/${EVALUATION_RUNS.rejected}?review=open`);
  await expect(page.getByRole("dialog", { name: "Review of this run" })).toContainText("Add an OpenAI key in Settings to use the AI review.");
});
