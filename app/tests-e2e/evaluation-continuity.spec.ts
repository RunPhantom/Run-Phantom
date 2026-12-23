import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";
import type { DatasetRevision } from "../../src/evaluations/protocol";

const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Evaluation workspaces", exact: true }).getByRole("link", { name, exact: true });
const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const connected = (page: Page) => expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
const unloadBlocked = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
/** The offset once its scroll event has been delivered, which takes a frame. */
const scrollTop = (page: Page) => page.locator("[data-workspace-route]").evaluate(element =>
  new Promise<number>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(element.scrollTop)))));

async function seed(page: Page, url: string, names = ["Checkout result"]) {
  const { request } = page.context();
  await seedEvaluationRuns(request, url);
  const initial = await createEvaluationDataset(request, url, [{ kind: "json" }], "Checkout quality");
  const saved = await request.put(`${url}/api/evaluations/datasets/${initial.datasetId}`, { data: { expectedVersion: initial.version,
    cases: names.map(name => ({ name, sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "jsonPath", path: "status", equals: "paid" }] })) } });
  expect(saved.ok()).toBe(true);
  return await saved.json() as DatasetRevision;
}

const caseRow = (page: Page, name: string) => page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("table").getByRole("button", { name, exact: true });

/** Opens a case from the results table and returns its review form. */
async function reviewForm(page: Page, row: string) {
  await caseRow(page, row).click();
  const form = page.getByRole("region", { name: "Human review", exact: true });
  await expect(form).toBeVisible();
  return { form, reviewCase: form.getByRole("combobox", { name: "Review case" }), note: form.getByRole("textbox", { name: "Review note" }) };
}

test("import text stays until it is imported, wherever the reader goes in between", async ({ page, request, runPhantom: { url } }) => {
  const revision = await seed(page, url);
  const portable = await (await request.get(`${url}/api/evaluations/datasets/${revision.datasetId}/export?version=${revision.version}`)).text();
  const json = page.getByRole("textbox", { name: "Dataset JSON" });
  await page.goto(`${url}/evaluations/datasets/import`);
  await connected(page);
  expect(await unloadBlocked(page)).toBe(false);
  await json.fill(portable);
  expect(await unloadBlocked(page)).toBe(true);
  await tab(page, "Experiments").click();
  await expect(title(page, "Experiments")).toBeVisible();
  expect(await unloadBlocked(page)).toBe(true);
  await page.goBack();
  await expect(json).toHaveValue(portable);

  await page.getByRole("navigation", { name: "Workspace breadcrumb" }).getByRole("link", { name: "Workspace" }).click({ force: true });
  await expect(page).toHaveURL(`${url}/`);
  await page.goBack();
  await expect(json).toHaveValue(portable);

  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  await expect.poll(async () => (await request.get(`${url}/api/evaluations/datasets`)).json()).toEqual([]);
  await tab(page, "Datasets").click();
  await expect(page.getByText(/^No datasets yet\./)).toBeVisible();
  await page.goBack();
  await expect(json).toHaveValue(portable);

  await page.getByRole("button", { name: "Import JSON" }).click();
  await expect(page.getByText(/^Portable dataset imported\./)).toBeVisible();
  expect(await unloadBlocked(page)).toBe(false);
  await page.goBack();
  await expect(json).toHaveValue("");
});

test("an unfinished review note survives a look at the evidence and warns before a reload", async ({ page, request, runPhantom: { url } }) => {
  const revision = await seed(page, url);
  const experiment = await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Declined");
  await page.goto(`${url}/evaluations/experiments/${experiment.id}`);
  await connected(page);
  const { form, reviewCase, note } = await reviewForm(page, "Failed Checkout result");
  await expect(reviewCase.locator("option:checked")).toHaveText("Checkout result");
  expect(await unloadBlocked(page)).toBe(false);
  await note.fill("The reason is missing.");
  expect(await unloadBlocked(page)).toBe(true);
  const step = page.getByRole("link", { name: "Open the response step" }).first();
  await step.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${EVALUATION_RUNS.rejected}`));
  expect(await unloadBlocked(page)).toBe(true);
  await page.goBack();
  await expect(note).toHaveValue("The reason is missing.");
  await form.getByRole("button", { name: "Save human review" }).click();
  await expect(form.getByRole("status")).toContainText("Human review saved for Checkout result");
  expect(await unloadBlocked(page)).toBe(false);

  await note.fill("Private customer detail");
  await step.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${EVALUATION_RUNS.rejected}`));
  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  await expect.poll(() => unloadBlocked(page)).toBe(false);
});

