import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";
import { FIXTURE_PRIMARY_RUN_ID, FIXTURE_SAVED_SIBLING_RUN_ID, saveRunPhantomRun, seedRunPhantomFixtures } from "./helpers";

const MISSING_ID = "saved-run-no-longer-local";

async function seedSaved(url: string, request: import("@playwright/test").APIRequestContext) {
  await seedRunPhantomFixtures(url);
  await saveRunPhantomRun(url, FIXTURE_PRIMARY_RUN_ID);
  await saveRunPhantomRun(url, FIXTURE_SAVED_SIBLING_RUN_ID);
  expect((await request.put(`${url}/api/saved-runs/events/${MISSING_ID}`, { data: {
    event_name: "deleted_agent", timestamp: new Date().toISOString(), user_input: "A run that was deleted after saving", summary: "Deleted run summary.",
    folder: "Archive", properties: { summary_source: "provider" },
  } })).ok()).toBe(true);
}

test("saved runs: a full-width table shows status, model and cost, filters by status and opens a run", async ({ page, request, runPhantom }) => {
  await seedSaved(runPhantom.url, request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${runPhantom.url}/saved`);
  await expect(page.getByRole("heading", { name: "Saved runs", exact: true })).toBeVisible();
  const table = page.getByRole("table", { name: "Saved runs", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.getByRole("columnheader")).toHaveText(["", "Status", "Run", "Model", "Cost", "Note", "Folder", "Saved"]);
  const missing = table.locator(`tr[data-saved-id="${MISSING_ID}"]`);
  await expect(missing).toContainText("No longer in Runs");
  await expect(missing).toContainText("Deleted run summary.");
  await expect(missing).toContainText("Archive");
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_PRIMARY_RUN_ID}"] [data-saved-status]`)).toHaveCount(1);
  const summary = page.locator("p", { hasText: "no longer in Runs" });
  await expect(summary).toContainText("3 saved runs");
  await expect(summary).toContainText("1 no longer in Runs");

  await page.getByRole("button", { name: "Open filters" }).click();
  await page.getByRole("combobox", { name: "Filter by status" }).selectOption("missing");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Clear status filter" })).toBeVisible();
  await page.getByRole("button", { name: "Clear status filter" }).click();
  await expect(table.locator("tbody tr")).toHaveCount(3);

  await table.locator(`tr[data-saved-id="${FIXTURE_PRIMARY_RUN_ID}"]`).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/saved/${FIXTURE_PRIMARY_RUN_ID}$`));
  await expect(page.getByRole("region", { name: "Saved run summary", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "All saved runs", exact: true }).click();
  await expect(page).toHaveURL(new RegExp("/saved$"));
  await expect(table).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
});

test("saved runs: bulk export bundles traces and bulk removal asks first and keeps the runs", async ({ page, request, runPhantom }, testInfo) => {
  await seedSaved(runPhantom.url, request);
  await page.goto(`${runPhantom.url}/saved`);
  const table = page.getByRole("table", { name: "Saved runs", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await table.getByRole("checkbox", { name: "Select all shown saved runs" }).check();
  const bar = page.getByRole("region", { name: "Selected saved runs", exact: true });
  await expect(bar).toContainText("3 saved runs selected");

  const downloading = page.waitForEvent("download");
  await bar.getByRole("button", { name: "Export JSON", exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^runphantom-saved-runs-[\d-]+\.json$/);
  const file = testInfo.outputPath("saved.json");
  await download.saveAs(file);
  const bundle = JSON.parse(readFileSync(file, "utf8")) as { format: string; savedRuns: Array<{ saved: { id: string }; traceSource: string; trace: { format?: string } | null }> };
  expect(bundle.format).toBe("runphantom-saved-runs/v1");
  const byId = new Map(bundle.savedRuns.map(entry => [entry.saved.id, entry]));
  expect(byId.get(FIXTURE_PRIMARY_RUN_ID)).toMatchObject({ traceSource: "local", trace: { format: expect.stringMatching(/^runphantom-trace\//) } });
  expect(byId.get(MISSING_ID)).toMatchObject({ traceSource: "unavailable", trace: null });
  await expect(page.getByRole("status").filter({ hasText: "Exported 3 saved runs; 1 run had no trace left to include" })).toBeAttached();

  await table.locator(`tr[data-saved-id="${MISSING_ID}"]`).getByRole("checkbox").uncheck();
  await bar.getByRole("button", { name: "Remove from Saved", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Remove 2 saved runs?", exact: true });
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Remove 2 saved runs", exact: true }).click();
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(page.getByRole("textbox", { name: "Search saved runs" })).toBeFocused();
  await expect.poll(async () => (await (await request.get(`${runPhantom.url}/api/saved-runs`)).json()).events.map((event: { id: string }) => event.id)).toEqual([MISSING_ID]);
  expect((await request.get(`${runPhantom.url}/api/runs/detail/${FIXTURE_PRIMARY_RUN_ID}`)).ok()).toBe(true);
});

test("saved runs: status stays unknown until the run list loads instead of calling runs deleted", async ({ page, request, runPhantom }) => {
  await seedSaved(runPhantom.url, request);
  await page.setViewportSize({ width: 1440, height: 900 });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/runs$/, async route => { await held; await route.continue(); });
  await page.goto(`${runPhantom.url}/saved`);
  const table = page.getByRole("table", { name: "Saved runs", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await expect(table.locator('[data-saved-status="unknown"]')).toHaveCount(3);
  await expect(page.getByText("No longer in Runs", { exact: true })).toHaveCount(0);
  await expect(page.locator("p", { hasText: "3 saved runs" })).not.toContainText("no longer in Runs");
  await page.getByRole("button", { name: "Open filters" }).click();
  await expect(page.getByRole("combobox", { name: "Filter by status" })).toBeDisabled();
  await page.getByRole("button", { name: "Open filters" }).click();
  release();
  await expect(table.locator(`tr[data-saved-id="${MISSING_ID}"]`)).toContainText("No longer in Runs");
  await expect(table.locator('[data-saved-status="unknown"]')).toHaveCount(0);
});

test("saved runs: a failed removal keeps the dialog open and bulk move files the selection", async ({ page, request, runPhantom }) => {
  await seedSaved(runPhantom.url, request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${runPhantom.url}/saved`);
  const table = page.getByRole("table", { name: "Saved runs", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await table.locator(`tr[data-saved-id="${FIXTURE_PRIMARY_RUN_ID}"]`).getByRole("checkbox").check();
  await table.locator(`tr[data-saved-id="${FIXTURE_SAVED_SIBLING_RUN_ID}"]`).getByRole("checkbox").check();
  const bar = page.getByRole("region", { name: "Selected saved runs", exact: true });

  await bar.getByRole("button", { name: "Move to folder", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Move saved run to folder" });
  await popover.getByRole("button", { name: "New folder…" }).click();
  await popover.getByRole("textbox", { name: "New folder name" }).fill("Regressions");
  await popover.getByRole("button", { name: "Move", exact: true }).click();
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_PRIMARY_RUN_ID}"]`)).toContainText("Regressions");
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_SAVED_SIBLING_RUN_ID}"]`)).toContainText("Regressions");
  await expect.poll(async () => ((await (await request.get(`${runPhantom.url}/api/saved-runs`)).json()).events as Array<{ id: string; folder?: string | null }>)
    .filter(event => event.folder === "Regressions").map(event => event.id).sort()).toEqual([FIXTURE_PRIMARY_RUN_ID, FIXTURE_SAVED_SIBLING_RUN_ID].sort());

  await page.route(new RegExp(`/api/saved-runs/events/${FIXTURE_SAVED_SIBLING_RUN_ID}$`), route =>
    route.request().method() === "DELETE" ? route.fulfill({ status: 500, json: { error: "disk full" } }) : route.continue());
  await bar.getByRole("button", { name: "Remove from Saved", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Remove 2 saved runs?", exact: true });
  await dialog.getByRole("button", { name: "Remove 2 saved runs", exact: true }).click();
  const stillOpen = page.getByRole("alertdialog", { name: "Remove 1 saved run?", exact: true });
  await expect(stillOpen.getByRole("alert")).toHaveText("1 of 2 saved runs could not be removed. They are still saved; try again.");
  await stillOpen.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_SAVED_SIBLING_RUN_ID}"]`)).toHaveCount(1);
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_PRIMARY_RUN_ID}"]`)).toHaveCount(0);
  await expect(bar).toContainText("1 saved run selected");
});

