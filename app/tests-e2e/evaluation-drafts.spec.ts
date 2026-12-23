import type { Page } from "@playwright/test";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, createEvaluationDataset, EVALUATION_RUNS, saveCase, seedEvaluationRuns } from "./evaluation-fixture";

const dialog = (page: Page) => page.getByRole("alertdialog");
const name = (page: Page) => page.getByRole("textbox", { name: "Case name", exact: true });
const save = (page: Page) => caseEditor(page).getByRole("button", { name: "Save case", exact: true });
const tab = (page: Page, label: string) => page.getByRole("navigation", { name: "Evaluation workspaces", exact: true }).getByRole("link", { name: label, exact: true });
const unloadBlocked = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
const connected = (page: Page) => expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
const putsTo = (id: string) => (target: URL) => target.pathname === `/api/evaluations/datasets/${id}`;

for (const width of [1440, 390]) {
  test(`case drafts: an edited case asks before every way out at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
    await seedEvaluationRuns(request, url);
    const { datasetId, cases: [item] } = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations/datasets/${datasetId}`);
    await page.getByRole("link", { name: /^Checkout result/ }).click();
    await expect(name(page)).toHaveValue("Checkout result");
    expect(await unloadBlocked(page)).toBe(false);
    await expect(save(page)).toBeDisabled();
    await name(page).fill("Handle the second charge");
    expect(await unloadBlocked(page)).toBe(true);
    for (const leave of [() => tab(page, "Reports").click(), () => page.goBack(), () => caseEditor(page).getByRole("button", { name: "Cancel" }).click()]) {
      await leave();
      await expect(dialog(page)).toContainText("Your unsaved changes to this case will be lost.");
      await expect(dialog(page)).toBeInViewport({ ratio: 1 });
      await expect(dialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(name(page)).toHaveValue("Handle the second charge");
      await expect(page).toHaveURL(new RegExp(`/cases/${item.id}`));
    }
    await page.screenshot({ path: info.outputPath(`draft-${width}.png`) });
    await name(page).fill("Checkout result");
    expect(await unloadBlocked(page)).toBe(false);
    await addCheck(page, "No step fails");
    expect(await unloadBlocked(page)).toBe(true);
    await tab(page, "Reports").click();
    await dialog(page).getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByRole("heading", { name: "External reports", exact: true })).toBeVisible();
    expect(await unloadBlocked(page)).toBe(false);
  });

  test(`case drafts: a new case joins what someone else saved meanwhile at ${width} px`, async ({ page, request, runPhantom: { url } }) => {
    await seedEvaluationRuns(request, url);
    const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations/cases/new?datasetId=${dataset.datasetId}&runId=${EVALUATION_RUNS.baseline}`);
    await name(page).fill("My case");
    await addCheck(page, "Response is valid JSON");
    const other = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: { expectedVersion: 2, cases: [{ name: "Other client", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] }] } });
    expect(other.status()).toBe(201);
    await saveCase(page, "Checkout reference", 4);
    const stored = await (await request.get(`${url}/api/evaluations/datasets/${dataset.datasetId}`)).json() as DatasetRevision;
    expect(stored.cases.map(item => item.name)).toEqual(["Other client", "My case"]);
    expect(await unloadBlocked(page)).toBe(false);
  });

  test(`case drafts: a case that changed elsewhere is never overwritten without a choice at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
    await seedEvaluationRuns(request, url);
    const { datasetId, cases: [item] } = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    const put = async (expectedVersion: number, cases: object[]) => expect((await request.put(`${url}/api/evaluations/datasets/${datasetId}`, { data: { expectedVersion, cases } })).status()).toBe(201);
    const read = async () => (await (await request.get(`${url}/api/evaluations/datasets/${datasetId}`)).json() as DatasetRevision);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations/datasets/${datasetId}/cases/${item.id}`);
    await name(page).fill("My long rewrite");
    await put(2, [{ id: item.id, name: "Saved elsewhere", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] }, { name: "Added elsewhere", input: "Hello", rules: [{ kind: "json" }] }]);
    await save(page).click();
    const alert = page.getByRole("alert").filter({ hasText: "changed elsewhere and is now in revision 3. Your changes are not saved." });
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(name(page)).toHaveValue("My long rewrite");
    expect((await read()).version).toBe(3);
    await page.screenshot({ path: info.outputPath(`conflict-${width}.png`) });
    await page.getByRole("button", { name: "Save over revision 3" }).click();
    await expect(page.getByText("Saved in Checkout reference, revision 4.")).toBeVisible();
    expect((await read()).cases.map(entry => entry.name)).toEqual(["My long rewrite", "Added elsewhere"]);

    await page.goto(`${url}/evaluations/datasets/${datasetId}/cases/${item.id}`);
    await name(page).fill("Kept after a delete");
    await put(4, []);
    await save(page).click();
    await expect(page.getByRole("alert").filter({ hasText: "was deleted in revision 5" })).toBeVisible();
    await page.getByRole("button", { name: "Add it back" }).click();
    await expect(page.getByText("Saved in Checkout reference, revision 6.")).toBeVisible();
    expect((await read()).cases).toMatchObject([{ id: item.id, name: "Kept after a delete" }]);
  });
}

test("case drafts: a save in progress warns, a failed one keeps the case, and the next one leaves without a question", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const { datasetId, cases: [item] } = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations/datasets/${datasetId}/cases/${item.id}`);
  await name(page).fill("Reviewed");
  let release = () => {};
  const target = putsTo(datasetId);
  await page.route(target, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ status: 503, json: { error: "Run Phantom is restarting" } });
  });
  const sent = page.waitForRequest(target => target.method() === "PUT");
  await save(page).click();
  await sent;
  await tab(page, "Reports").click();
  await expect(dialog(page)).toContainText("still being saved");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  release();
  await expect(page.getByRole("alert").filter({ hasText: "Run Phantom is restarting" })).toBeVisible();
  await expect(name(page)).toHaveValue("Reviewed");
  expect(await unloadBlocked(page)).toBe(true);
  await page.unroute(target);
  await saveCase(page, "Checkout reference", 3);
  await tab(page, "Reports").click();
  await expect(page.getByRole("heading", { name: "External reports", exact: true })).toBeVisible();
});

