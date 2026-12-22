import { expect, test } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns } from "./evaluation-fixture";
import type { Page } from "@playwright/test";

const dialog = (page: Page) => page.getByRole("alertdialog");
const name = (page: Page) => page.getByRole("textbox", { name: "Case name", exact: true });
const reports = (page: Page) => page.getByRole("navigation", { name: "Evaluation workspaces", exact: true }).getByRole("link", { name: "Reports", exact: true });
const revision = (page: Page) => page.getByRole("combobox", { name: "Revision", exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save new revision", exact: true });
const unloadBlocked = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

test("dataset drafts: protect typed fields and rules across revision, history and workspace navigation", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations?datasetId=${dataset.datasetId}&version=2`);
  await revision(page).selectOption("1");
  await expect(page.getByText(/immutable historical revision/)).toBeVisible();
  await revision(page).selectOption("2");
  await page.getByRole("button", { name: "Edit case Checkout result" }).click();
  expect(await unloadBlocked(page)).toBe(false);
  await page.getByRole("button", { name: "Update case draft" }).click();
  await expect(save(page)).toBeDisabled();
  expect(await unloadBlocked(page)).toBe(false);
  await page.getByRole("button", { name: "Edit case Checkout result" }).click();
  await name(page).fill("Handle the second charge");
  await revision(page).focus();
  await revision(page).selectOption("1");
  await expect(dialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(dialog(page)).toBeInViewport({ ratio: 1 });
    await page.screenshot({ animations: "disabled", path: info.outputPath(`discard-dataset-${width}.png`) });
  }
  await page.keyboard.press("Escape");
  await expect(revision(page)).toBeFocused();
  await expect(revision(page)).toHaveValue("2");
  await expect(name(page)).toHaveValue("Handle the second charge");
  await name(page).fill("Checkout result");
  expect(await unloadBlocked(page)).toBe(false);
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  expect(await unloadBlocked(page)).toBe(true);
  await page.goBack();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(revision(page)).toHaveValue("2");
  await expect(page.getByRole("group", { name: "Rule 2" })).toBeVisible();
  await reports(page).click();
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("heading", { name: "External reports", exact: true })).toBeVisible();
  expect(await unloadBlocked(page)).toBe(false);
});

test("dataset drafts: staged cases survive switching datasets and editing a second unfinished case", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const first = await createEvaluationDataset(request, url, [{ kind: "json" }], "First");
  const second = await createEvaluationDataset(request, url, [{ kind: "json" }], "Second");
  await page.goto(url + "/evaluations/cases/new");
  const selector = page.getByRole("combobox", { name: "Dataset", exact: true });
  await expect(name(page)).toBeVisible();
  const selected = await selector.inputValue();
  const alternative = selected === first.datasetId ? second : first;
  await page.getByRole("button", { name: "Remove case Checkout result" }).click();
  await selector.selectOption(alternative.datasetId);
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(selector).toHaveValue(selected);
  await expect(save(page)).toBeEnabled();
  await name(page).fill("Pending case");
  await expect(save(page)).toBeDisabled();
  await page.getByRole("checkbox", { name: /Use my own input/ }).check();
  await page.getByRole("textbox", { name: /^Reference input/ }).fill("A private test input");
  await page.getByRole("button", { name: "Add case", exact: true }).click();
  await expect(save(page)).toBeEnabled();
  await name(page).fill("Unfinished");
  await page.getByRole("button", { name: "Edit case Pending case" }).click();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(name(page)).toHaveValue("Unfinished");
  await page.getByRole("button", { name: "Discard case edits" }).click();
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(name(page)).toHaveValue("");
  await expect(name(page)).toBeFocused();
  await expect(save(page)).toBeEnabled();
  await expect(page.getByRole("button", { name: "Edit case Pending case" })).toBeVisible();
  await selector.selectOption(alternative.datasetId);
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(selector).toHaveValue(alternative.datasetId);
  await expect(page.getByRole("button", { name: "Edit case Checkout result" })).toBeVisible();
  expect(await unloadBlocked(page)).toBe(false);
});

test("dataset drafts: keep a failed save guarded, then navigate to the saved revision without prompting", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations?datasetId=${dataset.datasetId}&version=2`);
  await page.getByRole("button", { name: "Edit case Checkout result" }).click();
  await name(page).fill("Reviewed");
  await page.getByRole("button", { name: "Update case draft" }).click();
  let release!: () => void;
  const saving = new Promise<void>(resolve => { release = resolve; });
  const endpoint = `${url}/api/evaluations/datasets/${dataset.datasetId}`;
  await page.route(endpoint, async route => {
    await saving;
    await route.fulfill({ status: 409, json: { error: "Dataset changed" } });
  }, { times: 1 });
  await save(page).click();
  await expect(page.getByText("Updating dataset…")).toBeVisible();
  try {
    await reports(page).click();
    await expect(dialog(page)).toContainText(/saving|save in progress/i);
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
  } finally { release(); }
  await expect(page.getByRole("region", { name: "Dataset cases" }).getByRole("alert")).toBeVisible();
  expect(await unloadBlocked(page)).toBe(true);
  await save(page).click();
  await expect(revision(page)).toHaveValue("3");
  await expect(page.getByRole("button", { name: "Edit case Reviewed" })).toBeVisible();
  expect(await unloadBlocked(page)).toBe(false);
  await reports(page).click();
  await expect(page.getByRole("heading", { name: "External reports", exact: true })).toBeVisible();
});

