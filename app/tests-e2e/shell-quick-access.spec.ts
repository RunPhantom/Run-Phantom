import { expect, test } from "./fixtures";
import { clearRunPhantom, FIXTURE_PRIMARY_RUN_ID, seedRunPhantomFixtures } from "./helpers";
import { seedEvaluationRuns } from "./evaluation-fixture";

test("the palette opens without an all-runs read and reuses saved view filters and live counts", async ({ page, request, runPhantom }) => {
  const fullReads: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/runs" && !url.searchParams.has("limit") && !url.searchParams.has("ids")) fullReads.push(url.search);
  });
  await seedRunPhantomFixtures(runPhantom.url);
  const saved = await request.post(runPhantom.url + "/api/saved-views", { data: {
    name: "Recovered checkouts", filters: { status: ["completed_with_errors"], sort: "duration" }, columns: null,
  } });
  expect(saved.ok()).toBe(true);
  const { view } = await saved.json();
  await page.goto(runPhantom.url);
  await expect(page.getByRole("link", { name: "Recovered checkouts" })).toBeVisible();
  await page.locator("[data-command-palette-trigger]").click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const scope = palette.getByRole("group", { name: "Filter commands" });
  const input = palette.getByRole("combobox");
  await scope.getByRole("button", { name: "Pages" }).click();
  await expect(input).toBeFocused();
  await input.fill("recovered");
  await expect(palette.getByText("No pages match.")).toBeVisible();
  await expect(palette.getByRole("option")).toHaveCount(0);
  await scope.getByRole("button", { name: "Runs", exact: true }).click();
  await expect(input).toHaveValue("recovered");
  const match = palette.getByRole("option", { name: /Recovered checkouts/ });
  await expect(match).toHaveAttribute("aria-selected", "true");
  await expect(match).toContainText("1 run");
  await input.press("Enter");
  await expect(page).toHaveURL(runPhantom.url + "/runs?status=completed_with_errors&sort=duration&view=" + view.id);
  await expect(page.getByRole("grid", { name: "Runs" }).locator("[data-run-id]")).toHaveCount(1);
  expect(fullReads).toEqual([]);
});

test("a run outside the recent page loads only when the query includes runs", async ({ page, request, runPhantom }) => {
  await seedRunPhantomFixtures(runPhantom.url);
  await seedEvaluationRuns(request, runPhantom.url);
  let reads = 0;
  page.on("request", req => { if (req.url() === runPhantom.url + "/api/runs") reads++; });
  await page.goto(runPhantom.url);
  await page.locator("[data-command-palette-trigger]").click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette.getByRole("group", { name: "Recent runs" }).getByRole("option")).toHaveCount(8);
  await palette.getByRole("button", { name: "Pages" }).click();
  const input = palette.getByRole("combobox");
  await input.fill(FIXTURE_PRIMARY_RUN_ID);
  await expect(palette.getByText("No pages match.")).toBeVisible();
  expect(reads).toBe(0);
  await palette.getByRole("button", { name: "Runs", exact: true }).click();
  const older = palette.getByRole("group", { name: "Runs", exact: true }).getByRole("option");
  await expect(older).toHaveAttribute("aria-selected", "true");
  expect(reads).toBe(1);
  await input.press("Enter");
  await expect(page).toHaveURL(runPhantom.url + "/runs/" + FIXTURE_PRIMARY_RUN_ID);
});

test("the page filter reaches reports and finding comparisons from the workspace", async ({ page, runPhantom }) => {
  await page.goto(runPhantom.url);
  for (const [query, title, path] of [["evidence", "External reports", "/evaluations/reports"], ["baseline", "Compare findings", "/evaluations/reports/findings"]] as const) {
    await page.locator("[data-command-palette-trigger]").click();
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByRole("button", { name: "Pages" }).click();
    await palette.getByRole("combobox").fill(query);
    await palette.getByRole("option", { name: title, exact: true }).click();
    await expect(page).toHaveURL(runPhantom.url + path);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  }
});