test("case drafts: a save that finishes after leaving does not pull the reader back", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const { datasetId, cases: [item] } = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations/datasets/${datasetId}/cases/${item.id}`);
  await name(page).fill("Reviewed");
  let release = () => {};
  await page.route(putsTo(datasetId), async route => {
    if (route.request().method() === "PUT") await new Promise<void>(resolve => { release = resolve; });
    await route.continue();
  });
  const response = page.waitForResponse(reply => reply.request().method() === "PUT"), sent = page.waitForRequest(target => target.method() === "PUT");
  await save(page).click();
  await sent;
  await tab(page, "Datasets").click();
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Datasets", exact: true })).toBeVisible();
  release();
  expect((await response).status()).toBe(201);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(`${url}/evaluations/datasets`);
  await page.getByRole("button", { name: "Open dataset Checkout reference" }).click();
  await expect(page.getByRole("link", { name: /^Reviewed/ })).toBeVisible();
});

test("case drafts: a reload asks first, and a privacy clear removes everything without asking", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations/cases/new?runId=${EVALUATION_RUNS.baseline}`);
  await connected(page);
  await expect(page.getByRole("region", { name: "From the run" })).toContainText("Describe the result of this checkout.");
  expect(await unloadBlocked(page)).toBe(false);
  await name(page).click();
  await name(page).fill("Private unfinished data");
  const [prompt] = await Promise.all([page.waitForEvent("dialog"), page.evaluate(() => { setTimeout(() => window.location.reload(), 0); })]);
  expect(prompt.type()).toBe("beforeunload");
  await prompt.dismiss();
  await expect(name(page)).toHaveValue("Private unfinished data");
  await page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Runs", exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${url}/evaluations/datasets`);
  await expect(page.locator("body")).not.toContainText("Private");
  await expect(page.locator("body")).not.toContainText("Describe the result");
  expect(await unloadBlocked(page)).toBe(false);
});

