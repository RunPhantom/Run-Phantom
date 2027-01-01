import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const HOUR = 3_600_000;
const spanHex = (slot: number) => slot.toString(16).padStart(16, "0");

interface FixtureRun {
  id: string;
  agent: string;
  input: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  failed?: boolean;
  startedAgoMs: number;
}

/** One finished agent run with one priced gpt-4o-mini call, exported as OTLP JSON like a real GenAI exporter. */
async function postRun(url: string, run: FixtureRun): Promise<void> {
  const start = Date.now() - run.startedAgoMs;
  const nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
  const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const int = (key: string, value: number) => ({ key, value: { intValue: String(value) } });
  const root = {
    traceId: run.id, spanId: spanHex(1), name: run.agent, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(start + run.durationMs),
    status: { code: run.failed ? 2 : 1, ...(run.failed ? { message: "Agent stopped" } : {}) },
    attributes: [text("gen_ai.operation.name", "invoke_agent"), text("gen_ai.agent.name", run.agent), text("ai.telemetry.metadata.runphantom.eventName", run.agent)],
  };
  const call = {
    traceId: run.id, spanId: spanHex(2), parentSpanId: spanHex(1), name: "chat gpt-4o-mini",
    startTimeUnixNano: nanos(start + 10), endTimeUnixNano: nanos(start + run.durationMs - 10), status: { code: 1 },
    attributes: [text("gen_ai.operation.name", "chat"), text("gen_ai.provider.name", "openai"), text("gen_ai.request.model", "gpt-4o-mini"),
      text("gen_ai.response.model", "gpt-4o-mini"), int("gen_ai.usage.input_tokens", run.inputTokens), int("gen_ai.usage.output_tokens", run.outputTokens),
      text("gen_ai.input.messages", JSON.stringify([{ role: "user", parts: [{ type: "text", content: run.input }] }]))],
  };
  const response = await fetch(`${url}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [root, call] }] }] }) });
  expect(response.ok, `POST /v1/traces -> ${response.status}`).toBe(true);
}

const CHEAP = "a1000000000000000000000000000001";
const PRICEY = "a1000000000000000000000000000002";
const BROKEN = "a1000000000000000000000000000003";

async function seedThree(url: string): Promise<void> {
  await postRun(url, { id: CHEAP, agent: "billing_agent", input: "Summarise invoice 17", inputTokens: 100, outputTokens: 10, durationMs: 800, startedAgoMs: 3 * HOUR });
  await postRun(url, { id: PRICEY, agent: "research_agent", input: "Compare three vendors in depth", inputTokens: 90_000, outputTokens: 4_000, durationMs: 9_000, startedAgoMs: 2 * HOUR });
  await postRun(url, { id: BROKEN, agent: "billing_agent", input: "Refund order A1005", inputTokens: 2_000, outputTokens: 200, durationMs: 2_500, failed: true, startedAgoMs: HOUR });
}

const rows = (page: Page) => page.locator("[role=grid] [data-run-id]");
const rowIds = (page: Page) => rows(page).evaluateAll(elements => elements.map(element => element.getAttribute("data-run-id")));

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("runs table sorts on the server and keeps the sort in the URL", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.setViewportSize({ width: 1680, height: 900 });
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page)).toHaveCount(3);
  await expect.poll(() => rowIds(page)).toEqual([BROKEN, PRICEY, CHEAP]);
  await expect(page.getByRole("columnheader", { name: "Agent", exact: true })).toBeVisible();
  const cheapCells = page.locator(`[data-run-id="${CHEAP}"]`).getByRole("gridcell");
  await expect(cheapCells.nth(1)).toHaveText("Summarise invoice 17");
  await expect(cheapCells.nth(4)).toHaveText("billing_agent");
  await expect(cheapCells.nth(9)).toContainText("—");
  await expect(page.locator(`[data-run-id="${BROKEN}"]`).getByRole("gridcell").nth(9)).toHaveText("1");

  const cost = page.getByRole("button", { name: /^Sort by cost/ });
  await cost.click();
  await expect(page).toHaveURL(/[?&]sort=cost(?:&|$)/);
  await expect(page.getByRole("columnheader", { name: /cost/i })).toHaveAttribute("aria-sort", "descending");
  await expect.poll(() => rowIds(page)).toEqual([PRICEY, BROKEN, CHEAP]);

  await cost.click();
  await expect(page).toHaveURL(/order=asc/);
  await expect.poll(() => rowIds(page)).toEqual([CHEAP, BROKEN, PRICEY]);

  const priceyCost = rows(page).filter({ has: page.locator(`[data-run-name]`, { hasText: "research_agent" }) });
  await expect(priceyCost).toContainText("est.");
  await page.reload();
  await expect.poll(() => rowIds(page)).toEqual([CHEAP, BROKEN, PRICEY]);
});

test("runs filters live in the URL, survive a reload and clear in one step", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs?status=failed`);
  await expect.poll(() => rowIds(page)).toEqual([BROKEN]);
  const status = page.getByRole("button", { name: "Status: Failed", exact: true });
  await status.click();
  await expect(page.getByRole("checkbox", { name: "Failed", exact: true })).toBeChecked();
  await expect(page.locator(`[data-run-id="${BROKEN}"] [data-run-list-status]`)).toHaveAttribute("data-run-list-status", "failed");

  await page.getByRole("checkbox", { name: "Failed", exact: true }).uncheck();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Status", exact: true })).toBeFocused();
  await page.getByRole("combobox", { name: "Agent" }).selectOption("billing_agent");
  await expect(page).toHaveURL(/agent=billing_agent/);
  await expect.poll(() => rowIds(page)).toEqual([BROKEN, CHEAP]);

  await page.getByRole("textbox", { name: "Search runs", exact: true }).fill("invoice");
  await expect(page).toHaveURL(/q=invoice/);
  await expect.poll(() => rowIds(page)).toEqual([CHEAP]);

  await page.reload();
  await expect(page.getByRole("textbox", { name: "Search runs", exact: true })).toHaveValue("invoice");
  await expect(page.getByRole("combobox", { name: "Agent" })).toHaveValue("billing_agent");
  await expect.poll(() => rowIds(page)).toEqual([CHEAP]);

  await page.getByRole("textbox", { name: "Search runs", exact: true }).fill("no-such-run-anywhere");
  await expect(page.getByText("No matching runs").first()).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page).toHaveURL(new RegExp(`${runPhantom.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/runs$`));
  await expect(rows(page)).toHaveCount(3);
});

