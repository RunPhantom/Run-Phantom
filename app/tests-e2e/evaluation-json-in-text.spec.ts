import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, startEvaluation } from "./evaluation-fixture";
import { captureRefund, latest, REFUND_RUNS } from "./evaluation-w3-a-fixture";

const OPTION = "JSON may stand in a code block or between other text";

for (const [theme, width] of [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const) test(`a field is checked in JSON that stands in a code block, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await captureRefund(request, url, "fenced");
  await captureRefund(request, url, "good");
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.fenced}`);
  await addCheck(page, "A field in the response JSON has a value");
  const last = caseEditor(page).getByRole("group", { name: /^Check \d+$/ }).last(), option = last.getByRole("checkbox", { name: OPTION, exact: true });
  await expect(option).toBeChecked();
  await last.getByRole("textbox", { name: "Expected value", exact: true }).fill("refunded");
  await expect(last).toContainText("Passed");
  await option.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`passed-${theme}-${width}.png`) });
  await option.focus();
  await page.keyboard.press("Space");
  await expect(last).toContainText("The response is not valid JSON as a whole. It has JSON inside other text.");
  await page.screenshot({ path: info.outputPath(`strict-${theme}-${width}.png`) });
  await page.keyboard.press("Space");
  await expect(option).toBeChecked();
  await expect(last).toContainText("Passed");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  await caseEditor(page).getByRole("textbox", { name: "Case name", exact: true }).fill("The receipt says refunded");
  await caseEditor(page).getByRole("button", { name: "Save case", exact: true }).click();
  await expect(page.getByText(/^Saved in .+, revision \d+\.$/)).toBeVisible();
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json();
  const revision = await latest(request, url, id);
  expect(revision.cases[0].rules.at(-1)).toEqual({ kind: "value", from: { in: "responseJson", path: "status", inText: true }, test: { is: "equals", value: "refunded" } });
  expect((await startEvaluation(request, url, revision, REFUND_RUNS.fenced, "Fenced")).results[0].checks.at(-1)?.status).toBe("pass");
  expect((await startEvaluation(request, url, revision, REFUND_RUNS.good, "Prose")).results[0].checks.at(-1)).toMatchObject({ status: "fail", reason: "The response holds no JSON object or list." });
});

test("the fields of a code block add a check, and its shape can be learned", async ({ page, request, runPhantom: { url } }, info) => {
  await captureRefund(request, url, "fenced");
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.fenced}`);
  await page.getByRole("list", { name: "Fields of the response" }).getByRole("button", { name: /refund\.amountUsd/ }).click();
  const field = caseEditor(page).getByRole("group", { name: /^Check \d+$/ }).last();
  await expect(field).toContainText("JSON in the response: refund.amountUsd is 129");
  await expect(field).toContainText("Passed");
  await addCheck(page, "Response JSON has the right shape");
  const shape = caseEditor(page).getByRole("group", { name: /^Check \d+$/ }).last();
  await shape.getByRole("checkbox", { name: OPTION, exact: true }).uncheck();
  await shape.getByRole("button", { name: "Learn from this run" }).click();
  await expect(shape).toContainText("The JSON in this run stands inside other text. Allow that above to learn from it.");
  await page.screenshot({ path: info.outputPath("shape.png") });
  await shape.getByRole("checkbox", { name: OPTION, exact: true }).check();
  await shape.getByRole("button", { name: "Learn from this run" }).click();
  await expect(shape).toContainText("Learned from this run.");
  await expect(shape).toContainText("Passed");
});
