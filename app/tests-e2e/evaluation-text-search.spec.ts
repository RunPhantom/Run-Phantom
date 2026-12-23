import { expect, test } from "./fixtures";
import { addCheck, caseEditor } from "./evaluation-fixture";
import { captureRefund, latest, REFUND_RUNS } from "./evaluation-w3-a-fixture";

const WHOLE = "Whole words and numbers only, so 4 is not found in 14", PLAIN = "Treat curly quotes, long dashes and special spaces like plain ones";

for (const [theme, width] of [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const) test(`a part of an amount is found until whole numbers are asked for, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await captureRefund(request, url, "good");
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.good}`);
  const check = await addCheck(page, "Response contains some text"), whole = check.getByRole("checkbox", { name: WHOLE, exact: true }), plain = check.getByRole("checkbox", { name: PLAIN, exact: true });
  await check.getByRole("textbox", { name: "Text", exact: true }).fill("$12");
  await expect(check).toContainText("Passed");
  await expect(whole).not.toBeChecked();
  await whole.focus();
  await page.keyboard.press("Space");
  await expect(check).toContainText("The text does not contain the expected text. It is there only as part of a longer word or number.");
  await page.keyboard.press("Tab");
  await expect(plain).toBeFocused();
  await page.keyboard.press("Space");
  await expect(plain).toBeChecked();
  await expect(check).toContainText("Failed");
  await page.screenshot({ path: info.outputPath(`failed-${theme}-${width}.png`) });
  await check.getByRole("textbox", { name: "Text", exact: true }).fill("$129\u00A0to your");
  await expect(check).toContainText("Passed");
  await page.screenshot({ path: info.outputPath(`passed-${theme}-${width}.png`) });
  await check.getByRole("combobox", { name: "Condition", exact: true }).selectOption("startsWith");
  await expect(whole).toHaveCount(0);
  await expect(plain).toBeChecked();
  await check.getByRole("combobox", { name: "Condition", exact: true }).selectOption("contains");
  await whole.check();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  await caseEditor(page).getByRole("textbox", { name: "Case name", exact: true }).fill("The amount is stated");
  await caseEditor(page).getByRole("button", { name: "Save case", exact: true }).click();
  await expect(page.getByText(/^Saved in .+, revision \d+\.$/)).toBeVisible();
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json();
  expect((await latest(request, url, id)).cases[0].rules).toEqual([{ kind: "value", from: { in: "response" }, test: { is: "contains", text: "$129\u00A0to your", wholeWords: true, ignoreTypography: true } }]);
});

for (const [theme, width] of [["light", 1440], ["dark", 390]] as const) test(`an imported answer is checked as whole words, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/datasets/import`);
  await page.getByLabel("Import dataset file").setInputFiles({ name: "sums.csv", mimeType: "text/csv", buffer: Buffer.from("input,expected\n2+2?,4\n") });
  const option = page.getByLabel("Check on the expected answer");
  await expect(option.locator("option:checked")).toHaveText("The response contains it");
  await expect(page.getByText("Whole words and numbers only, so 4 is not found in 14.")).toBeVisible();
  await option.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath(`import-${theme}-${width}.png`) });
  await page.getByRole("button", { name: "Import 1 case", exact: true }).click();
  await expect(page.getByText("Imported 1 case.")).toBeVisible();
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json();
  expect((await latest(request, url, id)).cases[0].rules).toEqual([{ kind: "value", from: { in: "response" }, test: { is: "contains", text: "4", wholeWords: true, ignoreTypography: true } }]);
});