test("trace actions follow the current run without creating or dispatching anything", async ({ page, runPhantom }) => {
  await seedRunPhantomFixtures(runPhantom.url);
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() !== "GET" && req.url().includes("/api/evaluations/")) writes.push(req.url());
  });
  await page.goto(runPhantom.url + "/runs/" + FIXTURE_PRIMARY_RUN_ID);
  await expect(page.getByRole("tab", { name: "Span Tree" })).toBeVisible();
  const trigger = page.locator("[data-command-palette-trigger]");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await trigger.click();
  await palette.getByRole("button", { name: "Actions" }).click();
  await expect(palette.getByRole("group", { name: "Current run" })).toBeVisible();
  await palette.getByRole("combobox").fill("evaluate");
  await palette.getByRole("combobox").press("Enter");
  await expect(page).toHaveURL(runPhantom.url + "/evaluations/cases/new?runId=" + FIXTURE_PRIMARY_RUN_ID);
  await expect(page.getByRole("region", { name: "From the run", exact: true })).toBeVisible();
  await trigger.click();
  await expect(palette.getByRole("group", { name: "Current run" })).toHaveCount(0);
  await palette.getByRole("button", { name: "Runs", exact: true }).click();
  await palette.getByRole("option", { name: "Runs with errors", exact: true }).click();
  await expect(page).toHaveURL(runPhantom.url + "/runs?status=failed%2Ccompleted_with_errors");
  await expect(page.getByRole("grid", { name: "Runs" }).locator("[data-run-id]")).toHaveCount(1);
  expect(writes).toEqual([]);
});

test("a saved view arriving above a selected trace keeps the keyboard on the trace", async ({ page, request, runPhantom }) => {
  await seedRunPhantomFixtures(runPhantom.url);
  await page.goto(runPhantom.url);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  await page.locator("[data-command-palette-trigger]").click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("button", { name: "Runs", exact: true }).click();
  const input = palette.getByRole("combobox");
  const recent = palette.getByRole("group", { name: "Recent runs" });
  await expect(recent.getByRole("option")).toHaveCount(3);
  await input.press("End");
  const selected = recent.getByRole("option", { selected: true });
  const id = await selected.getAttribute("id");
  const saved = await request.post(runPhantom.url + "/api/saved-views", { data: {
    name: "Follow up", filters: { status: ["failed"] }, columns: null,
  } });
  expect(saved.ok()).toBe(true);
  await expect(palette.getByRole("option", { name: /Follow up/ })).toBeVisible();
  await expect(input).toHaveAttribute("aria-activedescendant", id!);
  await expect(selected).toHaveAttribute("id", id!);
  await input.press("Enter");
  await expect(page).toHaveURL(runPhantom.url + "/runs/" + id!.split("run:").at(-1));
});

test("a live clear retires the palette’s run rows while the new page is still loading", async ({ page, runPhantom }) => {
  await seedRunPhantomFixtures(runPhantom.url);
  await page.goto(runPhantom.url);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  await expect(page.locator("[data-activity-run]")).toHaveCount(3);
  await page.locator("[data-home-live]").click();
  await expect(page.locator("[data-home-live]")).toHaveText("Paused");
  await page.locator("[data-command-palette-trigger]").click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("button", { name: "Runs", exact: true }).click();
  const recent = palette.getByRole("group", { name: "Recent runs" });
  await expect(recent.getByRole("option")).toHaveCount(3);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  await page.route("**/api/runs?limit=8&*", async route => { await held; await route.continue(); });
  try {
    await clearRunPhantom(runPhantom.url);
    await expect(recent).toHaveCount(0);
  } finally { release(); }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Nothing captured yet." })).toBeVisible();
});

test.describe("touch command palette", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 640 } });

  test("runs with matching names stay distinct and long searches fit without a hardware keyboard", async ({ page, runPhantom }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await seedRunPhantomFixtures(runPhantom.url);
    await page.goto(runPhantom.url);
    const trigger = page.locator("[data-command-palette-trigger]");
    await trigger.tap();
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const input = palette.getByRole("combobox");
    await expect(palette).toHaveCSS("animation-name", "none");
    await expect(input).toBeFocused();
    const close = palette.getByRole("button", { name: "Close command palette" });
    const runs = palette.getByRole("button", { name: "Runs", exact: true });
    for (const target of [close, runs]) {
      await expect(target).toBeInViewport({ ratio: 1 });
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect((await target.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    }
    await runs.tap();
    const recent = palette.getByRole("group", { name: "Recent runs" });
    const rows = recent.getByRole("option");
    await expect(rows).toHaveCount(3);
    expect(new Set(await rows.allInnerTexts()).size).toBe(3);
    const error = recent.getByText("Completed · 1 tool error", { exact: true });
    await expect(error).toBeVisible();
    expect(await error.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await input.fill("long".repeat(120));
    await expect(palette.getByRole("option", { name: /^Search steps for/ })).toBeVisible();
    expect(await palette.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    await palette.getByRole("button", { name: "Clear search" }).tap();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await close.tap();
    await expect(palette).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});