test("saved runs: the empty page teaches how to save and links to Runs", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${runPhantom.url}/saved`);
  await expect(page.getByRole("heading", { name: "Keep the runs worth coming back to.", exact: true })).toBeVisible();
  for (const step of ["Open a run", "Choose Save", "Come back here"]) await expect(page.getByText(step, { exact: true })).toBeVisible();
  await expect(page.getByRole("table", { name: "Saved runs" })).toHaveCount(0);
  await page.getByRole("link", { name: /^(Open|Go to) Runs$/ }).click();
  await expect(page).toHaveURL(/\/runs$/);
});

test("saved runs: a failed first load says so, asks once, and Retry shows the list", async ({ page, request, runPhantom }, testInfo) => {
  await seedSaved(runPhantom.url, request);
  let mode: "hold" | "fail" | "real" = "hold", reads = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/saved-runs$/, async route => {
    reads++;
    if (mode === "hold") await held;
    if (mode === "real") await route.continue();
    else await route.fulfill({ status: 500, json: { error: "disk full" } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${runPhantom.url}/saved`);
  const empty = page.getByText(/Keep the runs worth coming back to|No saved runs/);
  await expect(page.getByRole("status").filter({ hasText: "Loading saved runs…" })).toBeVisible();
  await expect(empty).toHaveCount(0);
  mode = "fail";
  release();
  const panel = page.getByRole("alert").filter({ hasText: "Saved runs did not load." });
  await expect(panel).toContainText("The list could not be read: disk full. Nothing was removed.");
  const retry = panel.getByRole("button", { name: "Retry", exact: true });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(retry).toBeInViewport({ ratio: 1 });
    await expect(empty).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`saved-load-error-${width}.png`), animations: "disabled" });
  }
  expect(reads).toBe(1);
  await page.goto(`${runPhantom.url}/saved/${FIXTURE_PRIMARY_RUN_ID}`);
  await expect(panel).toBeVisible();
  await expect(page.getByText("Trace not found", { exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "All saved runs", exact: true }).click();
  // The table view has a Retry button of its own. Focus set before it is shown would go to the one that is about to leave.
  await expect(page.getByRole("link", { name: "All saved runs", exact: true })).toHaveCount(0);
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(retry).toBeFocused();
  await expect.poll(() => reads).toBe(3);
  mode = "real";
  await page.keyboard.press("Enter");
  await expect(page.getByRole("table", { name: "Saved runs", exact: true }).locator("tbody tr")).toHaveCount(3);
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Search saved runs" })).toBeFocused();
});