test("saved views keep filters and columns, list in the sidebar with a live count, rename and delete", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs?agent=billing_agent`);
  await expect(rows(page)).toHaveCount(2);

  await page.getByRole("button", { name: "Display" }).click();
  await page.getByRole("checkbox", { name: "Input" }).uncheck();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("columnheader", { name: "Input" })).toHaveCount(0);

  await page.getByRole("button", { name: "Save view" }).click();
  const save = page.getByRole("dialog", { name: "Save view" });
  await save.getByRole("textbox", { name: "View name" }).fill("Billing runs");
  await save.getByRole("button", { name: "Save view" }).click();
  await expect(save).toHaveCount(0);
  await expect(page).toHaveURL(/view=/);

  const navigation = page.getByRole("navigation", { name: "Primary navigation" });
  const link = navigation.getByRole("link", { name: "Billing runs", exact: true });
  await expect(link).toHaveAccessibleDescription("2 matching runs");

  await postRun(runPhantom.url, { id: "a1000000000000000000000000000004", agent: "billing_agent", input: "Late fee", inputTokens: 10, outputTokens: 2, durationMs: 300, startedAgoMs: 1000 });
  await expect(link).toHaveAccessibleDescription("3 matching runs", { timeout: 15_000 });

  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("button", { name: "Display" }).click();
  await page.getByRole("checkbox", { name: "Input" }).check();
  await page.keyboard.press("Escape");
  await link.click();
  await expect(page).toHaveURL(/agent=billing_agent/);
  await expect(link).toHaveAttribute("aria-current", "page");
  await expect(navigation.getByRole("link", { name: "Runs", exact: true })).not.toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Billing runs", level: 1 })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Input" })).toHaveCount(0);

  await page.getByRole("button", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename view" });
  await rename.getByRole("textbox", { name: "View name" }).fill("Billing");
  await rename.getByRole("button", { name: "Rename" }).click();
  await expect(navigation.getByRole("link", { name: "Billing", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Delete view" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete the view Billing?" });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await confirm.getByRole("button", { name: "Delete view" }).click();
  await expect(navigation.getByRole("link", { name: "Billing", exact: true })).toHaveCount(0);
  await expect(page).not.toHaveURL(/view=/);
  // The view's columns applied only while it was open; the reader's own choice comes back.
  await expect(page.getByRole("columnheader", { name: "Input" })).toBeVisible();
  expect(await (await fetch(`${runPhantom.url}/api/saved-views`)).json()).toEqual({ views: [] });
});

test("keyboard selection drives bulk compare through the run comparison", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("grid", { name: "Runs" }).focus();
  await page.keyboard.press("x");
  await page.keyboard.press("j");
  await page.keyboard.press("x");
  const bar = page.getByRole("region", { name: "Selected runs" });
  await expect(bar).toContainText("2 runs selected");
  await expect(rows(page).nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(rows(page).nth(1)).toHaveAttribute("aria-selected", "true");

  await bar.getByRole("button", { name: "Compare" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${BROKEN}\\?compare=${PRICEY}`));
  await expect(page.getByText("Comparing with baseline", { exact: false })).toBeVisible();
  await expect(page.locator("[data-comparison-count='changed']")).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Stop comparing" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${BROKEN}$`));
});

test("bulk delete asks in an accessible dialog and removes only the chosen runs", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("checkbox", { name: "Select research_agent" }).check();
  await page.getByRole("region", { name: "Selected runs" }).getByRole("button", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete 1 run?" });
  await expect(confirm).toContainText("research_agent");
  await confirm.getByRole("button", { name: "Delete 1 run" }).click();
  await expect(confirm).toHaveCount(0);
  await expect.poll(() => rowIds(page)).toEqual([BROKEN, CHEAP]);
  const stored = await (await fetch(`${runPhantom.url}/api/runs`)).json() as { id: string }[];
  expect(stored.map(run => run.id).sort()).toEqual([CHEAP, BROKEN].sort());
});

