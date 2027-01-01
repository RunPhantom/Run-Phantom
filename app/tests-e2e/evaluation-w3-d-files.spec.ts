import { readFile } from "node:fs/promises";
import type { Dataset, DatasetFileV2, DatasetRevision } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { capture } from "./local-agent-fixture";

const csv = (text: string, name = "refunds.csv") => ({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
const TABLE = `\uFEFFQuestion,Expected answer,Tags\r\n"Refund order 4471, please.\nIt arrived broken.",Refunded,money;urgent\r\n=1+1,2,\r\n,Nothing,\r\nWhere is my parcel?,,shipping\r\n`;

test("a CSV file becomes cases exactly as written, and every rejected line says why", async ({ page, request, runPhantom: { url } }, info) => {
  await page.goto(`${url}/evaluations/datasets/import`);
  const input = page.getByLabel("Import dataset file");
  await input.setInputFiles(csv('Question\n"never closed'));
  await expect(page.getByRole("alert")).toContainText("Line 2 opens a quoted cell that is never closed");
  await input.setInputFiles(csv(TABLE));
  await expect(page.getByRole("heading", { name: "Match columns" })).toBeFocused();
  await expect(page.getByRole("combobox", { name: "Input", exact: true })).toHaveValue("0"); await expect(page.getByRole("combobox", { name: "Expected answer", exact: true })).toHaveValue("1");
  const check = page.getByRole("region", { name: "Check and import" });
  await expect(check.getByRole("status")).toHaveText("2 ready · 2 rejected");
  await expect(check.getByRole("listitem").first()).toHaveText("Line 5: input is empty.");
  await expect(check.getByRole("listitem").last()).toHaveText("Line 6: has no expected answer, so it would have no check.");
  await capture(page, name => info.outputPath(name), "import-match", ".evaluation-workspace");
  await check.scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath("import-check.png"), animations: "disabled" });
  expect(await (await request.get(`${url}/api/evaluations/datasets`)).json()).toEqual([]);

  // Another check gives the line without an answer something that can fail.
  await page.getByRole("button", { name: "Add a check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^Response contains some text/ }).click();
  await expect(check.getByRole("button", { name: /^Import/ })).toHaveAccessibleDescription("Finish check 1 or remove it.");
  const row = page.getByRole("group", { name: "Check 1", exact: true });
  await row.getByRole("textbox").fill("order");
  await expect(check.getByRole("status")).toHaveText("3 ready · 1 rejected");
  await page.getByLabel("Check on the expected answer").selectOption("none");
  await page.getByRole("button", { name: /^Remove check 1/ }).click();
  await expect(check.getByRole("button", { name: /^Import/ })).toHaveAccessibleDescription("Add at least one check. A case without checks cannot fail.");
  await page.getByLabel("Check on the expected answer").selectOption("contains");
  for (const leave of [page.getByRole("link", { name: "Reports", exact: true }), check.getByRole("button", { name: "Choose another file" })]) {
    await leave.click();
    const question = page.getByRole("alertdialog", { name: "Discard this import?" });
    await expect(question).toContainText("Your file and its checks will be lost.");
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(check.getByRole("status")).toHaveText("2 ready · 2 rejected");
  }
  await check.getByRole("button", { name: "Import 2 cases", exact: true }).click();
  await expect(page.getByText("Imported 2 cases.")).toBeVisible();
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json() as Dataset[], saved = await (await request.get(`${url}/api/evaluations/datasets/${id}`)).json() as DatasetRevision;
  expect(saved.cases.map(({ input, expectedAnswer, tags }) => ({ input, expectedAnswer, tags }))).toEqual([
    { input: "Refund order 4471, please.\nIt arrived broken.", expectedAnswer: "Refunded", tags: ["money", "urgent"] }, { input: "=1+1", expectedAnswer: "2", tags: [] }]);
});

test("a long JSONL file becomes several datasets, and a failure halfway continues where it stopped", async ({ page, request, runPhantom: { url } }, info) => {
  await page.goto(`${url}/evaluations/datasets/import`);
  const lines = Array.from({ length: 120 }, (_, index) => JSON.stringify({ prompt: `Order ${index + 1}`, expected: "ok" }));
  await page.getByLabel("Import dataset file").setInputFiles({ name: "orders.jsonl", mimeType: "application/jsonl", buffer: Buffer.from(lines.join("\n")) });
  const button = page.getByRole("button", { name: "Import 120 cases as 3 datasets", exact: true });
  await expect(page.getByText("A dataset holds 50, so they become 3 datasets")).toBeVisible();
  let posts = 0;
  await page.route("**/datasets/import", async route => { if (++posts === 2) await route.fulfill({ status: 500, json: { error: "The disk is full." } }); else await route.continue(); });
  await button.click();
  await expect(page.getByRole("alert")).toContainText("1 of 3 datasets were saved. The disk is full.");
  await capture(page, name => info.outputPath(name), "import-halfway", ".evaluation-workspace");
  await page.getByRole("button", { name: "Import the remaining 2 datasets", exact: true }).click();
  await expect(page.getByText("Imported 120 cases as 3 datasets.")).toBeVisible();
  expect((await (await request.get(`${url}/api/evaluations/datasets`)).json() as Dataset[]).map(item => [item.name, item.caseCount]).sort()).toEqual([["orders (1 of 3)", 50], ["orders (2 of 3)", 50], ["orders (3 of 3)", 20]]);
});

test("a dataset is prepared once, compared with a repository file and changed only on request", async ({ page, request, runPhantom: { url, port } }, info) => {
  const created = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Refunds" } })).json() as DatasetRevision, rules = [{ kind: "json" }];
  await request.put(`${url}/api/evaluations/datasets/${created.datasetId}`, { data: { expectedVersion: 1, cases: ["Refund twice", "Cancel an order", "Track a parcel"].map(name => ({ name, input: name, rules })) } });
  await page.goto(`${url}/evaluations/datasets/${created.datasetId}?version=latest`);
  const line = page.getByRole("region", { name: "Repository file" });
  await line.getByRole("button", { name: "Prepare for a repository file" }).click();
  await expect(line.getByRole("status")).toContainText("Saved as revision 3.");
  const pending = page.waitForEvent("download");
  await line.getByRole("button", { name: "Download file" }).click();
  const download = await pending, file = JSON.parse(await readFile((await download.path())!, "utf8")) as DatasetFileV2;
  expect(download.suggestedFilename()).toBe("refunds.json");
  await expect(line).toContainText(`${process.platform === "win32" ? "\\src\\index.ts" : "/bin/runphantom-dev"}" eval run refunds.json --url http://127.0.0.1:${port} --agent NAME`);
  const choose = (value: unknown) => line.getByLabel("Dataset file to compare").setInputFiles({ name: "support.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });
  await choose(file); await expect(line.getByRole("status")).toHaveText("support.json · in sync, 3 cases.");
  await choose({ ...file, key: "other" }); await expect(line.getByRole("alert")).toContainText("belongs to the dataset “other”");
  await choose({ ...file, gate: { minPassRate: 1, mustPassTags: ["money"] }, cases: [{ ...file.cases[0], tags: ["money"], input: "Refund it again" }, file.cases[2], { key: "new", name: "A new case", rules }] });
  await expect(line.getByRole("status")).toHaveText("support.json · 4 differences");
  await expect(line.getByRole("listitem")).toHaveText(["RemovedCancel an order", "ChangedRefund twice input, tags", "AddedA new case", "ChangedRelease gate from none to 100% must pass, must-pass tags: money"]);
  await expect(line).toContainText("Applying this removes 1 case from the next revision.");
  await line.scrollIntoViewIfNeeded();
  await capture(page, name => info.outputPath(name), "file-differences", ".evaluation-file-line");
  await line.getByRole("button", { name: "Apply 4 changes" }).click();
  await expect(line.getByRole("status")).toContainText("Saved the file as revision 4.");
  await expect(page.getByText(/^Revision 4, the latest/)).toBeVisible();
});

test("two datasets with one name get different keys", async ({ page, request, runPhantom: { url } }) => {
  const ids: string[] = [];
  for (let index = 0; index < 3; index++) {
    const { datasetId } = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Refunds" } })).json() as DatasetRevision; ids.push(datasetId);
    await request.put(`${url}/api/evaluations/datasets/${datasetId}`, { data: { expectedVersion: 1, cases: [{ name: "Refund twice", input: "Refund twice", rules: [{ kind: "json" }] }] } });
  }
  for (const [index, name] of ["refunds.json", "refunds-2.json", "refunds-3.json"].entries()) {
    await page.goto(`${url}/evaluations/datasets/${ids[index]}?version=latest`);
    const line = page.getByRole("region", { name: "Repository file" });
    await line.getByRole("button", { name: "Prepare for a repository file" }).click();
    await expect(line.getByRole("status")).toContainText("Saved as revision 3.");
    const pending = page.waitForEvent("download");
    await line.getByRole("button", { name: "Download file" }).click();
    expect((await pending).suggestedFilename()).toBe(name);
  }
});

test("a long dataset list can be searched and sorted from the address", async ({ page, request, runPhantom: { url } }, info) => {
  for (let index = 1; index <= 7; index++) await request.post(`${url}/api/evaluations/datasets`, { data: { name: `Agent ${8 - index}` } });
  await page.goto(`${url}/evaluations/datasets?sort=name`);
  const names = page.getByRole("region", { name: "Dataset list" }).getByRole("rowheader").getByRole("button");
  await expect(names.first()).toHaveText("Agent 1");
  await capture(page, name => info.outputPath(name), "datasets", ".evaluation-workspace");
  await page.getByLabel("Search datasets").fill("agent 5"); await expect(names).toHaveText(["Agent 5"]); await expect(page).toHaveURL(/q=agent\+5/);
  await page.getByLabel("Search datasets").fill("nothing"); await expect(page.getByText("No datasets match “nothing”.")).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click(); await expect(names).toHaveCount(7);
});
