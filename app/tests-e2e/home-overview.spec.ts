import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

interface OverviewBody {
  kpis: {
    runs: { value: number | null };
    failed: { value: number | null };
    completedWithErrors: { value: number | null };
    errorRate: { value: number | null };
    inputTokens: { value: number | null };
    outputTokens: { value: number | null };
  };
  recentFailures: Array<{ runId: string; error: { spanId: string } | null }>;
  byAgent: Array<{ agent: string | null; runs: number }>;
}

async function replaySamples(url: string): Promise<void> {
  const response = await fetch(`${url}/api/demo-traces/replay`, { method: "POST" });
  expect(response.ok).toBe(true);
  await waitForFinishedSamples(url);
}

async function waitForFinishedSamples(url: string): Promise<void> {
  await expect.poll(async () => {
    const response = await fetch(`${url}/api/runs`);
    const runs = await response.json() as Array<{ id: string; finished?: number | null }>;
    return runs.filter(run => run.id.startsWith("demo_") && run.finished === 1).length;
  }, { timeout: 30_000 }).toBe(3);
}

async function readOverview(url: string, window = "24h"): Promise<OverviewBody> {
  const response = await fetch(`${url}/api/overview?window=${window}`);
  expect(response.ok).toBe(true);
  return await response.json() as OverviewBody;
}

function kpi(page: Page, id: string) {
  return page.locator(`[data-kpi="${id}"]`);
}

