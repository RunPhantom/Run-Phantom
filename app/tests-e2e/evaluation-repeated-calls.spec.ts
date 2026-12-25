import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, saveCase, startEvaluation } from "./evaluation-fixture";
import { captureRefund, latest, refundDataset, REFUND_RUNS } from "./evaluation-w3-a-fixture";

const row = (page: Page, position: number) => caseEditor(page).getByRole("group", { name: `Check ${position}`, exact: true });
const themes = [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const;

for (const [theme, width] of themes) test(`a repeated call is found without naming its tool, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await captureRefund(request, url, "twice");
  await captureRefund(request, url, "good");
  await refundDataset(request, url, [{ name: "Response is there", rules: [{ kind: "output", operation: "contains", value: "refund" }] }]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.twice}`);
  await expect(row(page, 1)).toContainText("Failed");

  const repeats = await addCheck(page, "No call is repeated with the same input"), most = repeats.getByRole("spinbutton", { name: /At most/ });
  await most.fill("2");
  await expect(repeats).toContainText("No tool is called more than 2 times with the same input");
  await expect(repeats).toContainText("issue_refund was called 2 times with the same input.");
  await expect(repeats).toContainText("Passed");
  await expect(repeats.getByRole("spinbutton", { name: /At least/ })).toHaveCount(0);
  await most.focus();
  await page.keyboard.press("ArrowDown");
  await expect(most).toHaveValue("1");
  await expect(repeats).toContainText("No tool is called twice with the same input");
  await expect(repeats).toContainText("issue_refund was called 2 times with the same input. The maximum is 1.");
  await expect(repeats).toContainText("Failed");
  await most.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`failed-${theme}-${width}.png`) });
  await most.fill("0");
  await caseEditor(page).getByRole("button", { name: "Save case", exact: true }).click();
  await expect(repeats).toContainText("needs a maximum of at least 1");
  await page.screenshot({ path: info.outputPath(`problem-${theme}-${width}.png`) });
  await most.fill("1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

  for (let suggested = 0; suggested < 2; suggested++) await row(page, 1).getByRole("button", { name: /^Remove check 1/ }).click();
  await saveCase(page, "Refund cases", 3);
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json(), revision = await latest(request, url, id);
  expect(revision.cases[1].rules).toEqual([{ kind: "limit", measure: "sameCalls", max: 1 }]);
  const before = await startEvaluation(request, url, revision, REFUND_RUNS.twice, "Before"), after = await startEvaluation(request, url, revision, REFUND_RUNS.good, "After");
  expect([before.results[1].status, after.results[1].status]).toEqual(["fail", "pass"]);
  await page.goto(`${url}/evaluations/experiments/${after.id}`);
  await page.getByText(revision.cases[1].name).first().click();
  await expect(page.getByText("No tool was called twice with the same input.").first()).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => null))));
  await page.screenshot({ path: info.outputPath(`passed-${theme}-${width}.png`) });
  expect(errors).toEqual([]);
});