test("dataset drafts: reject a browser reload, leave inspection alone and allow a privacy clear", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations?datasetId=${dataset.datasetId}&version=2&runId=${EVALUATION_RUNS.baseline}`);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  await expect(page.getByRole("region", { name: "Source snapshot" })).toBeVisible();
  expect(await unloadBlocked(page)).toBe(false);
  await name(page).click();
  await name(page).fill("Private unfinished data");
  await page.getByRole("region", { name: "Run to evaluate" }).getByRole("button", { name: "Dismiss" }).click();
  await expect(page).not.toHaveURL(/runId=/);
  await expect(dialog(page)).toHaveCount(0);
  await expect(name(page)).toHaveValue("Private unfinished data");
  const [prompt] = await Promise.all([
    page.waitForEvent("dialog"),
    page.evaluate(() => { setTimeout(() => window.location.reload(), 0); }),
  ]);
  expect(prompt.type()).toBe("beforeunload");
  await prompt.dismiss();
  await expect(name(page)).toHaveValue("Private unfinished data");
  await page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Runs", exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  expect((await request.post(url + "/api/clear")).ok()).toBe(true);
  await expect(dialog(page)).toHaveCount(0);
  await expect(name(page)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Source snapshot" })).toHaveCount(0);
  expect(await unloadBlocked(page)).toBe(false);
});

test("dataset drafts: creation submission and deletion wait for explicit discard", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations/cases/new?datasetId=${dataset.datasetId}&version=2`);
  await name(page).fill("Not ready yet");
  await page.getByRole("button", { name: "New dataset", exact: true }).click();
  await page.getByRole("textbox", { name: "Dataset name", exact: true }).fill("New reference");
  await page.getByRole("button", { name: "Create dataset", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("textbox", { name: "Dataset name", exact: true })).toHaveValue("New reference");
  await page.keyboard.press("Escape");
  await expect(name(page)).toHaveValue("Not ready yet");
  await page.getByRole("link", { name: "View full dataset", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("heading", { level: 1, name: dataset.datasetName, exact: true })).toBeVisible();
  await name(page).fill("Not ready yet");
  await page.getByText("Delete this dataset", { exact: true }).click();
  await page.getByRole("button", { name: "Delete selected dataset", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(name(page)).toHaveValue("Not ready yet");
  const remaining = await request.get(url + "/api/evaluations/datasets");
  expect(await remaining.json()).toMatchObject([{ id: dataset.datasetId }]);
});

test("dataset drafts: refreshing after another client saves waits for a decision", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(url + "/evaluations/cases/new");
  await name(page).fill("My unfinished case");
  const update = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: {
    expectedVersion: dataset.version,
    cases: [{ name: "Other client", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] }],
  } });
  expect(update.status()).toBe(201);

  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await refresh.click();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(name(page)).toHaveValue("My unfinished case");
  await expect(revision(page)).toHaveValue("2");
  await refresh.click();
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("button", { name: "Edit case Other client" })).toBeVisible();
  await expect(revision(page)).toHaveValue("3");
  expect(await unloadBlocked(page)).toBe(false);
});