test("a clear missed while offline drops a review note that is out of sight", async ({ page, request, runPhantom: { url } }) => {
  let online = true;
  const sockets: Array<{ close(): Promise<void> }> = [];
  await page.routeWebSocket(/\/ws$/, socket => {
    if (!online) { void socket.close(); return; }
    socket.connectToServer();
    sockets.push(socket);
  });
  const experiment = await startEvaluation(request, url, await seed(page, url), EVALUATION_RUNS.rejected, "Declined");
  await page.goto(`${url}/evaluations/experiments/${experiment.id}`);
  await connected(page);
  const { reviewCase, note } = await reviewForm(page, "Failed Checkout result");
  await expect(reviewCase.locator("option:checked")).toHaveText("Checkout result");
  await note.fill("Private customer detail");
  await tab(page, "Live checks").click();
  await expect(title(page, "Live checks")).toBeVisible();
  online = false;
  await Promise.all(sockets.map(socket => socket.close()));
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "disconnected");
  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  expect(await unloadBlocked(page)).toBe(true);
  online = true;
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected", { timeout: 15_000 });
  await expect.poll(() => unloadBlocked(page)).toBe(false);
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a case page opens its own case and shows the result of saving it at ${viewport.width} px`, async ({ page, runPhantom: { url } }, info) => {
    const revision = await seed(page, url, Array.from({ length: 10 }, (_, index) => `Case ${index + 1}`));
    const seventh = revision.cases[6];
    await page.setViewportSize(viewport);
    await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${seventh.id}`);
    await expect(title(page, "Case 7")).toBeVisible();
    const name = page.getByRole("textbox", { name: "Case name", exact: true });
    const save = page.getByRole("button", { name: "Save new revision", exact: true });
    await expect(name).toHaveValue("Case 7");
    await expect(page.getByRole("heading", { name: "Edit case", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: /^(Edit|Remove) case / })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add case", exact: true })).toHaveCount(0);
    await expect(save).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`case-${viewport.width}.png`) });

    await name.fill("");
    await save.click();
    await expect(page.getByRole("alert")).toHaveText("Case name is required.");
    await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await name.fill("Discard me");
    await page.getByRole("button", { name: "Discard case edits" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Discard changes" }).click();
    await expect(name).toHaveValue("Case 7");
    expect(await unloadBlocked(page)).toBe(false);

    await name.fill("Case 7, second charge");
    expect(await unloadBlocked(page)).toBe(true);
    await save.click();
    await expect(page.getByText("Saved Checkout quality, revision 4.")).toBeInViewport({ ratio: 1 });
    await expect(title(page, "Case 7, second charge")).toBeVisible();
    await expect(name).toHaveValue("Case 7, second charge");
    await page.screenshot({ path: info.outputPath(`case-saved-${viewport.width}.png`) });
    const stored = await (await page.context().request.get(`${url}/api/evaluations/datasets/${revision.datasetId}?version=4`)).json() as DatasetRevision;
    expect(stored.cases.map(item => item.name)).toEqual(revision.cases.map(item => item.id === seventh.id ? "Case 7, second charge" : item.name));
    expect(stored.cases[6]).toMatchObject({ id: seventh.id, sourceRunId: seventh.sourceRunId, rules: seventh.rules });
  });

  test(`saving from the dataset editor keeps its messages in view at ${viewport.width} px`, async ({ page, runPhantom: { url } }) => {
    const revision = await seed(page, url, Array.from({ length: 10 }, (_, index) => `Case ${index + 1}`));
    await page.setViewportSize(viewport);
    for (const [path, version] of [[`cases/new?runId=${EVALUATION_RUNS.repaired}&datasetId=${revision.datasetId}&version=latest`, 4], [`datasets/${revision.datasetId}`, 5]] as const) {
      await page.goto(`${url}/evaluations/${path}`);
      const name = page.getByRole("textbox", { name: "Case name", exact: true });
      if (!path.includes("runId")) await page.getByRole("combobox", { name: "Source run", exact: true }).selectOption(EVALUATION_RUNS.repaired);
      await expect(page.getByRole("region", { name: "Source snapshot" })).toBeVisible();
      await page.getByRole("button", { name: "Add case", exact: true }).click();
      await expect(page.getByRole("alert")).toHaveText("Case name is required.");
      await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
      await name.fill(`Added in ${version}`);
      await page.getByRole("button", { name: "Add case", exact: true }).click();
      await expect(page.getByText("Case added. Save a new revision to use it in an experiment.")).toBeInViewport({ ratio: 1 });
      const save = page.getByRole("button", { name: "Save new revision" });
      await page.route(`${url}/api/evaluations/datasets/${revision.datasetId}`, route => route.request().method() === "PUT"
        ? route.fulfill({ status: 503, json: { error: "Run Phantom is restarting" } }) : route.continue());
      await save.click();
      await expect(page.getByRole("alert")).toHaveText("Run Phantom is restarting");
      await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
      await page.unroute(`${url}/api/evaluations/datasets/${revision.datasetId}`);
      await save.click();
      await expect(page.getByRole("region", { name: "Selected dataset", exact: true })).toBeFocused();
      await expect(page.getByText(`Saved Checkout quality, revision ${version}.`)).toBeInViewport({ ratio: 1 });
    }
  });
}

