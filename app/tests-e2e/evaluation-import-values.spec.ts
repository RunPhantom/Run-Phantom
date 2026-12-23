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
  await expect(check.getByRole("status")).toHaveText("4 ready · 1 rejected");
  await expect(check.getByRole("listitem")).toHaveText(["Line 2: repeats line 1, so the same case would count twice."]);
  await expect(page.getByText("3 answers are a number, a yes or no, or very short.")).toBeVisible();
  await page.getByLabel("Check on the expected answer").selectOption("equals");
  await expect(page.getByText("3 answers are a number, a yes or no, or very short.")).toHaveCount(0);
  await expect(page.getByText("1 answer with fields is compared as JSON instead")).toBeVisible();
  await expect(check.getByLabel("Save to")).toHaveValue(dataset.datasetId);
  await expect(check.getByLabel("Dataset name")).toHaveCount(0);
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);
  // Someone else saves first. Their case stays and nothing is added twice.
  await expect(add).toHaveText("Add 4 cases");
  await editDataset(request, url, dataset, cases => [...cases, { name: "Theirs", input: "Theirs", rules: [{ kind: "json" }] }]);
  await add.click();
  await expect(check.getByRole("alert")).toContainText("saved elsewhere, so nothing was added");
  await expect(check.getByRole("alert")).toBeFocused();
  await add.press("Enter");
  await expect(page.getByText("Added 4 cases to Support agent, revision 4.")).toBeVisible();
  const saved = await latest();
  expect(saved.cases.map(item => [item.input, item.rules[0]])).toEqual([["Hello", { kind: "json" }], ["Theirs", { kind: "json" }], ["What is 2+2?", { kind: "output", operation: "equals", value: "4" }],
    ["Where is order 9?", { kind: "jsonPath", path: "", equals: { city: "Oslo" } }], ["Is it paid?", { kind: "output", operation: "equals", value: "true" }], ["How much?", { kind: "output", operation: "equals", value: "1.50" }]]);
  await page.getByRole("link", { name: "Import cases" }).click();
  await choose();
  await page.getByLabel("Check on the expected answer").selectOption("equals");
  await expect(check.getByRole("button", { name: "Add 0 cases" })).toHaveAccessibleDescription("Every case of this file is already in the dataset.");
  await check.getByLabel("Save to").selectOption("");
  await check.getByRole("button", { name: "Import 4 cases" }).click();
  await expect(page.getByText("Imported 4 cases.")).toBeVisible();
  expect((await call<Dataset[]>(request, url, "/datasets")).map(item => item.caseCount).sort()).toEqual([4, 6]);
});

test("a dataset that cannot be read, a refused save and a lost answer never change where cases go", async ({ page, request, runPhantom: { url } }) => {
  const dataset = await createDataset(request, url, "Support agent", [{ name: "First", input: "Hello", rules: [{ kind: "json" }] }]), other = await createDataset(request, url, "Other", []);
  const choose = () => page.getByLabel("Import dataset file").setInputFiles({ name: "q.jsonl", mimeType: "application/jsonl", buffer: Buffer.from('{"input":"Where?","expected":"In Oslo"}') });
  const check = page.getByRole("region", { name: "Check and import" }), add = check.getByRole("button", { name: /^Add/ }), alert = check.getByRole("alert"), count = async () => (await call<Dataset[]>(request, url, "/datasets")).length;
  const latest = async () => (await call<DatasetRevision>(request, url, `/datasets/${dataset.datasetId}`)).cases.length;
  await page.goto(`${url}/evaluations/datasets/import?datasetId=nobody`); await choose();
  await expect(add).toBeDisabled(); await expect(add).toHaveAccessibleDescription(/could not be loaded/);
  await page.route("**/api/evaluations/datasets", route => route.fulfill({ status: 500, json: { error: "No list." } }));
  await page.goto(`${url}/evaluations/datasets/import?datasetId=${dataset.datasetId}`); await choose();
  await expect(check.getByLabel("Save to")).toHaveValue(dataset.datasetId); await expect(add).toHaveText("Add 1 case");
  await page.unroute("**/api/evaluations/datasets");
  const save = `**/api/evaluations/datasets/${dataset.datasetId}`;
  await page.route(save, route => route.request().method() === "PUT" ? route.fulfill({ status: 409, json: { error: "Dataset revision limit reached" } }) : route.continue());
  await add.click(); await expect(alert).toHaveText("Dataset revision limit reached");
  await page.unroute(save); await page.route(save, route => route.abort());
  await add.click(); await expect(alert).toContainText("may or may not be saved");
  await page.unroute(save); expect(await latest()).toBe(1);
  // The save works, and only its answer is lost.
  await page.route(save, async route => { if (route.request().method() !== "PUT") return route.continue(); await route.fetch(); await route.abort(); });
  await add.click(); await expect(page.getByText("Added 1 case to Support agent, revision 3.")).toBeVisible();
  expect([await latest(), await count(), other.cases.length]).toEqual([2, 2, 0]);
  // This time the check after the lost answer fails as well, so only the next try can find out.
  await page.unroute(save);
  await page.goto(`${url}/evaluations/datasets/import?datasetId=${other.datasetId}`); await choose();
  await expect(add).toHaveText("Add 1 case"); await expect(add).toBeEnabled();
  const second = `**/api/evaluations/datasets/${other.datasetId}`;
  await page.route(second, async route => { if (route.request().method() === "PUT") await route.fetch(); await route.abort(); });
  await add.click(); await expect(alert).toContainText("may or may not be saved");
  await page.unroute(second); await add.click();
  await expect(page.getByText("Added 1 case to Other, revision 3.")).toBeVisible();
  expect((await call<DatasetRevision>(request, url, `/datasets/${other.datasetId}`)).cases).toHaveLength(1);
});

test("a case that keeps the check of an earlier import is named, so nobody takes it for a stricter one", async ({ page, request, runPhantom: { url } }, info) => {
  const dataset = await createDataset(request, url, "Sums", [{ name: "2+2?", input: "2+2?", expectedAnswer: "4", rules: [{ kind: "output", operation: "contains", value: "4" }] }]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/evaluations/datasets/import?datasetId=${dataset.datasetId}`);
  await page.getByLabel("Import dataset file").setInputFiles({ name: "sums.jsonl", mimeType: "application/jsonl", buffer: Buffer.from('{"input":"2+2?","expected":4}\n{"input":"3+3?","expected":6}') });
  const check = page.getByRole("region", { name: "Check and import" }), older = check.getByText("1 of these keeps the check of an earlier import, which also finds 4 in 14.");
  await expect(older).toBeVisible();
  await expect(check.getByRole("button", { name: "Add 1 case" })).toBeEnabled();
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);
  await older.scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath("older-390.png") });
});