test("dataset drafts: refresh during a save cannot disable protection for subsequent edits", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(`${url}/evaluations?datasetId=${dataset.datasetId}&version=2`);
  await page.getByRole("button", { name: "Remove case Checkout result" }).click();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${url}/api/evaluations/datasets/${dataset.datasetId}`, async route => {
    await pending;
    await route.fulfill({ status: 409, json: { error: "Dataset changed" } });
  }, { times: 1 });
  await save(page).click();
  await expect(page.getByText("Updating dataset…")).toBeVisible();
  try {
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await dialog(page).getByRole("button", { name: "Leave anyway" }).click();
  } finally { release(); }
  await expect(page.getByText("Updating dataset…")).toHaveCount(0);
  await name(page).fill("Next session");
  expect(await unloadBlocked(page)).toBe(true);
  await reports(page).click();
  await expect(dialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
});

const DATASET_LIST = "**/api/evaluations/datasets";
async function reconnect(page: Page) {
  // Reconnecting rereads only data that is older than two seconds.
  await page.waitForTimeout(2_100);
  const reread = page.waitForResponse(DATASET_LIST);
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  await reread;
}

for (const width of [1440, 390]) {
  test(`dataset drafts: reconnecting after another client saves keeps unsaved edits at ${width} px`, async ({ page, request, runPhantom }, info) => {
    const { url } = runPhantom;
    await seedEvaluationRuns(request, url);
    const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url + "/evaluations/cases/new");
    await name(page).fill("My unfinished case");
    const update = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: {
      expectedVersion: dataset.version,
      cases: [{ name: "Other client", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] }],
    } });
    expect(update.status()).toBe(201);
    await reconnect(page);
    await expect(revision(page)).toContainText("Revision 3 (latest)");
    await expect(name(page)).toHaveValue("My unfinished case");
    await expect(name(page)).toBeEnabled();
    await expect(page.getByRole("heading", { name: "Cases · revision 2" })).toBeVisible();
    await expect(revision(page)).toHaveValue("2");
    const notice = page.getByRole("status").filter({ hasText: "Revision 3 was saved elsewhere" });
    await expect(notice).toBeVisible();
    expect(await unloadBlocked(page)).toBe(true);
    await notice.scrollIntoViewIfNeeded();
    await page.screenshot({ animations: "disabled", path: info.outputPath(`kept-draft-${width}.png`) });

    await revision(page).selectOption("3");
    await dialog(page).getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByRole("button", { name: "Edit case Other client" })).toBeEnabled();
    await expect(name(page)).toHaveValue("");
    await expect(notice).toHaveCount(0);
    expect(await unloadBlocked(page)).toBe(false);
  });

  test(`dataset drafts: a failed or changed dataset list keeps unsaved edits at ${width} px`, async ({ page, request, runPhantom }) => {
    const { url } = runPhantom;
    await seedEvaluationRuns(request, url);
    const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url + "/evaluations/cases/new");
    await name(page).fill("My unfinished case");
    await page.route(DATASET_LIST, route => route.fulfill({ status: 503, json: { error: "Dataset storage unavailable" } }));
    await reconnect(page);
    await expect(page.getByRole("alert").filter({ hasText: "Dataset storage unavailable" })).toBeVisible();
    await expect(name(page)).toHaveValue("My unfinished case");
    await page.unroute(DATASET_LIST);

    // The newest dataset is listed first, so it would otherwise become the default selection.
    await createEvaluationDataset(request, url, [{ kind: "json" }], "Newer dataset");
    await reconnect(page);
    await expect(page.getByRole("combobox", { name: "Dataset", exact: true })).toContainText("Newer dataset");
    await expect(name(page)).toHaveValue("My unfinished case");
    await expect(page.getByRole("combobox", { name: "Dataset", exact: true })).toHaveValue(dataset.datasetId);

    await page.getByRole("combobox", { name: "Source run", exact: true }).selectOption(EVALUATION_RUNS.baseline);
    await page.getByRole("button", { name: "Add case", exact: true }).click();
    await save(page).click();
    await expect(page.getByRole("button", { name: "Edit case My unfinished case" })).toBeEnabled();
    await expect(revision(page)).toHaveValue("3");
    await expect(page.getByRole("combobox", { name: "Dataset", exact: true })).toHaveValue(dataset.datasetId);
  });

  test(`dataset drafts: a save that finishes after leaving opens as the latest revision at ${width} px`, async ({ page, request, runPhantom }) => {
    const { url } = runPhantom;
    await seedEvaluationRuns(request, url);
    const first = await createEvaluationDataset(request, url, [{ kind: "json" }], "First");
    const second = await createEvaluationDataset(request, url, [{ kind: "json" }], "Second");
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url + "/evaluations/cases/new");
    const selector = page.getByRole("combobox", { name: "Dataset", exact: true });
    await selector.selectOption(first.datasetId);
    await expect(page.getByLabel("Selected dataset revision")).toContainText("First");
    await page.getByRole("button", { name: "Edit case Checkout result" }).click();
    await name(page).fill("Reviewed");
    await page.getByRole("button", { name: "Update case draft" }).click();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const endpoint = `${url}/api/evaluations/datasets/${first.datasetId}`;
    await page.route(endpoint, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      await held;
      await route.continue();
    });
    const response = page.waitForResponse(item => item.request().method() === "PUT" && item.url() === endpoint);
    await save(page).click();
    try {
      await selector.selectOption(second.datasetId);
      await dialog(page).getByRole("button", { name: "Leave anyway" }).click();
      await expect(page.getByLabel("Selected dataset revision")).toContainText("Second");
    } finally { release(); }
    expect((await response).status()).toBe(201);
    await expect(page.getByLabel("Selected dataset revision")).toContainText("Second");
    await selector.selectOption(first.datasetId);
    await expect(page.getByRole("button", { name: "Edit case Reviewed" })).toBeEnabled();
    await expect(revision(page)).toHaveValue("3");
    await expect(page.getByText(/immutable historical revision/)).toHaveCount(0);
  });
}

test("dataset drafts: refreshing during a save still opens the saved revision", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.goto(url + "/evaluations/cases/new");
  await page.getByRole("button", { name: "Edit case Checkout result" }).click();
  await name(page).fill("Reviewed");
  await page.getByRole("button", { name: "Update case draft" }).click();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${url}/api/evaluations/datasets/${dataset.datasetId}`, async route => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  await save(page).click();
  try {
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await dialog(page).getByRole("button", { name: "Leave anyway" }).click();
  } finally { release(); }
  await expect(revision(page)).toHaveValue("3");
  await expect(page.getByRole("button", { name: "Edit case Reviewed" })).toBeEnabled();
  expect(await unloadBlocked(page)).toBe(false);
});