test("clearing the selection gives focus back, and deleting everything is left to Settings", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs?status=failed`);
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: /clear all runs/i })).toHaveCount(0);

  await page.getByRole("checkbox", { name: "Select billing_agent" }).check();
  const bar = page.getByRole("region", { name: "Selected runs" });
  await bar.getByRole("button", { name: "Clear selection" }).click();
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("grid", { name: "Runs" })).toBeFocused();
});

test("bulk export and add to dataset use the selected rows", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("checkbox", { name: "Select research_agent" }).check();
  await page.getByRole("checkbox", { name: "Select billing_agent" }).first().check();
  const bar = page.getByRole("region", { name: "Selected runs" });

  const download = page.waitForEvent("download");
  await bar.getByRole("button", { name: "Export JSON" }).click();
  const file = await (await download).path();
  const exported = JSON.parse(await readFile(file, "utf8")) as { format: string; runs: { id: string; est_cost_usd: number | null }[] };
  expect(exported.format).toBe("runphantom-runs/v1");
  expect(exported.runs.map(run => run.id).sort()).toEqual([BROKEN, PRICEY].sort());

  await bar.getByRole("button", { name: "Add to dataset" }).click();
  const dialog = page.getByRole("dialog", { name: "Add 2 runs to a dataset" });
  await dialog.getByRole("textbox", { name: "New dataset name" }).fill("Regression picks");
  await dialog.getByRole("button", { name: "Add 2 runs" }).click();
  await expect(dialog.getByText("Added 2 runs to Regression picks.")).toBeVisible();
  const datasets = await (await fetch(`${runPhantom.url}/api/evaluations/datasets`)).json() as { name: string; caseCount: number }[];
  expect(datasets).toEqual([expect.objectContaining({ name: "Regression picks", caseCount: 2 })]);
});

test("adding a run keeps the key and expected answer of the cases already in the dataset", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  const api = `${runPhantom.url}/api/evaluations/datasets`, json = { "Content-Type": "application/json" };
  const { datasetId, version } = await (await fetch(api, { method: "POST", headers: json, body: JSON.stringify({ name: "Support" }) })).json() as { datasetId: string; version: number };
  const saved = await fetch(`${api}/${datasetId}`, { method: "PUT", headers: json, body: JSON.stringify({ expectedVersion: version, cases: [
    { name: "Refund", input: "Refund order A1005", key: "refund-order", expectedAnswer: "Refunded", rules: [{ kind: "errors", max: 0 }] }] }) });
  expect(saved.ok, await saved.clone().text()).toBe(true);

  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("checkbox", { name: "Select research_agent" }).check();
  await page.getByRole("region", { name: "Selected runs" }).getByRole("button", { name: "Add to dataset" }).click();
  const dialog = page.getByRole("dialog", { name: "Add 1 run to a dataset" });
  await expect(dialog.getByRole("radio", { name: /^Support/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Add 1 run" }).click();
  await expect(dialog.getByText("Added 1 run to Support.")).toBeVisible();
  const { cases } = await (await fetch(`${api}/${datasetId}`)).json() as { cases: { key?: string; expectedAnswer?: string }[] };
  expect(cases).toHaveLength(2);
  expect(cases[0]).toMatchObject({ key: "refund-order", expectedAnswer: "Refunded" });
});

test("live tail streams new runs in, pauses while rows are selected and resumes from the pill", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();

  const first = "a1000000000000000000000000000010";
  await postRun(runPhantom.url, { id: first, agent: "triage_agent", input: "New ticket", inputTokens: 50, outputTokens: 5, durationMs: 400, startedAgoMs: 100 });
  await expect.poll(() => rowIds(page), { timeout: 10_000 }).toEqual([first, BROKEN, PRICEY, CHEAP]);

  await page.getByRole("checkbox", { name: "Select billing_agent" }).first().check();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  const second = "a1000000000000000000000000000011";
  await postRun(runPhantom.url, { id: second, agent: "triage_agent", input: "Another ticket", inputTokens: 50, outputTokens: 5, durationMs: 400, startedAgoMs: 50 });
  const pill = page.getByRole("button", { name: "1 new run", exact: true });
  await expect(pill).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(`[data-run-id="${second}"]`)).toHaveCount(0);

  await pill.click();
  await expect.poll(() => rowIds(page), { timeout: 10_000 }).toEqual([second, first, BROKEN, PRICEY, CHEAP]);
  await expect(page.getByRole("region", { name: "Selected runs" })).toHaveCount(0);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();

  // Clearing the selection with Esc resumes too, and the waiting run appears without another event.
  await page.getByRole("checkbox", { name: "Select billing_agent" }).first().check();
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  const third = "a1000000000000000000000000000012";
  await postRun(runPhantom.url, { id: third, agent: "triage_agent", input: "Third ticket", inputTokens: 50, outputTokens: 5, durationMs: 400, startedAgoMs: 20 });
  await expect(page.getByRole("button", { name: "1 new run", exact: true })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect.poll(() => rowIds(page), { timeout: 5_000 }).toEqual([third, second, first, BROKEN, PRICEY, CHEAP]);
});

test("live tail catches up when the reader scrolls back to the top", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  for (let index = 0; index < 30; index++) {
    await postRun(runPhantom.url, { id: `b20000000000000000000000000000${String(index).padStart(2, "0")}`, agent: "batch_agent", input: `Batch ${index}`,
      inputTokens: 10, outputTokens: 2, durationMs: 200, startedAgoMs: HOUR + index * 1000 });
  }
  await page.goto(`${runPhantom.url}/runs`);
  await expect(page.locator("#runphantom-main").getByText("30 runs", { exact: true })).toBeVisible();
  const grid = page.getByRole("grid", { name: "Runs" });
  await grid.evaluate(element => { element.parentElement!.scrollTop = 400; element.parentElement!.dispatchEvent(new Event("scroll")); });
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();

  const fresh = "a1000000000000000000000000000020";
  await postRun(runPhantom.url, { id: fresh, agent: "triage_agent", input: "Arrived while scrolled", inputTokens: 50, outputTokens: 5, durationMs: 400, startedAgoMs: 10 });
  await expect(page.getByRole("button", { name: "1 new run", exact: true })).toBeVisible({ timeout: 10_000 });
  await grid.evaluate(element => { element.parentElement!.scrollTop = 0; element.parentElement!.dispatchEvent(new Event("scroll")); });
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect.poll(async () => (await rowIds(page))[0], { timeout: 5_000 }).toBe(fresh);
});

test("opening a run keeps a collapsible run rail with the table's filters", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs?agent=billing_agent`);
  await expect(rows(page)).toHaveCount(2);
  await rows(page).first().click();
  await expect(page).toHaveURL(new RegExp(`/runs/${BROKEN}$`));
  const rail = page.getByRole("navigation", { name: "Run list" });
  await expect(rail.locator("[data-run-id]")).toHaveCount(2);
  await expect(page.locator(`[data-run-id="${BROKEN}"]`)).toHaveCount(1);
  await rail.getByRole("button", { name: "Hide run list" }).click();
  await expect(rail).toHaveCount(0);
  await page.getByRole("button", { name: "Show run list" }).click();
  await expect(page.getByRole("navigation", { name: "Run list" }).getByRole("link", { name: "2 matching runs" })).toBeVisible();
  await page.getByRole("navigation", { name: "Run list" }).getByRole("link", { name: "2 matching runs" }).click();
  await expect(page).toHaveURL(/\/runs\?agent=billing_agent$/);
});