test("Back returns to the same place in a list, and a new page starts at its top", async ({ page, request, runPhantom: { url } }) => {
  const revision = await seed(page, url);
  const experiment = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Approved");
  await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Declined");
  await page.setViewportSize({ width: 1440, height: 420 });
  await page.goto(`${url}/evaluations/experiments`);
  const open = page.getByRole("button", { name: "Open experiment Approved" });
  await expect(open).toBeVisible();
  await page.locator("[data-workspace-route]").evaluate(element => { element.scrollTop = 230; });
  await expect.poll(() => scrollTop(page)).toBe(230);
  // A real click would let Playwright scroll the row first.
  await open.evaluate((button: HTMLElement) => button.click());
  await expect(title(page, "Experiment results")).toBeVisible();
  expect(await scrollTop(page)).toBe(0);
  await caseRow(page, "Passed Checkout result").click();
  await expect(page.getByRole("region", { name: "Human review" })).toBeVisible();
  // On a wide screen the case scrolls in its own panel, so a reader's place is the offset of the page and of the panel.
  const article = page.getByRole("article", { name: /^Checkout result/ });
  const place = async () => ({ page: await scrollTop(page), panel: await article.evaluate(element => element.scrollTop) });
  const run = article.getByRole("link", { name: "Open run" });
  await expect(article.getByRole("heading", { name: "Checkout result", exact: true })).toBeFocused();
  await run.scrollIntoViewIfNeeded();
  const reading = await place();
  expect(reading.panel).toBeGreaterThan(0);
  await run.evaluate((link: HTMLElement) => link.click());
  await expect(page).toHaveURL(/\/runs\//);
  await page.goBack();
  await expect(article).toBeVisible();
  await expect.poll(place).toEqual(reading);
  await page.goBack();
  await expect(article).toHaveCount(0);
  await page.goBack();
  await expect(open).toBeVisible();
  await expect.poll(() => scrollTop(page)).toBe(230);

  // A link that names a case moves to it once. Back returns to where the reader was instead.
  await page.goto(`${url}/evaluations/experiments/${experiment.id}?case=${revision.cases[0].id}`);
  await expect(article.getByRole("heading", { name: "Checkout result", exact: true })).toBeFocused();
  const review = page.getByRole("region", { name: "Human review" });
  await review.scrollIntoViewIfNeeded();
  await page.locator("[data-workspace-route]").evaluate(element => { element.scrollTop = element.scrollHeight; });
  const end = await scrollTop(page);
  await tab(page, "Reports").evaluate((link: HTMLElement) => link.click());
  await expect(title(page, "External reports")).toBeVisible();
  await page.goBack();
  await expect(review).toBeInViewport();
  await page.waitForTimeout(300);
  expect(await scrollTop(page)).toBe(end);
});

test("a missing dataset says so once and its picker is readable", async ({ page, runPhantom: { url } }) => {
  await seed(page, url);
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of ["missing", "missing/cases/missing"]) {
      await page.goto(`${url}/evaluations/datasets/${path}`);
      await expect(page.getByRole("alert")).toHaveCount(1);
      await expect(page.getByRole("alert").getByRole("link", { name: "See all datasets" })).toBeVisible();
      await expect(page.getByText(/deleted or never existed|was deleted/)).toHaveCount(1);
      const heights = await page.getByRole("alert").locator("a, button").evaluateAll(items => items.map(item => item.getBoundingClientRect().height));
      expect(new Set(heights).size, "alert buttons share a height").toBe(1);
    }
    await page.goto(`${url}/evaluations/datasets/missing`);
    for (const name of ["Dataset", "Revision"]) {
      const spare = await page.getByRole("combobox", { name, exact: true }).evaluate((select: HTMLSelectElement) => {
        const style = getComputedStyle(select), context = document.createElement("canvas").getContext("2d")!;
        context.font = style.font;
        return select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - context.measureText(select.selectedOptions[0].text).width;
      });
      expect(spare, `${name} at ${width} px`).toBeGreaterThanOrEqual(0);
    }
  }
});

