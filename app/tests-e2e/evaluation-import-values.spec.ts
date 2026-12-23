import { test, expect } from "./fixtures";
import { call, createDataset, editDataset, noSidewaysScroll } from "./evaluation-w3-c-fixture";
import type { Dataset, DatasetRevision } from "../../src/evaluations/protocol";

const LINES = ['{"input":{"question":"What is 2+2?","lang":"en"},"expected":4}', '{"input":{"question":"What is 2+2?","lang":"en"},"expected":4}', '{"input":{"question":"Where is order 9?"},"expected":{"city":"Oslo"}}',
  '{"input":{"question":"Is it paid?"},"expected":true}', '{"input":{"question":"How much?"},"expected":1.50}'].join("\n");

test("numbers, fields and repeats are read, and the cases join a dataset once", async ({ page, request, runPhantom: { url } }) => {
  const dataset = await createDataset(request, url, "Support agent", [{ name: "First", input: "Hello", rules: [{ kind: "json" }] }]);
  const latest = () => call<DatasetRevision>(request, url, `/datasets/${dataset.datasetId}`), choose = () => page.getByLabel("Import dataset file").setInputFiles({ name: "questions.jsonl", mimeType: "application/jsonl", buffer: Buffer.from(LINES) });
  const check = page.getByRole("region", { name: "Check and import" }), add = check.getByRole("button", { name: /^Add/ });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/evaluations/datasets/${dataset.datasetId}`);
  await page.getByRole("link", { name: "Import cases" }).press("Enter");
  await choose();
  await expect(page.getByRole("combobox", { name: "Input", exact: true })).toHaveValue("2");
  await expect(check.getByRole("status")).toHaveText("3 ready · 2 rejected");
  await expect(check.getByRole("listitem")).toHaveText(["Line 2: repeats line 1, so the same case would count twice.", "Line 5: expected answer is a number whose exact digits would be lost. Put it in quotes."]);
  await expect(page.getByText("1 answer is a number or very short.")).toBeVisible();
  await page.getByLabel("Check on the expected answer").selectOption("equals");
  await expect(page.getByText("1 answer is a number or very short.")).toHaveCount(0);
  await expect(check.getByLabel("Save to")).toHaveValue(dataset.datasetId);
  await expect(check.getByLabel("Dataset name")).toHaveCount(0);
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);
  // Someone else saves first. Their case stays and nothing is added twice.
  await expect(add).toHaveText("Add 3 cases");
  await editDataset(request, url, dataset, cases => [...cases, { name: "Theirs", input: "Theirs", rules: [{ kind: "json" }] }]);
  await add.click();
  await expect(check.getByRole("alert")).toContainText("It was read again.");
  await add.press("Enter");
  await expect(page.getByText("Added 3 cases to Support agent, revision 4.")).toBeVisible();
  const saved = await latest();
  expect(saved.cases.map(item => [item.input, item.rules[0]])).toEqual([["Hello", { kind: "json" }], ["Theirs", { kind: "json" }], ["What is 2+2?", { kind: "output", operation: "equals", value: "4" }],
    ["Where is order 9?", { kind: "jsonPath", path: "", equals: { city: "Oslo" } }], ["Is it paid?", { kind: "output", operation: "equals", value: "true" }]]);
  await page.getByRole("link", { name: "Import cases" }).click();
  await choose();
  await page.getByLabel("Check on the expected answer").selectOption("equals");
  await expect(check.getByRole("button", { name: "Import 3 cases" })).toHaveAccessibleDescription("Every case of this file is already in the dataset.");
  await check.getByLabel("Save to").selectOption("");
  await check.getByRole("button", { name: "Import 3 cases" }).click();
  await expect(page.getByText("Imported 3 cases.")).toBeVisible();
  expect((await call<Dataset[]>(request, url, "/datasets")).map(item => item.caseCount).sort()).toEqual([3, 5]);
});