test("dataset drafts: page controls follow the held revision after the list changes", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }], "Checkout");
  await page.goto(url + "/evaluations/cases/new");
  await name(page).fill("My unfinished case");
  await createEvaluationDataset(request, url, [{ kind: "json" }], "Newer dataset");
  await reconnect(page);

  const selector = page.getByRole("combobox", { name: "Dataset", exact: true });
  await selector.selectOption({ label: "Newer dataset" });
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(name(page)).toHaveValue("My unfinished case");
  await expect(selector).toHaveValue(dataset.datasetId);
  await page.evaluate(id => window.history.replaceState(window.history.state, "", `/evaluations/cases/new?datasetId=${id}&version=latest`), dataset.datasetId);
  await expect(page).toHaveURL(new RegExp(`datasetId=${dataset.datasetId}&version=latest`));
  await expect(dialog(page)).toHaveCount(0);
  await expect(name(page)).toHaveValue("My unfinished case");

  const update = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: {
    expectedVersion: dataset.version,
    cases: [{ name: "Other client", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "json" }] }],
  } });
  expect(update.status()).toBe(201);
  await reconnect(page);
  const latest = page.getByRole("button", { name: "Use latest revision", exact: true });
  await latest.click();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(name(page)).toHaveValue("My unfinished case");
  await latest.click();
  await dialog(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("button", { name: "Edit case Other client" })).toBeEnabled();
  await expect(revision(page)).toHaveValue("3");
  await expect(name(page)).toHaveValue("");
});

test("dataset drafts: an edit in the browser keeps the case key and the expected answer", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }]), [{ id, input, rules }] = dataset.cases;
  const extras = { key: "checkout-result", expectedAnswer: "The checkout was paid." };
  const saved = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: { expectedVersion: dataset.version, cases: [{ id, name: "Checkout result", input, rules, ...extras }] } });
  expect(saved.ok()).toBe(true);
  await page.goto(`${url}/evaluations?datasetId=${dataset.datasetId}&version=${dataset.version + 1}`);
  await page.getByRole("button", { name: "Edit case Checkout result" }).click();
  await name(page).fill("Renamed in the browser");
  await page.getByRole("button", { name: "Update case draft" }).click();
  await save(page).click();
  await expect(revision(page)).toHaveValue(String(dataset.version + 2));
  const { cases } = await (await request.get(`${url}/api/evaluations/datasets/${dataset.datasetId}`)).json();
  expect(cases).toHaveLength(1);
  expect(cases[0]).toMatchObject({ ...extras, id, name: "Renamed in the browser" });
});