test("the focus ring of a linked case stays clear of its text", async ({ page, request, runPhantom: { url } }) => {
  const revision = await seed(page, url);
  const experiment = await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Declined");
  await page.goto(`${url}/evaluations/experiments/${experiment.id}?case=${revision.cases[0].id}`);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const article = page.getByRole("article", { name: /^Checkout result/ });
    const heading = article.getByRole("heading", { name: "Checkout result", exact: true });
    await expect(heading).toBeFocused();
    await page.keyboard.press("Shift");
    const ring = await heading.evaluate(element => {
      const style = getComputedStyle(element), box = element.getBoundingClientRect(), offset = parseFloat(style.outlineOffset);
      const panel = element.closest("article")!.getBoundingClientRect(), range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      return { style: style.outlineStyle, left: text.left - (box.left - offset), bottom: box.bottom + offset - text.bottom, inside: box.left - offset - parseFloat(style.outlineWidth) - panel.left };
    });
    expect(ring.style).toBe("solid");
    expect(ring.left).toBeGreaterThanOrEqual(3);
    expect(ring.bottom).toBeGreaterThanOrEqual(3);
    expect(ring.inside).toBeGreaterThanOrEqual(0);
  }
});

test("an unfinished report roster or summary asks before it is left behind", async ({ page, runPhantom: { url } }) => {
  await seed(page, url);
  await page.goto(`${url}/evaluations/reports?anchorKind=run&anchorId=${EVALUATION_RUNS.baseline}`);
  await connected(page);
  await page.getByText("Declare an expected roster").click();
  const shard = page.getByRole("textbox", { name: "Expected shard 1" });
  await expect(shard).toBeEnabled();
  expect(await unloadBlocked(page)).toBe(false);
  await shard.fill("checkout-linux");
  await expect.poll(() => unloadBlocked(page)).toBe(true);
  await tab(page, "Datasets").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await expect(shard).toHaveValue("checkout-linux");
  await page.getByRole("button", { name: "Save expected roster" }).click();
  await expect(page.getByText(/^Revision 1 · /)).toBeVisible();
  await expect.poll(() => unloadBlocked(page)).toBe(false);

  await page.getByLabel("Report files", { exact: true }).setInputFiles({ name: "unit.xml", mimeType: "application/xml", buffer: Buffer.from('<testsuite tests="1"><testcase name="pays"/></testsuite>') });
  await page.getByRole("button", { name: "Import reports", exact: true }).click();
  await page.getByRole("checkbox", { name: "Enable completion observer on this browser" }).check();
  const summary = page.getByRole("textbox", { name: /^Completion summary/ });
  await summary.fill("Checkout tests pass.");
  await tab(page, "Datasets").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await expect(summary).toHaveValue("Checkout tests pass.");
  await page.getByRole("button", { name: "Inspect and retain observation" }).click();
  await expect(page.getByRole("region", { name: "Retained completion observation" })).toBeVisible();
  await expect.poll(() => unloadBlocked(page)).toBe(false);
  await summary.fill("Another draft");
  await tab(page, "Datasets").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
  await expect(title(page, "Datasets")).toBeVisible();
});

test("a finished save moves focus to the dataset, unless the reader has moved on meanwhile", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const { datasetId, version } = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  let release = () => {};
  await page.route(target => target.pathname === `/api/evaluations/datasets/${datasetId}`, async route => {
    if (route.request().method() === "PUT") await new Promise<void>(resolve => { release = resolve; });
    await route.continue();
  });
  const dataset = page.getByRole("region", { name: "Selected dataset", exact: true }), remove = page.locator("summary", { hasText: "Delete this dataset" });
  const save = async (name: string) => {
    await page.getByRole("button", { name: /^Edit case / }).click();
    await page.getByRole("textbox", { name: "Case name", exact: true }).fill(name);
    await page.getByRole("button", { name: "Update case draft" }).click();
    const sent = page.waitForRequest(request => request.method() === "PUT");
    await page.getByRole("button", { name: "Save new revision" }).press("Enter");
    await sent;
  };
  await page.goto(`${url}/evaluations/datasets/${datasetId}`);

  await save("First name");
  release();
  await expect(page.getByText(`Revision ${version + 1} · Latest`)).toBeVisible();
  await expect(dataset).toBeFocused();

  await save("Second name");
  await page.keyboard.press("Tab");
  await expect(remove).toBeFocused();
  release();
  await expect(page.getByText(`Revision ${version + 2} · Latest`)).toBeVisible();
  await page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
  await expect(remove).toBeFocused();
  await expect(remove).toBeInViewport();

  await page.goto(`${url}/evaluations/cases/new?datasetId=${datasetId}`);
  await save("Third name");
  await page.getByRole("button", { name: "New dataset", exact: true }).click();
  const name = page.getByRole("dialog").getByRole("textbox", { name: "Dataset name", exact: true });
  await name.fill("Check");
  release();
  await expect(page.getByText(`Revision ${version + 3} · Latest`)).toBeAttached();
  await page.evaluate(() => new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
  await page.keyboard.type("out");
  await expect(name).toHaveValue("Checkout");
});