test("Home: an empty workspace teaches setup and fills in after loading sample runs", async ({ page, runPhantom }) => {
  await page.goto(runPhantom.url);

  const setup = page.getByRole("region", { name: "Your first run will appear here." });
  await expect(setup).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("[data-otlp-snippet]")).toContainText(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:${runPhantom.port}/v1/traces`);
  await expect(page.locator("[data-home-ghost]")).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByText("Waiting for your first run…")).toBeVisible();

  await setup.getByRole("button", { name: "Load sample runs" }).click();
  await waitForFinishedSamples(runPhantom.url);

  await expect(page.locator("[data-home-dashboard]")).toBeVisible({ timeout: 15_000 });
  await expect(setup).toHaveCount(0);
  await expect(kpi(page, "runs").locator("[data-kpi-value]")).toHaveText("3", { timeout: 15_000 });
  await expect(page.locator("[data-home-headline]")).toContainText("3 runs in the last 24 hours.");
});

test("Home: KPIs, headline and tables match /api/overview", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  const overview = await readOverview(runPhantom.url);
  const runs = overview.kpis.runs.value!;
  expect(runs).toBe(3);

  await page.goto(runPhantom.url);
  await expect(page.getByRole("link", { name: "Home", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(kpi(page, "runs").locator("[data-kpi-value]")).toHaveText(String(runs), { timeout: 15_000 });
  const rate = overview.kpis.errorRate.value!;
  await expect(kpi(page, "error-rate").locator("[data-kpi-value]")).toHaveText(String(Math.round(rate * 100)));
  await expect(kpi(page, "error-rate")).toContainText(`${overview.kpis.failed.value} failed · ${overview.kpis.completedWithErrors.value} with errors`);
  const tokens = (overview.kpis.inputTokens.value ?? 0) + (overview.kpis.outputTokens.value ?? 0);
  await expect(kpi(page, "tokens").locator("[data-kpi-value]")).toHaveText(tokens < 10_000 ? tokens.toLocaleString("en-US") : String(Math.round(tokens / 100) / 10));
  await expect(kpi(page, "cost")).toContainText("Est. cost");

  await expect(page.locator("[data-home-headline]")).toContainText(`${runs} runs in the last 24 hours.`);

  const agents = page.getByRole("table", { name: /^Agents in the last 24 hours/ });
  await expect(agents.getByRole("row")).toHaveCount(overview.byAgent.length + 1);
  for (const agent of overview.byAgent) await expect(agents.getByRole("link", { name: agent.agent!, exact: true })).toBeVisible();

  const chart = page.locator('[data-home-panel="runs-over-time"]');
  const plot = chart.getByRole("group", { name: new RegExp(`^Runs per hour in the last 24 hours: ${runs} in total`) });
  await expect(plot).toBeVisible();
  await expect(plot).toHaveAttribute("aria-roledescription", "chart");
  await expect(chart.getByRole("img")).toHaveCount(0);
  await chart.getByRole("button", { name: "View as table" }).click();
  await expect(chart.getByRole("table", { name: "Runs per hour" })).toBeVisible();
  await chart.getByRole("button", { name: "View as chart" }).click();
  await expect(plot).toBeVisible();
});

test("Home: the runs chart reads each bar aloud from the keyboard and Enter opens its runs", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  const { timeseries } = await (await fetch(`${runPhantom.url}/api/overview?window=24h`)).json() as { timeseries: Array<{ runs: number }> };
  const busiest = timeseries.map(bucket => bucket.runs).lastIndexOf(Math.max(...timeseries.map(bucket => bucket.runs)));
  await page.goto(runPhantom.url);
  const plot = page.locator('[data-home-panel="runs-over-time"]').getByRole("group", { name: /^Runs per hour/ });
  await expect(plot).toBeVisible({ timeout: 15_000 });
  await plot.focus();
  await page.keyboard.press("End");
  for (let step = timeseries.length - 1; step > busiest; step--) await page.keyboard.press("ArrowLeft");
  const readout = plot.locator("[data-chart-readout]");
  await expect(readout).toHaveAttribute("aria-live", "polite");
  await expect(readout).toContainText(/^\d{1,2}:\d{2}.*–\d{1,2}:\d{2}.*: No errors \d+, With errors \d+, Failed \d+\./);
  await expect(readout).toContainText("Press Enter to open these runs.");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/runs\?since=\d+&until=\d+$/);
});

test("Home: running runs lead the activity list and nothing flashes on first load", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  await page.goto(runPhantom.url);
  const activity = page.locator('[data-home-panel="home-activity"]');
  await expect(activity.locator("[data-activity-run]")).toHaveCount(3, { timeout: 15_000 });
  await expect(activity.locator("li.rp-flash")).toHaveCount(0);
  await expect(activity).toContainText("Nothing running");
});

test("Home: a quiet window surfaces distinct older runs and a wider window that includes them", async ({ page, request, runPhantom }) => {
  const started = Date.now() - 36 * 3_600_000;
  const spans = [1, 2].map(id => ({
    traceId: String(id).padStart(32, "0"), spanId: String(id).padStart(16, "0"), name: "Order sync", kind: 1,
    startTimeUnixNano: `${started}000000`, endTimeUnixNano: `${started + 50}000000`, status: { code: 1 },
  }));
  const captured = await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(captured.ok()).toBe(true);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(runPhantom.url);

  const activity = page.getByRole("region", { name: "Latest activity" });
  await expect(activity.getByRole("link", { name: "Browse all 2 runs" })).toHaveAttribute("href", "/runs");
  const rows = activity.locator("[data-activity-run]");
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toBeInViewport();
  await expect(kpi(page, "runs")).toHaveCount(0);
  await expect(page.getByText(/Nothing needs a look/)).toHaveCount(0);
  const names = await rows.allTextContents();
  expect(new Set(names).size).toBe(2);
  for (const { traceId } of spans) {
    const row = activity.locator(`[data-activity-run="${traceId}"]`);
    await expect(row).toHaveAttribute("href", `/runs/${traceId}`);
    await expect(row.locator(`[title="${traceId}"]`)).toBeVisible();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  const previous = page.getByRole("link", { name: "2 runs in the previous 24h" });
  await expect(previous).toHaveAttribute("href", /^\/runs\?since=\d+&until=\d+$/);
  await previous.click();
  await expect(page.getByRole("list", { name: "Runs" }).locator("[data-run-id]")).toHaveCount(2);
  await page.goBack();

  await activity.getByRole("button", { name: "Show last 7 days" }).press("Enter");
  await expect(page).toHaveURL(/\/\?window=7d$/);
  await expect(kpi(page, "runs").locator("[data-kpi-value]")).toHaveText("2");
  await expect(page.getByRole("button", { name: "Last 7 days", exact: true })).toBeFocused();
  await expect(activity.getByRole("button", { name: "Show last 7 days" })).toHaveCount(0);
});

test("Home: a failure opens evaluation or review with the exact run, using the keyboard", async ({ page, request, runPhantom }) => {
  await replaySamples(runPhantom.url);
  expect((await request.post(`${runPhantom.url}/api/review-queues`, { data: { name: "Failed runs" } })).status()).toBe(201);
  await page.goto(runPhantom.url);
  const failure = page.getByRole("listitem").filter({ has: page.locator('[data-needs-a-look="demo_review"]') });
  await failure.locator("[data-needs-a-look]").focus();
  await page.keyboard.press("Tab");
  await expect(failure.getByRole("link", { name: /^Create regression case from / })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/evaluations\/cases\/new\?runId=demo_review$/);
  await expect(page.getByRole("heading", { level: 1, name: "Create regression case" })).toBeVisible();
  await page.goBack();
  await failure.getByRole("link", { name: /^Review / }).press("Enter");
  await expect(page).toHaveURL(/\/review-queues\?runId=demo_review$/);
  await page.getByRole("button", { name: "Open queue Failed runs" }).press("Enter");
  await expect(page.getByRole("combobox", { name: "Source run", exact: true })).toHaveValue("demo_review");
  await expect(page.getByRole("button", { name: "Add to queue", exact: true })).toBeEnabled();
});

test("Home: the window selector is kept in the URL and drives the numbers", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  await page.goto(runPhantom.url);
  await expect(kpi(page, "runs").locator("[data-kpi-value]")).toHaveText("3", { timeout: 15_000 });

  const windows = page.getByRole("group", { name: "Time window" });
  await expect(windows.getByRole("button", { name: "Last 24 hours" })).toHaveAttribute("aria-pressed", "true");
  const request = page.waitForRequest(request => request.url().includes("/api/overview?window=7d"));
  await windows.getByRole("button", { name: "Last 7 days" }).click();
  await request;
  await expect(page).toHaveURL(/\/\?window=7d$/);
  await expect(windows.getByRole("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Overview / Last 7 days")).toBeVisible();
  await expect(page.locator("[data-home-headline]")).toContainText("3 runs in the last 7 days.");
  await expect(page.locator('[data-home-panel="runs-over-time"]').getByRole("heading")).toHaveText("Runs per 6 hours");

  await page.reload();
  await expect(windows.getByRole("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "true");

  await page.locator("[data-command-palette-trigger]").click();
  const palette = page.locator("[data-command-palette]");
  await palette.getByRole("combobox", { name: "Search runs, steps, commands" }).fill("show last hour");
  await palette.getByRole("option", { name: /Show last hour/ }).click();
  await expect(page).toHaveURL(/\/\?window=1h$/);
  await expect(page.locator("[data-home-headline]")).toContainText("in the last hour.");
});

test("Home: tiles, failures and agents deep-link into Runs with filters", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  const overview = await readOverview(runPhantom.url);
  const failure = overview.recentFailures.find(item => item.runId === "demo_review");
  expect(failure?.error).not.toBeNull();

  await page.goto(runPhantom.url);
  await page.locator(`[data-needs-a-look="demo_review"]`).click();
  await expect(page).toHaveURL(new RegExp(`/runs/demo_review/span/${failure!.error!.spanId}$`));

  await page.goto(runPhantom.url);
  await kpi(page, "error-rate").getByRole("link").click();
  await expect(page).toHaveURL(/\/runs\?status=failed%2Ccompleted_with_errors&window=24h$/);
  const problemRuns = overview.kpis.failed.value! + overview.kpis.completedWithErrors.value!;
  expect(problemRuns).toBeGreaterThan(0);
  expect(problemRuns).toBeLessThan(overview.kpis.runs.value!);
  const rows = page.locator("[role=grid] [data-run-id], ul[aria-label='Runs'] > [data-run-id]");
  await expect(rows).toHaveCount(problemRuns);
  const statuses = await rows.locator("[data-run-list-status]").evaluateAll(cells => cells.map(cell => cell.getAttribute("data-run-list-status")));
  expect(statuses).toHaveLength(problemRuns);
  for (const status of statuses) expect(["failed", "completed_with_errors"]).toContain(status);

  await page.goto(runPhantom.url);
  await page.getByRole("table", { name: /^Agents in the last 24 hours/ }).getByRole("link", { name: "code_review_agent", exact: true }).click();
  await expect(page).toHaveURL(/\/runs\?agent=code_review_agent&window=24h$/);

  await page.goto(`${runPhantom.url}/runs`);
  // The shortcut listener mounts with the app, which can be after the page's load event.
  await expect(rows.first()).toBeVisible();
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await expect(page).toHaveURL(new RegExp(`${runPhantom.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?$`));
  await expect(page.locator("[data-home-dashboard]")).toBeVisible();
});

test("failures that share an error pattern are one row, and nothing else is hidden", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  const group = { key: "k1", signatureVersion: 1, source: "error", agent: "support-agent", step: "issue_refund", errorClass: null, errorCode: null, httpStatus: null, pattern: "Payment provider timed out after <number> ms",
    messageUse: "compared", runs: 6, firstSeen: Date.now() - 9e6, lastSeen: Date.now() - 6e4, exampleRunIds: ["demo_review"], state: "open" };
  let days: string | null = null;
  await page.route("**/api/evaluations/failures?*", route => {
    days = new URL(route.request().url()).searchParams.get("days");
    return route.fulfill({ json: { days: Number(days), scannedRuns: 20, failedRuns: 9, ungrouped: 2, hasMore: false, groups: [group, { ...group, key: "k2", step: "lookup_order", runs: 1, state: "returned" }, { ...group, key: "k3", state: "resolved" }] } });
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(runPhantom.url);
    const panel = page.getByRole("region", { name: "Needs a look" });
    await expect(panel.locator("[data-failure-group]")).toHaveCount(2);
    expect(days).toBe("1");
    await expect(panel.locator("[data-failure-group]").first()).toContainText("Came back");
    await expect(panel.locator('[data-failure-group="k1"]')).toContainText("6 runs");
    await expect(panel.locator('[data-failure-group="k1"]')).toContainText("support-agent");
    await expect(panel.locator('[data-failure-group="k1"]')).toContainText("Payment provider timed out after <number> ms");
    await expect(panel.getByText("2 failed runs not grouped.", { exact: false })).toBeVisible();
    await expect(panel.getByRole("link", { name: "All failed runs" })).toHaveAttribute("href", /status=failed/);
    await expect(panel.getByText("cause", { exact: false })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  }
  // Resolving the last pattern must not bring its runs back one by one.
  await page.route("**/api/evaluations/failures?*", route => route.fulfill({ json: { days: 1, scannedRuns: 20, failedRuns: 9, ungrouped: 0, hasMore: false, groups: [{ ...group, state: "resolved" }] } }));
  await page.reload();
  const panel = page.getByRole("region", { name: "Needs a look" });
  await expect(panel.getByText("Nothing needs a look. Every error pattern", { exact: false })).toBeVisible();
  await expect(panel.locator("[data-needs-a-look], [data-failing-tool]")).toHaveCount(0);
  await page.unroute("**/api/evaluations/failures?*");
  await page.route("**/api/evaluations/failures?*", route => route.fulfill({ json: { days: 1, scannedRuns: 20, failedRuns: 9, ungrouped: 0, hasMore: false, groups: [group] } }));
  await page.reload();
  await page.getByRole("link", { name: "Create regression case from support-agent, issue_refund" }).click();
  await expect(page).toHaveURL(/\/evaluations\/cases\/new\?runId=demo_review$/);
});

test("Home does not say that nothing needs a look before it has read every failure", async ({ page, runPhantom }) => {
  await replaySamples(runPhantom.url);
  const overview = await (await fetch(`${runPhantom.url}/api/overview?window=24h`)).json() as { recentFailures: unknown[]; topFailingTools: unknown[] };
  await page.route("**/api/overview?*", route => route.fulfill({ json: { ...overview, recentFailures: [], topFailingTools: [] } }));
  let answer: object = { status: 500, json: { error: "broken" } };
  await page.route("**/api/evaluations/failures?*", route => route.fulfill(answer));
  await page.goto(runPhantom.url);
  const panel = page.getByRole("region", { name: "Needs a look" });
  await expect(panel.getByText("No run failed or hit an error", { exact: false })).toBeVisible();
  await expect(panel.getByText("Nothing needs a look", { exact: false })).toHaveCount(0);

  const report = { days: 1, scannedRuns: 3, failedRuns: 0, ungrouped: 0, hasMore: false, groups: [] as object[] };
  answer = { json: report };
  await page.reload();
  await expect(panel.getByText("Nothing needs a look. No run failed", { exact: false })).toBeVisible();

  // A live check can fail on a run that itself ended well, and its run can have been deleted since.
  answer = { json: { ...report, groups: [{ key: "c", signatureVersion: 1, source: "standingCheck", agent: "support-agent", step: "Never refund twice", errorClass: null, errorCode: null, httpStatus: null, pattern: null, messageUse: "absent", runs: 1, firstSeen: 1, lastSeen: Date.now(), exampleRunIds: [], state: "open" }] } };
  await page.reload();
  await expect(panel.getByText("Live check failed")).toBeVisible();
  await expect(panel.getByText("Its runs are no longer stored.")).toBeVisible();
  await expect(panel.getByRole("link", { name: /Create regression case/ })).toHaveCount(0);

  answer = { json: { ...report, groups: [{ key: "broken" }] } };
  await page.reload();
  await expect(panel.getByText("No run failed or hit an error", { exact: false })).toBeVisible();
});