test("mobile shows run cards instead of the table", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  const cards = page.getByRole("list", { name: "Runs" }).locator("[data-run-id]");
  await expect(cards).toHaveCount(3);
  await expect(page.getByRole("grid")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await cards.first().getByRole("button").click();
  await expect(page).toHaveURL(new RegExp(`/runs/${BROKEN}$`));
  await expect(page.getByRole("button", { name: "Back to runs" })).toBeVisible();
});

test("the first run is in view without scrolling, and its input comes first", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  for (const { width, height, top } of [{ width: 1440, height: 900, top: 190 }, { width: 390, height: 844, top: 200 }]) {
    await page.setViewportSize({ width, height });
    await page.goto(`${runPhantom.url}/runs`);
    const first = page.locator("#runphantom-main [data-run-id]").first();
    await expect(first).toBeInViewport({ ratio: 1 });
    expect((await first.boundingBox())!.y, `first run at ${width}px`).toBeLessThanOrEqual(top);
    await expect(first).toContainText("Refund order A1005");
    await expect(first.locator("[data-run-list-status]")).toHaveText(/Run failed$/);
  }
});

test("the status menu counts runs under the other filters", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs?agent=billing_agent`);
  await page.getByRole("button", { name: "Status", exact: true }).click();
  const menu = page.getByRole("group", { name: "Status" });
  await expect(menu.getByText(/^Completed\s*1$/)).toBeVisible();
  await expect(menu.getByText(/^Failed\s*1$/)).toBeVisible();
  await expect(menu.getByText(/^Unknown\s*0$/)).toBeVisible();
  await menu.getByRole("checkbox", { name: "Failed", exact: true }).check();
  await menu.getByRole("checkbox", { name: "Unknown", exact: true }).check();
  await expect(page).toHaveURL(/status=failed(?:%2C|,)unknown/);
  await expect.poll(() => rowIds(page)).toEqual([BROKEN]);
  await expect(page.getByRole("button", { name: "Status: 2 chosen", exact: true })).toBeVisible();
});

test("a row's actions open by mouse and by keyboard, and give focus back", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("grid", { name: "Runs" }).focus();
  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu", { name: /^Actions for billing_agent/ });
  await expect(menu.getByRole("menuitem", { name: "Open run" })).toBeFocused();
  await expect(menu.getByRole("menuitem")).toHaveText([/^Open run$/, /^Create regression case$/, /^Send to review$/, /^Copy run ID/]);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("grid", { name: "Runs" })).toBeFocused();

  const pricey = page.locator(`[data-run-id="${PRICEY}"]`);
  await pricey.hover();
  await expect(pricey.locator("[data-run-short-id]")).toBeVisible();
  await pricey.getByRole("button", { name: /^Actions for research_agent/ }).click();
  await page.getByRole("menuitem", { name: "Send to review" }).click();
  await expect(page).toHaveURL(new RegExp(`/review-queues\\?runId=${PRICEY}$`));
});

test("a row's menu stays with its run while the list scrolls or new runs arrive", async ({ page, runPhantom }) => {
  for (let index = 0; index < 40; index++) await postRun(runPhantom.url, { id: `b${String(index).padStart(31, "0")}`, agent: "shop_agent", input: `Order ${index}`, inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: HOUR + index * 60_000 });
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page).first()).toBeVisible();
  // A row that is only partly in view scrolls when it becomes the active one.
  const scroller = page.locator("div:has(> [role=grid])");
  const cut = await scroller.evaluate(element => { const bottom = element.getBoundingClientRect().bottom; return [...element.querySelectorAll("[data-run-id]")].find(row => { const box = row.getBoundingClientRect(); return box.top < bottom - 8 && box.bottom > bottom + 1; })?.getAttribute("data-run-id") ?? null; });
  const row = cut ? page.locator(`[role=row][data-run-id="${cut}"]`) : rows(page).nth(5);
  await row.hover({ position: { x: 300, y: 5 } });
  await row.getByRole("button", { name: /^Actions for/ }).click({ position: { x: 14, y: 4 } });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Open run" })).toBeFocused();
  const gap = async () => { const [m, b] = [await menu.boundingBox(), await row.getByRole("button", { name: /^Actions for/ }).boundingBox()]; return Math.min(Math.abs(m!.y - b!.y - b!.height), Math.abs(b!.y - m!.y - m!.height)); };
  expect(await gap()).toBeLessThan(6);
  await page.keyboard.press("x");
  await expect(page.locator("[role=row][aria-selected=true]")).toHaveCount(0);
  await postRun(runPhantom.url, { id: PRICEY, agent: "shop_agent", input: "Newest order", inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: 1000 });
  await expect(page.getByRole("button", { name: "1 new run" })).toBeVisible();
  expect(await gap()).toBeLessThan(6);
  await row.getByRole("button", { name: /^Actions for/ }).click({ position: { x: 14, y: 4 } });
  await expect(menu).toHaveCount(0);
});

test("a saved view with a long name keeps its actions on screen and its filters readable", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  const name = "Refund runs of the billing agent that need a second look";
  const { view } = await (await page.request.post(`${runPhantom.url}/api/saved-views`, { data: { name, filters: { agent: "billing_agent" }, columns: null } })).json() as { view: { id: string } };
  for (const width of [1440, 1200, 1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${runPhantom.url}/runs?view=${view.id}&agent=billing_agent&window=24h`);
    await expect(page.getByText("unsaved changes")).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("Live", { exact: true }).first()).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("heading", { name }).getByTitle(name)).toBeVisible();
    for (const action of ["Save changes", "Rename", "Delete view"]) await expect(page.getByRole("button", { name: action, exact: true })).toBeInViewport({ ratio: 1 });
    if (width > 390) expect((await page.getByRole("combobox", { name: "Agent" }).boundingBox())!.width).toBeGreaterThanOrEqual(96);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  }
});