for (const failure of ["HTTP 500", "dropped connection"] as const) {
  test(`saved runs: refused changes (${failure}) are undone on screen with one message`, async ({ page, request, runPhantom }, testInfo) => {
    await seedSaved(runPhantom.url, request);
    expect((await request.delete(`${runPhantom.url}/api/saved-runs/events/${FIXTURE_PRIMARY_RUN_ID}`)).ok()).toBe(true);
    const reason = failure === "HTTP 500" ? "disk full" : "the local service could not be reached";
    let failing = false;
    await page.route(/\/api\/saved-runs(\/|$)/, route => !failing || (failure === "HTTP 500" && route.request().method() === "GET") ? route.continue()
      : failure === "HTTP 500" ? route.fulfill({ status: 500, json: { error: "disk full" } }) : route.abort("connectionreset"));
    const alert = page.locator("[data-saved-runs-alert]");
    await page.setViewportSize({ width: 1440, height: 900 });
    const listed = page.waitForResponse(response => response.url().endsWith("/api/saved-runs"));
    await page.goto(`${runPhantom.url}/runs/${FIXTURE_PRIMARY_RUN_ID}`);
    await (await listed).finished();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    failing = true;
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(alert).toHaveText(`The run could not be saved: ${reason}.`);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Saved", exact: true })).toHaveCount(0);

    // The folder menu is still open on a run that is not saved; a choice there must save it, not be ignored.
    const menu = page.getByRole("dialog", { name: "Save run to folder", exact: true });
    await expect(menu.getByRole("button", { name: "Remove from saved" })).toHaveCount(0);
    failing = false;
    await menu.getByRole("button", { name: "Archive", exact: true }).click();
    await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
    await expect(alert).toHaveCount(0);
    await expect.poll(async () => (await (await request.get(`${runPhantom.url}/api/saved-runs/events/${FIXTURE_PRIMARY_RUN_ID}`)).json()).event?.folder).toBe("Archive");

    await page.getByRole("link", { name: /^Saved/ }).click();
    const table = page.getByRole("table", { name: "Saved runs", exact: true });
    await expect(table.locator("tbody tr")).toHaveCount(3);
    failing = true;
    await page.getByTestId("folder-pills").getByRole("button", { name: "Archive", exact: true }).click();
    await page.getByRole("button", { name: "Delete folder Archive", exact: true }).click();
    await page.getByRole("button", { name: "Confirm delete folder Archive", exact: true }).click();
    await expect(alert).toHaveText(`The folder “Archive” could not be deleted: ${reason}.`);
    await expect(table.locator(`tr[data-saved-id="${MISSING_ID}"]`)).toContainText("Archive");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(alert.getByRole("button", { name: "Dismiss", exact: true })).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`saved-change-error-${width}.png`), animations: "disabled" });
    }
    await alert.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(alert).toHaveCount(0);
  });
}

