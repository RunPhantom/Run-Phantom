import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, saveCase, startEvaluation } from "./evaluation-fixture";
import { captureRefund, latest, refundDataset, REFUND_RUNS } from "./evaluation-w3-a-fixture";

const row = (page: Page, position: number) => caseEditor(page).getByRole("group", { name: `Check ${position}`, exact: true });
const themes = [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const;

for (const [theme, width] of themes) test(`a refund that failed does not pass as called and working, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await captureRefund(request, url, "failed");
  await captureRefund(request, url, "good");
  await refundDataset(request, url, [{ name: "Response is there", rules: [{ kind: "output", operation: "contains", value: "refund" }] }]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.failed}`);
  await expect(row(page, 1)).toContainText("No step fails");

  const works = await addCheck(page, "A tool is called and works"), tool = works.getByRole("textbox", { name: "Tool of call 1" });
  await works.getByRole("button", { name: "issue_refund", exact: true }).click();
  await expect(tool).toHaveValue("issue_refund");
  await expect(works).toContainText("Calls issue_refund without an error");
  await expect(works).toContainText("issue_refund call 1 ended in an error.");
  await expect(works).toContainText("Failed");
  await works.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`failed-${theme}-${width}.png`) });

  const toggle = works.getByRole("checkbox", { name: "Call 1 must work" });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).not.toBeChecked();
  await expect(works).toContainText("Passed");
  await page.keyboard.press("Space");
  await expect(toggle).toBeChecked();
  await expect(works).toContainText("Failed");
  await works.getByRole("combobox", { name: "Arguments of call 1" }).selectOption("partial");
  await works.getByRole("textbox", { name: "Arguments of call 1 as JSON" }).fill('{"orderId":"4471"}');
  await expect(toggle).toBeChecked();
  await works.getByRole("combobox", { name: "Arguments of call 1" }).selectOption("none");
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

  for (let suggested = 0; suggested < 2; suggested++) await row(page, 1).getByRole("button", { name: /^Remove check 1/ }).click();
  await saveCase(page, "Refund cases", 3);
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json(), revision = await latest(request, url, id);
  expect(revision.cases[1].rules).toEqual([{ kind: "calls", order: "any", extra: "allow", calls: [{ name: "issue_refund", succeeded: true }] }]);
  const before = await startEvaluation(request, url, revision, REFUND_RUNS.failed, "Before"), after = await startEvaluation(request, url, revision, REFUND_RUNS.good, "After");
  expect([before.results[1].status, after.results[1].status]).toEqual(["fail", "pass"]);
  await page.goto(`${url}/evaluations/experiments/${after.id}`);
  await page.getByText(revision.cases[1].name).first().click();
  await expect(page.getByText("No failure was recorded for the call that must work.").first()).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => null))));
  await page.screenshot({ path: info.outputPath(`passed-${theme}-${width}.png`) });
  expect(errors).toEqual([]);
});