test("the open status menu follows new runs", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("button", { name: "Status", exact: true }).click();
  const failed = page.locator("label", { hasText: "Failed" });
  await expect(failed).toContainText("1");
  await postRun(runPhantom.url, { id: "a1000000000000000000000000000004", agent: "billing_agent", input: "Again", inputTokens: 10, outputTokens: 5, durationMs: 500, failed: true, startedAgoMs: 1000 });
  await expect(failed).toContainText("2", { timeout: 8000 });
});

test("Save from the More menu on a phone takes focus and gives it back, and a tablet has one Save", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${runPhantom.url}/runs/${CHEAP}`);
  const more = page.getByRole("button", { name: "More actions" });
  await more.click();
  await page.getByRole("menuitem", { name: "Save", exact: true }).click();
  await expect(page.getByRole("dialog", { name: /folder$/ }).getByRole("button", { name: "Unfiled" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(more).toBeFocused();
  await page.setViewportSize({ width: 900, height: 844 });
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  await more.click();
  await expect(page.getByRole("menuitem", { name: /^Saved?$/ })).toHaveCount(0);
});

test("on a phone the note form is whole, and a new folder does not reopen the menu", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${runPhantom.url}/runs/${CHEAP}`);
  const more = page.getByRole("button", { name: "More actions" });
  await more.click();
  await page.getByRole("menuitem", { name: "Annotate" }).click();
  const note = page.getByRole("dialog", { name: "Annotate run" });
  for (const name of [/issue$/, /good$/, /^Cancel$/]) await expect(note.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  for (const width of [390, 900]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) { await more.click(); await page.getByRole("menuitem", { name: /^Saved?$/ }).click(); } else await page.getByRole("button", { name: "Saved", exact: true }).click();
    const folders = page.getByRole("dialog", { name: /folder$/ });
    await folders.getByRole("button", { name: /New folder/ }).click();
    await page.keyboard.type(`Folder ${width}`);
    await page.keyboard.press("Enter");
    await expect(folders).toHaveCount(0);
    await expect(width === 390 ? more : page.getByRole("button", { name: "Saved", exact: true })).toBeFocused();
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("the sorted column stays in a narrow window, and closing a row menu does not open a run", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.setViewportSize({ width: 1024, height: 768 });
  for (const [sort, name] of [["cost", "Cost"], ["errors", "Errors"], ["tokens", "Tokens"]]) {
    await page.goto(`${runPhantom.url}/runs?sort=${sort}`);
    await expect(page.getByRole("columnheader", { name: new RegExp(name!, "i") })).toHaveAttribute("aria-sort", "descending");
    expect(await page.locator("div:has(> [role=grid])").evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  }
  await rows(page).first().hover();
  await rows(page).first().getByRole("button", { name: /^Actions for/ }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await rows(page).nth(2).click({ position: { x: 120, y: 12 } });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page).toHaveURL(/\/runs\?sort=tokens$/);
  await rows(page).nth(2).click({ position: { x: 120, y: 12 } });
  await expect(page).toHaveURL(/\/runs\/[0-9a-f]{32}/);
});

test("Create regression case is readable in the run header and opens beside the run", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${runPhantom.url}/runs/${BROKEN}`);
    const create = page.getByRole("button", { name: "Create regression case" });
    await expect(create.getByText("Create regression case")).toBeInViewport({ ratio: 1 });
    const [first, last] = [await create.boundingBox(), await page.getByRole("button", { name: "More actions" }).boundingBox()];
    expect(Math.abs(first!.y - last!.y)).toBeLessThan(8);
    await create.click();
    await expect(page.getByRole("dialog", { name: "Create regression case" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/runs/${BROKEN}$`));
  }
});