test("saved runs: a refused update of a stale note copy is not sent again without end", async ({ page, request, runPhantom }) => {
  await seedSaved(runPhantom.url, request);
  const url = `${runPhantom.url}/api/saved-runs/events/${FIXTURE_PRIMARY_RUN_ID}`;
  expect((await request.patch(url, { data: { properties: { annotation_preview: { id: "deleted-note", kind: "note", note: "Gone", source: "user", span_id: null, created_at: 1 } } } })).ok()).toBe(true);
  let updates = 0;
  await page.route(url, route => {
    if (route.request().method() !== "PATCH") return route.continue();
    updates++;
    return route.fulfill({ status: 500, json: { error: "disk full" } });
  });
  await page.goto(`${runPhantom.url}/runs/${FIXTURE_PRIMARY_RUN_ID}`);
  await expect.poll(() => updates).toBe(1);
  await page.waitForLoadState("networkidle");
  expect(updates).toBe(1);
});

test("saved runs: a bulk move redraws a fixed number of times and sends a few requests at once", async ({ page, request, runPhantom }) => {
  const ids = Array.from({ length: 40 }, (_, index) => `bulk-${index}`);
  for (const id of ids) expect((await request.put(`${runPhantom.url}/api/saved-runs/events/${id}`, { data: { event_name: id, timestamp: new Date().toISOString() } })).ok()).toBe(true);
  await page.addInitScript(() => {
    const counted = window as unknown as { redraws: number };
    counted.redraws = 0;
    window.addEventListener("runphantom:saved-runs:updated", () => { counted.redraws++; });
  });
  const patches: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/saved-runs\/events\/bulk-/, async route => { patches.push(route.request().url()); await held; await route.continue(); });
  await page.goto(`${runPhantom.url}/saved`);
  const table = page.getByRole("table", { name: "Saved runs", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(40);
  await table.getByRole("checkbox", { name: "Select all shown saved runs" }).check();
  await page.getByRole("button", { name: "Move to folder", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Move saved run to folder" });
  await popover.getByRole("button", { name: "New folder…" }).click();
  await popover.getByRole("textbox", { name: "New folder name" }).fill("Bulk");
  await page.evaluate(() => { (window as unknown as { redraws: number }).redraws = 0; });
  await popover.getByRole("button", { name: "Move", exact: true }).click();
  await expect.poll(() => patches.length).toBe(6);
  await expect(table.locator("tbody tr", { hasText: "Bulk" })).toHaveCount(40);
  release();
  await expect(page.getByRole("status").filter({ hasText: "Moved 40 saved runs to Bulk" })).toBeAttached();
  await expect.poll(async () => ((await (await request.get(`${runPhantom.url}/api/saved-runs`)).json()).events as Array<{ folder?: string }>).filter(event => event.folder === "Bulk").length).toBe(40);
  await page.waitForLoadState("networkidle");
  // Shown, settled, reloaded.
  expect(await page.evaluate(() => (window as unknown as { redraws: number }).redraws)).toBe(3);
});

test("saved runs: a change that is never answered is reported and does not hold the next one", async ({ page, request, runPhantom }) => {
  await seedSaved(runPhantom.url, request);
  await page.route(new RegExp(`/api/saved-runs/events/${FIXTURE_PRIMARY_RUN_ID}$`), route => route.request().method() === "PATCH" ? undefined : route.continue());
  await page.clock.install();
  await page.goto(`${runPhantom.url}/saved`);
  const table = page.getByRole("table", { name: "Saved runs", exact: true });
  await expect(table.locator("tbody tr")).toHaveCount(3);
  const move = async (id: string) => {
    const checkbox = table.locator(`tr[data-saved-id="${id}"]`).getByRole("checkbox");
    await checkbox.check();
    await page.getByRole("button", { name: "Move to folder", exact: true }).click();
    await page.getByRole("dialog", { name: "Move saved run to folder" }).getByRole("button", { name: "Archive", exact: true }).click();
    await expect(table.locator(`tr[data-saved-id="${id}"]`)).toContainText("Archive");
    await checkbox.uncheck();
  };
  await move(FIXTURE_PRIMARY_RUN_ID);
  await move(FIXTURE_SAVED_SIBLING_RUN_ID);
  await page.clock.fastForward(11_000);
  await expect(page.locator("[data-saved-runs-alert]")).toHaveText("The run could not be moved: the local service did not answer within 10 seconds. Check the list before trying again.");
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_PRIMARY_RUN_ID}"]`)).not.toContainText("Archive");
  await expect.poll(async () => (await (await request.get(`${runPhantom.url}/api/saved-runs/events/${FIXTURE_SAVED_SIBLING_RUN_ID}`)).json()).event?.folder).toBe("Archive");
  await expect(table.locator(`tr[data-saved-id="${FIXTURE_SAVED_SIBLING_RUN_ID}"]`)).toContainText("Archive");
});

for (const action of ["Save", "a note"] as const) {
  test(`saved runs: ${action} never replaces a stored entry while the saved list is unknown`, async ({ page, request, runPhantom }) => {
    await seedSaved(runPhantom.url, request);
    const url = `${runPhantom.url}/api/saved-runs/events/${FIXTURE_PRIMARY_RUN_ID}`;
    const kept = { summary: "Provider summary worth keeping.", folder: "Archive", properties: { summary_source: "provider", local_summary: "Recorded steps." } };
    expect((await request.patch(url, { data: kept })).ok()).toBe(true);
    const stored = async () => (await (await request.get(url)).json()).event as Record<string, unknown>;
    const before = await stored();
    expect(before).toMatchObject(kept);
    let failing = true, reads = 0;
    await page.route(/\/api\/saved-runs$/, route => ++reads && failing ? route.fulfill({ status: 500, json: { error: "disk full" } }) : route.continue());
    const act = async (note: string) => {
      if (action === "Save") return page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Annotate", exact: true }).click();
      const composer = page.getByRole("dialog", { name: "Annotate run", exact: true });
      await composer.getByRole("textbox", { name: "Annotation note", exact: true }).fill(note);
      await composer.getByRole("button", { name: "Add annotation", exact: true }).click();
      await expect(page.locator('[aria-label="Run annotations"]')).toContainText(note);
    };

    await page.goto(`${runPhantom.url}/runs/${FIXTURE_PRIMARY_RUN_ID}`);
    await act("Written while the list was down");
    await expect(page.locator("[data-saved-runs-alert]")).toHaveText(action === "Save" ? "The run could not be saved: disk full."
      : "The note is on the run, but Saved could not be updated: disk full.");
    await page.waitForLoadState("networkidle");
    expect(await stored()).toEqual(before);
    if (action === "a note") {
      const notes = await (await request.get(`${runPhantom.url}/api/annotations?run_id=${FIXTURE_PRIMARY_RUN_ID}`)).json();
      expect(JSON.stringify(notes)).toContain("Written while the list was down");
    }

    failing = false;
    reads = 0;
    await page.keyboard.press("Escape");
    await act("Written after it came back");
    await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
    await expect(page.locator("[data-saved-runs-alert]")).toHaveCount(0);
    // The button changes at once; the second read is the reload that follows the finished save.
    await expect.poll(() => reads).toBe(2);
    if (action === "Save") expect(await stored()).toEqual(before);
    else expect(await stored()).toMatchObject({ ...kept, properties: { ...kept.properties, annotation_preview: { note: "Written after it came back" } } });
  });
}