test("case drafts: a dataset list that fails or changes leaves the case alone", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const reread = async () => {
    await page.waitForTimeout(2_100);
    const response = page.waitForResponse("**/api/evaluations/datasets");
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await response;
  };
  await page.goto(`${url}/evaluations/cases/new?runId=${EVALUATION_RUNS.baseline}`);
  const selector = page.getByRole("combobox", { name: "Dataset", exact: true });
  await expect(selector).toHaveValue(dataset.datasetId);
  await selector.selectOption(dataset.datasetId);
  await name(page).fill("My unfinished case");
  let refused = 0;
  await page.route("**/api/evaluations/datasets", route => { refused++; return route.fulfill({ status: 503, json: { error: "Dataset storage unavailable" } }); });
  await reread();
  // The app gives up after a few attempts. Going offline earlier would only pause them.
  let settled = 0;
  await expect.poll(async () => { const same = refused === settled; settled = refused; return same; }, { intervals: [5_000], timeout: 30_000 }).toBe(true);
  await expect(name(page)).toHaveValue("My unfinished case");
  await page.unroute("**/api/evaluations/datasets");
  // The newest dataset is listed first, so it would otherwise become the default.
  await createEvaluationDataset(request, url, [{ kind: "json" }], "Newer dataset");
  await reread();
  await expect(selector).toContainText("Newer dataset");
  await expect(name(page)).toHaveValue("My unfinished case");
});

test("case drafts: a new dataset is created once, even when its first case has to be saved twice", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  await page.goto(`${url}/evaluations/cases/new?runId=${EVALUATION_RUNS.baseline}`);
  await expect(page.getByRole("textbox", { name: "Dataset name", exact: true })).toHaveValue("Evaluation baseline cases");
  await name(page).fill("Checkout is paid");
  await addCheck(page, "Response is valid JSON");
  const isRevision = (target: URL) => /^\/api\/evaluations\/datasets\/[^/]+$/.test(target.pathname);
  await page.route(isRevision, route => route.request().method() === "PUT" ? route.fulfill({ status: 503, json: { error: "Run Phantom is restarting" } }) : route.continue());
  await save(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "restarting" })).toBeVisible();
  await page.unroute(isRevision);
  await saveCase(page, "Evaluation baseline cases", 2);
  expect(await (await request.get(`${url}/api/evaluations/datasets`)).json()).toMatchObject([{ name: "Evaluation baseline cases", caseCount: 1 }]);
});

test("case drafts: an edit in the browser keeps the case key and every field of the other cases", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]), [{ id, input, rules }] = dataset.cases;
  const extras = { key: "checkout-result", expectedAnswer: "The checkout was paid." }, other = { name: "Other", input: "Hello", tags: ["must-pass"], rules: [{ kind: "limit", measure: "modelCalls", max: 3 }], key: "other", expectedAnswer: "Hi" };
  const saved = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: { expectedVersion: 2, cases: [{ id, name: "Checkout result", input, rules, ...extras }, other] } });
  expect(saved.ok(), await saved.text()).toBe(true);
  await page.goto(`${url}/evaluations/datasets/${dataset.datasetId}/cases/${id}`);
  await name(page).fill("Renamed in the browser");
  await saveCase(page, "Checkout reference", 4);
  const read = async () => (await (await request.get(`${url}/api/evaluations/datasets/${dataset.datasetId}`)).json() as DatasetRevision).cases;
  expect(await read()).toMatchObject([{ ...extras, id, name: "Renamed in the browser" }, other]);
  await page.goto(`${url}/evaluations/datasets/${dataset.datasetId}/cases/${id}`);
  await page.getByText("Tags, expected answer and response step").click();
  await page.getByRole("textbox", { name: /^Expected answer/ }).fill("");
  await saveCase(page, "Checkout reference", 5);
  const [first] = await read();
  expect(first).not.toHaveProperty("expectedAnswer");
  expect(first.key).toBe("checkout-result");
});