test("on a phone only the list scrolls, never the page around it", async ({ page, runPhantom }) => {
  for (let index = 0; index < 40; index++) await postRun(runPhantom.url, { id: `c${String(index).padStart(31, "0")}`, agent: "shop_agent", input: `Order ${index}`, inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: HOUR + index * 60_000 });
  for (const width of [390, 820]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${runPhantom.url}/runs`);
    const list = page.locator("[data-run-cards]");
    await expect(list.locator("li").first()).toBeVisible();
    expect(await list.evaluate(element => { for (let above = element.parentElement; above; above = above.parentElement) if (above.scrollHeight > above.clientHeight + 1 && above !== document.documentElement) return above.className; return null; })).toBeNull();
  }
});

test("the highlight stays with its run, a menu closes with its row, and a failed list says so", async ({ page, runPhantom }) => {
  for (let index = 0; index < 40; index++) await postRun(runPhantom.url, { id: `d${String(index).padStart(31, "0")}`, agent: "shop_agent", input: `Order ${index}`, inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: HOUR + index * 60_000 });
  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("grid").focus();
  const id = await rows(page).first().getAttribute("data-run-id");
  await page.keyboard.press("Shift+F10");
  await postRun(runPhantom.url, { id: PRICEY, agent: "shop_agent", input: "Newest", inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: 1000 });
  await expect(page.getByRole("button", { name: "1 new run" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rows(page).first()).toHaveAttribute("data-run-id", PRICEY);
  await expect(page.locator("[role=row][data-active]")).toHaveAttribute("data-run-id", id!);
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.locator("div:has(> [role=grid])").evaluate(element => { element.scrollTop = 160; });
  await expect(page.getByRole("menu")).toHaveCount(0);
  // From the keyboard the highlighted run comes back into view with its menu.
  await page.locator("div:has(> [role=grid])").evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Open run" })).toBeFocused();
  await expect(page.locator(`[role=row][data-run-id="${id}"]`)).toBeInViewport();
  await page.keyboard.press("Escape");

  await page.goto(`${runPhantom.url}/runs?status=failed`);
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page.getByRole("textbox", { name: "Search runs" })).toBeFocused();
  await page.route(/\/api\/runs\?/, route => route.fulfill({ status: 500, json: { error: "Disk error" } }));
  await page.goto(`${runPhantom.url}/runs`);
  await expect(page.getByText("Runs not loaded")).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toHaveCount(0);
});

test("new runs come into view although a run further down is highlighted, and a deleted highlight moves once", async ({ page, runPhantom }) => {
  for (let index = 0; index < 45; index++) await postRun(runPhantom.url, { id: `e${String(index).padStart(31, "0")}`, agent: "shop_agent", input: `Order ${index}`, inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: HOUR + index * 60_000 });
  const fresh = (id: string) => postRun(runPhantom.url, { id, agent: "shop_agent", input: "Newest", inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: 1000 });
  await page.goto(`${runPhantom.url}/runs`);
  await expect(rows(page).first()).toBeVisible();
  for (let step = 0; step < 36; step++) await page.keyboard.press("j");
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  const highlighted = await page.locator("[role=row][data-active]").getAttribute("data-run-id");
  await fresh(PRICEY);
  await page.getByRole("button", { name: "1 new run" }).click();
  await expect(page.locator(`[role=row][data-run-id="${PRICEY}"]`)).toBeInViewport();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await page.keyboard.press("k");
  await page.keyboard.press("j");
  await expect(page.locator("[role=row][data-active]")).toHaveAttribute("data-run-id", highlighted!);
  await expect(page.locator("[role=row][data-active]")).toBeInViewport();

  expect((await page.request.delete(`${runPhantom.url}/api/runs/${highlighted}`)).ok()).toBe(true);
  await expect(page.locator(`[role=row][data-run-id="${highlighted}"]`)).toHaveCount(0);
  const next = await page.locator("[role=row][data-active]").getAttribute("data-run-id");
  await page.locator("div:has(> [role=grid])").evaluate(element => { element.scrollTop = 0; });
  await fresh(CHEAP);
  await expect(page.locator(`[role=row][data-run-id="${CHEAP}"]`)).toBeInViewport();
  await page.keyboard.press("k");
  await page.keyboard.press("j");
  await expect(page.locator("[role=row][data-active]")).toHaveAttribute("data-run-id", next!);
});

test("a normal run name is whole at every width", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  for (const width of [1440, 1280, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${runPhantom.url}/runs/${PRICEY}`);
    const title = page.locator("[data-run-header-title]").getByText("research_agent");
    await expect(title).toBeVisible();
    expect(await title.evaluate(element => element.scrollWidth - element.clientWidth), `at ${width}px`).toBeLessThanOrEqual(0);
  }
});

test.describe("touch", () => {
  test.use({ hasTouch: true });
  test("Save opens whole on a tablet, and the actions of a small phone share one row", async ({ page, runPhantom }) => {
    await seedThree(runPhantom.url);
    for (const width of [768, 834]) {
      await page.setViewportSize({ width, height: 1024 });
      await page.goto(`${runPhantom.url}/runs/${width === 768 ? BROKEN : PRICEY}`);
      await page.getByRole("button", { name: "Save", exact: true }).tap();
      await expect(page.getByRole("dialog", { name: /folder$/ })).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
    }
    for (const width of [390, 375, 360]) {
      await page.setViewportSize({ width, height: 667 });
      await page.goto(`${runPhantom.url}/runs/${CHEAP}`);
      const [create, more] = [page.getByRole("button", { name: "Create regression case" }), page.getByRole("button", { name: "More actions" })];
      await expect(create).toBeInViewport({ ratio: 1 });
      expect(Math.abs((await create.boundingBox())!.y - (await more.boundingBox())!.y), `at ${width}px`).toBeLessThan(8);
    }
  });
});

test("the buttons of a run stay in place on a phone while its replay setup is checked", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/agents", async route => { await held; await route.continue(); });
  await page.setViewportSize({ width: 360, height: 667 });
  await page.goto(`${runPhantom.url}/runs/${CHEAP}`);
  const create = page.getByRole("button", { name: "Create regression case" }), more = page.getByRole("button", { name: "More actions" }), wait = page.getByRole("status").filter({ hasText: "Checking agent replay setup" });
  await expect(wait).toHaveCount(1);
  const place = async () => [await create.boundingBox(), await more.boundingBox()].map(box => Math.round(box!.y));
  const before = await place();
  expect(Math.abs(before[0] - before[1])).toBeLessThan(8);
  release();
  await expect(wait).toHaveCount(0);
  expect(await place()).toEqual(before);
});

test("the words and the count of a choice work like its checkbox, by mouse and by touch", async ({ browser, page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  await page.getByRole("button", { name: "Status", exact: true }).click();
  await page.locator("label", { hasText: "Failed" }).click({ position: { x: 48, y: 16 } });
  await expect(page).toHaveURL(/status=failed$/);
  await page.locator("label", { hasText: "Completed" }).locator("span").last().click();
  await expect(page.getByRole("button", { name: "Status: 2 chosen" })).toBeVisible();
  await page.getByRole("button", { name: "Display" }).click();
  await page.locator("label", { hasText: "Steps" }).click({ position: { x: 48, y: 16 } });
  await expect(page.getByRole("group", { name: "Table display" }).getByRole("checkbox", { name: "Steps" })).toBeChecked();
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const small = await phone.newPage();
  await small.goto(`${runPhantom.url}/runs`);
  await small.getByRole("button", { name: "Filters" }).tap();
  await small.getByRole("button", { name: "Status", exact: true }).tap();
  await small.locator("label", { hasText: "Failed" }).tap({ position: { x: 48, y: 16 } });
  await expect(small).toHaveURL(/status=failed$/);
  await phone.close();
  // Search shows the input beside the name, so there too the ID waits until the row is in use.
  await page.goto(`${runPhantom.url}/search?q=billing`);
  const found = page.locator("[role=row][data-run-id]").first();
  await expect(found.locator("[data-run-input]")).toBeVisible();
  await expect(found.locator("[data-run-short-id]")).toBeHidden();
  await found.hover();
  await expect(found.locator("[data-run-short-id]")).toBeVisible();
});

test("closing a toolbar menu does not open the run under the pointer", async ({ browser, page, runPhantom }) => {
  await seedThree(runPhantom.url);
  await page.goto(`${runPhantom.url}/runs`);
  for (const name of ["Status", "Display"]) {
    await page.getByRole("button", { name, exact: true }).click();
    await rows(page).nth(1).click({ position: { x: 60, y: 12 } });
    await expect(page.getByRole("button", { name, exact: true })).toHaveAttribute("aria-expanded", "false");
    await expect(page).toHaveURL(/\/runs$/);
  }
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const small = await phone.newPage();
  await small.goto(`${runPhantom.url}/runs`);
  await small.getByRole("button", { name: "Filters" }).tap();
  await small.getByRole("button", { name: "Status", exact: true }).tap();
  const card = small.locator("[data-run-cards] li").last(), box = (await card.boundingBox())!;
  await small.touchscreen.tap(box.x + box.width - 12, box.y + box.height / 2);
  await expect(small.getByRole("button", { name: "Status", exact: true })).toHaveAttribute("aria-expanded", "false");
  await small.waitForTimeout(500);
  await expect(small).toHaveURL(/\/runs$/);
  await small.touchscreen.tap(box.x + box.width - 12, box.y + box.height / 2);
  await expect(small).toHaveURL(/\/runs\/[0-9a-f]{32}/);
  await phone.close();
});

test("every action of the More menu can be reached on a short phone", async ({ browser, runPhantom }) => {
  await seedThree(runPhantom.url);
  const phone = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
  const page = await phone.newPage();
  await page.goto(`${runPhantom.url}/runs/${CHEAP}`);
  await page.getByRole("button", { name: "More actions" }).tap();
  const menu = page.getByRole("menu", { name: "Run actions" });
  const box = (await menu.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(560);
  await menu.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(menu.getByRole("menuitem", { name: "Delete run" })).toBeInViewport({ ratio: 1 });
  await phone.close();
});

test("a slow press on another row's menu button opens that row's menu although runs are waiting", async ({ page, runPhantom }) => {
  for (let index = 0; index < 12; index++) await postRun(runPhantom.url, { id: `f${String(index).padStart(31, "0")}`, agent: "shop_agent", input: `Order ${index}`, inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: HOUR + index * 60_000 });
  await page.goto(`${runPhantom.url}/runs`);
  await rows(page).nth(1).hover();
  await rows(page).nth(1).getByRole("button", { name: /^Actions for/ }).click();
  await postRun(runPhantom.url, { id: PRICEY, agent: "shop_agent", input: "Newest", inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: 1000 });
  await expect(page.getByRole("button", { name: "1 new run" })).toBeVisible();
  const target = rows(page).nth(9), id = await target.getAttribute("data-run-id");
  await target.hover();
  await target.getByRole("button", { name: /^Actions for/ }).click({ delay: 400 });
  await expect(page.getByRole("menuitem", { name: "Open run" })).toHaveAttribute("href", new RegExp(`${id}$`));
  // Pressing the heading keeps the keyboard in the menu.
  await page.getByRole("menu").locator("p").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
});

for (const path of ["runs", "search"]) for (const slowdown of [1, 20]) test(`a press on a row further down opens that run in ${path}, with the CPU slowed ${slowdown} times`, async ({ page, runPhantom }) => {
  for (let index = 0; index < 40; index++) await postRun(runPhantom.url, { id: `f${String(index).padStart(31, "0")}`, agent: "shop_agent", input: `Order ${index}`, inputTokens: 10, outputTokens: 5, durationMs: 500, startedAgoMs: HOUR + index * 60_000 });
  await page.goto(`${runPhantom.url}/${path}`);
  await rows(page).nth(3).hover();
  await page.mouse.wheel(0, 300);
  const list = page.getByRole("grid").locator(".."), top = () => list.evaluate(element => element.scrollTop);
  await expect.poll(top).toBe(300);
  const box = (await list.boundingBox())!, x = box.x + box.width * .6, y = box.y + box.height / 2;
  const under = () => page.evaluate(([left, down]) => document.elementFromPoint(left, down)?.closest("[data-run-id]")?.getAttribute("data-run-id"), [x, y]);
  await page.mouse.move(x, y);
  const id = await under();
  const browser = await page.context().newCDPSession(page);
  await browser.send("Emulation.setCPUThrottlingRate", { rate: slowdown });
  await page.mouse.down();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await top()).toBe(300);
  expect(await under()).toBe(id);
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`/${path}/${id}$`));
  await browser.send("Emulation.setCPUThrottlingRate", { rate: 1 });
});

test("row text stays in the middle of its row on a touch tablet", async ({ browser, runPhantom }) => {
  await seedThree(runPhantom.url);
  const tablet = await browser.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });
  const page = await tablet.newPage();
  await page.goto(`${runPhantom.url}/runs`);
  const row = (await rows(page).first().boundingBox())!, name = (await rows(page).first().locator("[data-run-name]").boundingBox())!;
  expect(Math.abs(row.y + row.height / 2 - (name.y + name.height / 2))).toBeLessThan(2);
  await tablet.close();
});

test("many folders can be scrolled on a phone, and a run without input shows its ID", async ({ page, runPhantom }) => {
  await seedThree(runPhantom.url);
  for (let index = 0; index < 14; index++) expect((await page.request.post(`${runPhantom.url}/api/saved-runs/folders`, { data: { name: `Folder ${index}` } })).ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto(`${runPhantom.url}/runs/${CHEAP}`);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Save", exact: true }).click();
  const folders = page.getByRole("dialog", { name: /folder$/ }), box = (await folders.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(664);
  await folders.getByRole("button", { name: "Remove from saved" }).scrollIntoViewIfNeeded();
  await expect(folders.getByRole("button", { name: "Remove from saved" })).toBeInViewport({ ratio: 1 });

  const bare = "a1000000000000000000000000000009", at = String(BigInt(Date.now()) * 1_000_000n);
  await fetch(`${runPhantom.url}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: bare, spanId: spanHex(1), name: "bare", startTimeUnixNano: at, endTimeUnixNano: at, status: { code: 1 }, attributes: [{ key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } }] }] }] }] }) });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${runPhantom.url}/runs`);
  await expect(page.locator(`[role=row][data-run-id="${bare}"] [data-run-short-id]`)).toBeVisible();
  await expect(page.locator(`[role=row][data-run-id="${CHEAP}"] [data-run-short-id]`)).toBeHidden();
});
