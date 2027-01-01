import type { APIRequestContext } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { sendRun, type SpanInput } from "./everyday-fixture";
import { expect, test, REPO_ROOT_PATH } from "./fixtures";

const runId = (index: number) => (0x5ea000 + index).toString(16).padStart(32, "0");
const row = (index: number) => `[data-run-id="${runId(index)}"]`;
const evidencePath = path.join(REPO_ROOT_PATH, "output/playwright/research-search");

async function seedSearchRuns(request: APIRequestContext, url: string, count = 3, offset = 0, model?: string) {
  const base = Date.now() - 60_000;
  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const spans = Array.from({ length: count }, (_, position) => {
    const index = position + offset;
    const start = base - index * 1000;
    return {
      traceId: runId(index), spanId: runId(index).slice(-16), name: `Search fixture ${index}`,
      startTimeUnixNano: String(BigInt(start) * 1_000_000n),
      endTimeUnixNano: String(BigInt(start + 100) * 1_000_000n),
      status: { code: index === 1 ? 2 : 1 },
      attributes: [
        attribute("ai.operationId", "ai.generateText"),
        attribute("ai.telemetry.metadata.runphantom.eventName", `Search fixture ${index}`),
        attribute("ai.prompt", JSON.stringify({ messages: [{ role: "user", content: index === 0 ? "amber-only request" : "Shared request" }] })),
        attribute("ai.response.text", index === 1 ? "cobalt-only payload response" : "Shared response"),
        attribute("gen_ai.request.model", model ?? (index === 1 ? "model-beta" : "model-alpha")),
        attribute("gen_ai.provider.name", index === 1 ? "anthropic" : "openai"),
      ],
    };
  });
  const response = await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(response.ok(), `Seed search traces (HTTP ${response.status()})`).toBe(true);
}

for (const width of [1366, 1440]) {
  test(`the results name the run, its input and its model on a laptop of ${width} px`, async ({ page, request, runPhantom }) => {
    await page.setViewportSize({ width, height: 900 });
    for (const [offset, model, label] of [[0, "model-alpha", "model-alpha"], [3, "claude-sonnet-4-5-20250929", "claude-sonnet-4-5"]] as const) {
      await seedSearchRuns(request, runPhantom.url, 3, offset, model);
      for (const path of ["/search", "/search?q=request"]) {
        await page.goto(runPhantom.url + path);
        const first = page.getByRole("grid", { name: "Matching runs", exact: true }).locator(row(offset));
        const shown = first.getByText(label, { exact: true }), input = first.locator("[data-run-input]"), name = first.locator("[data-run-name]");
        await expect(shown, `${path} with ${model}`).toBeVisible();
        expect(await shown.evaluate(element => element.scrollWidth - element.clientWidth), `${path}: the whole model`).toBe(0);
        expect(await name.evaluate(element => element.scrollWidth - element.clientWidth), `${path}: the whole name`).toBe(0);
        expect((await input.boundingBox())!.width, `${path}: room for the input`).toBeGreaterThan(50);
        await expect(first.locator("[data-run-short-id]")).toBeHidden();
        expect(await first.evaluate(element => { const list = element.closest('[role="grid"]')!.parentElement!; return list.scrollWidth - list.clientWidth; }), path).toBe(0);
      }
    }
  });
}

const longModelCall: SpanInput = { id: "model", parent: "root", name: "chat", kind: "model", at: 0, attributes: { "gen_ai.request.model": "claude-sonnet-4-5-20250929", "gen_ai.response.model": "claude-sonnet-4-5-20250929" } };
const threeFailedSteps = [1, 2, 3].map((step): SpanInput => ({ id: `refund${step}`, parent: "root", name: "issue_refund", kind: "tool", at: step * 100, error: "Payment service returned 503." }));

for (const [ended, widths] of [["Run failed", [1280, 1366]], ["Completion unavailable", [1366, 1440]]] as const) {
  for (const width of widths) {
    test(`a run with "${ended}" says how many steps failed at ${width} px`, async ({ page, runPhantom: { url } }) => {
      const root: SpanInput = { id: "root", name: "support_agent", kind: "agent", at: 0, ms: 5_000, ...(ended === "Run failed" && { error: "The refund failed." }) };
      await sendRun(url, runId(0), 60_000, [root, longModelCall, ...threeFailedSteps]);
      if (ended === "Completion unavailable") await page.route("**/api/runs**", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replaceAll('"capture_completion":null', '"capture_completion":"unavailable"') });
      });
      await page.setViewportSize({ width, height: 900 });
      for (const path of ["/search", "/search?q=refund"]) {
        await page.goto(url + path);
        await expect(page.locator(row(0)).getByText(ended, { exact: true }), path).toBeVisible();
        await expect(page.locator(row(0)).getByTitle("3 steps ended in an error"), path).toBeInViewport({ ratio: 1 });
      }
    });
  }
}

for (const width of [1024, 1280, 1366]) {
  test(`an unfinished run keeps its error count at ${width} px`, async ({ page, runPhantom: { url } }) => {
    await sendRun(url, runId(0), 60_000, [longModelCall, ...threeFailedSteps]);
    await page.setViewportSize({ width, height: 900 });
    for (const [minutes, label] of [[2, "Run quiet · 3 errors"], [120, "Run interrupted · 3 errors"]] as const) {
      await page.clock.setFixedTime(Date.now() + minutes * 60_000);
      for (const path of ["/search", "/search?q=refund"]) {
        await page.goto(url + path);
        const status = page.locator(row(0)).getByText(label, { exact: true });
        await expect(status, path).toBeVisible();
        expect(await status.evaluate(element => element.scrollWidth - element.clientWidth), `${path}: the whole "${label}"`).toBe(0);
      }
    }
  });
}

test("results open as a table; a new query moves an open run to a matching one", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/search`);
  const grid = page.getByRole("grid", { name: "Matching runs", exact: true });
  await expect(grid.locator(row(0))).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search$`));
  await grid.locator(row(0)).click();
  await expect(page).toHaveURL(new RegExp(`/search/${runId(0)}$`));
  await page.getByRole("textbox", { name: "Search captured runs", exact: true }).fill("cobalt-only");
  await expect(page.locator("[data-run-id]")).toHaveCount(1);
  await expect(page).toHaveURL(new RegExp(`/search/${runId(1)}\\?q=cobalt-only$`));
  await page.getByRole("textbox", { name: "Search captured runs", exact: true }).fill("no-run-has-this-zz");
  await expect(page.getByText("No matching runs", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search\\?q=no-run-has-this-zz$`));
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveCount(0);
});

test("search finds payload-only evidence and persists filters through a direct link", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/search`);
  await expect(page.locator(row(0))).toBeVisible();
  await page.getByRole("textbox", { name: "Search captured runs", exact: true }).fill("cobalt-only");
  await expect(page.locator(row(1))).toBeVisible();
  await expect(page.locator("[data-run-id]")).toHaveCount(1);
  await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("failed");
  await page.getByLabel("Model", { exact: true }).fill("model-beta");
  await page.getByLabel("Provider", { exact: true }).fill("anthropic");
  await expect(page.getByRole("status").filter({ hasText: "1 run loaded" })).toBeVisible();
  await page.locator(row(1)).click();
  await expect(page).toHaveURL(new RegExp(`/search/${runId(1)}\\?`));
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Search captured runs", { exact: true })).toHaveValue("cobalt-only");
  await expect(page.getByLabel("Provider", { exact: true })).toHaveValue("anthropic");
  await expect(page.locator(row(1))).toBeVisible();
  await page.getByText("Filters · 3 on", { exact: true }).click();
  await page.getByLabel("Provider", { exact: true }).fill("openai");
  await expect(page.getByText("No matching runs", { exact: true })).toBeVisible();
  // The detail pane never shows a run that is not in the current results.
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(/\/search\?/);
  mkdirSync(evidencePath, { recursive: true });
  await page.screenshot({ path: path.join(evidencePath, "desktop-filtered-detail.png"), fullPage: true });
});

test("search loads another server page without duplicates and opens an older direct link", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url, 55);
  await page.goto(`${runPhantom.url}/search`);
  // The results table renders only the rows in view, so the loaded count is read from the status line.
  await expect(page.getByRole("status").filter({ hasText: "50 runs loaded; more available" })).toBeVisible();
  await expect(page.getByRole("grid", { name: "Matching runs", exact: true })).toHaveAttribute("aria-rowcount", "51");
  await page.getByRole("button", { name: "Load more runs", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: /^55 runs loaded$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Load more runs", exact: true })).toHaveCount(0);
  await page.getByRole("grid", { name: "Matching runs", exact: true }).locator("..").evaluate(element => element.scrollTo(0, element.scrollHeight));
  await expect(page.locator(row(54))).toBeVisible();
  await page.goto(`${runPhantom.url}/search/${runId(54)}?q=Search+fixture+54`);
  await expect(page.locator(row(54))).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search/${runId(54)}\\?q=Search\\+fixture\\+54$`));
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await expect(page.getByText("Search fixture 54", { exact: true }).first()).toBeVisible();
  // A direct link to a run outside the results opens the first result instead.
  await page.goto(`${runPhantom.url}/search/${runId(54)}?q=cobalt-only`);
  await expect(page.locator(row(1))).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search/${runId(1)}\\?q=cobalt-only$`));
  await expect(page.getByText("Search fixture 1", { exact: true }).first()).toBeVisible();
});

test("searching error finds the failed run, explains the match and opens it", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/search?q=error`);
  await expect(page.locator("[data-run-id]")).toHaveCount(1);
  const failed = page.locator(row(1));
  await expect(failed.locator('[data-run-match="failed_span"]')).toContainText("Failed step: Search fixture 1");
  await expect(failed.locator('[data-run-match="failed_span"]')).toContainText("cobalt-only payload response");
  await expect(failed.locator('[data-run-list-status="failed"]')).toBeVisible();
  await failed.click();
  await expect(page).toHaveURL(new RegExp(`/search/${runId(1)}\\?q=error$`));
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Search captured runs", exact: true }).fill("amber");
  const amber = page.locator(row(0)).locator('[data-run-match="input"]');
  await expect(amber.locator("mark")).toHaveText("amber");
  await expect(page).toHaveURL(new RegExp(`/search/${runId(0)}\\?q=amber$`));
});

test("the results table explains each match, remembers searches and opens from the keyboard", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/search`);
  await page.getByRole("group", { name: "Find failures", exact: true }).getByRole("button", { name: "error", exact: true }).click();
  await expect(page).toHaveURL(/\/search\?q=error$/);
  const grid = page.getByRole("grid", { name: "Matching runs", exact: true });
  await expect(grid.locator(row(1)).locator('[data-run-match="failed_span"]')).toContainText("Failed step: Search fixture 1");
  await expect(page.getByText("Most relevant first", { exact: true })).toBeVisible();
  await page.getByLabel("Search captured runs", { exact: true }).press("Enter");
  await expect(page.getByLabel("Recent searches", { exact: true })).toContainText("error");
  await grid.focus();
  await expect(grid.locator(row(1))).toHaveAttribute("data-active", "true");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/search/${runId(1)}\\?q=error$`));
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "All results", exact: true }).click();
  await expect(page).toHaveURL(/\/search\?q=error$/);
  await expect(grid.locator(row(1))).toBeVisible();
});

test("fast typing keeps every letter, each result shows its input, and Enter moves on to the results", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/search`);
  const box = page.getByLabel("Search captured runs", { exact: true }), grid = page.getByRole("grid", { name: "Matching runs", exact: true });
  await expect(grid.locator(row(0)).locator("[data-run-input]")).toHaveText("amber-only request");
  await box.focus();
  await page.keyboard.type("amber-only request");
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue("amber-only request");
  await expect(page).toHaveURL(/q=amber-only\+request$/);
  await expect(grid).toBeFocused();
  await expect(grid.locator("[data-run-id]")).toHaveCount(1);
  await page.keyboard.press("j");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/search/${runId(0)}\\?q=amber-only\\+request$`));

  await page.goto(`${runPhantom.url}/runs`);
  const filter = page.getByLabel("Search runs", { exact: true });
  await filter.fill("Shared");
  await filter.press("Enter");
  await expect(page.getByRole("grid", { name: "Runs", exact: true })).toBeFocused();
  await expect(filter).toHaveValue("Shared");

  // Editing the text again takes the Enter back, also when the text ends up the same.
  await page.goto(`${runPhantom.url}/runs`);
  await expect(page.getByRole("grid", { name: "Runs", exact: true })).toBeVisible();
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/runs\?.*q=Shared/, async route => { await held; await route.continue(); });
  await filter.fill("Shared");
  await filter.press("Enter");
  await page.keyboard.type(" x");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  release();
  await expect(page.getByText(/^2 matching runs$/).first()).toBeVisible();
  await expect(filter).toBeFocused();
  await page.unrouteAll({ behavior: "wait" });

  // Without a result there is nowhere to go, so the next key must still reach the field.
  for (const [path, field] of [["/runs", filter], ["/search", box]] as const) {
    await page.goto(`${runPhantom.url}${path}`);
    await field.fill("nothing matches");
    await field.press("Enter");
    await expect(page.getByText("No matching runs", { exact: true }).or(page.getByText("No runs match these filters", { exact: true })).first()).toBeVisible();
    await page.keyboard.type("gr");
    await expect(field).toHaveValue("nothing matchesgr");
  }
});

test("search distinguishes loading, failures, empty workspace, and no matching results", async ({ page, request, runPhantom }) => {
  let failSearch = true;
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
  await page.route("**/api/runs/search?*", async (route) => {
    if (!failSearch) return route.continue();
    await responseGate;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Search capacity is busy. Retry shortly." }) });
  });
  await page.goto(`${runPhantom.url}/search`);
  await expect(page.getByRole("status").filter({ hasText: "Searching local traces" })).toBeVisible();
  await expect(page.getByText("No captured runs yet", { exact: true })).toHaveCount(0);
  releaseResponse();
  await expect(page.getByRole("alert")).toContainText("Search capacity is busy");
  await expect(page.getByText("No captured runs yet", { exact: true })).toHaveCount(0);
  failSearch = false;
  await page.getByRole("button", { name: "Retry search" }).click();
  await expect(page.getByText("No captured runs yet", { exact: true })).toBeVisible();
  await seedSearchRuns(request, runPhantom.url);
  await expect(page.locator(row(0))).toBeVisible();
  await page.getByLabel("Search captured runs", { exact: true }).fill("nothing matches this phrase");
  await expect(page.getByText("No matching runs", { exact: true })).toBeVisible();
  await expect(page.getByText("No captured runs yet", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear all filters" }).click();
  await expect(page.locator("[data-run-id]")).toHaveCount(3);
});

test("search ignores late query responses and refreshes matching ingested traces", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  let releaseOld!: () => void;
  let oldHandled!: () => void;
  const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
  const handled = new Promise<void>((resolve) => { oldHandled = resolve; });
  await page.route("**/api/runs/search?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("q") !== "amber-only") return route.continue();
    const response = await route.fetch();
    await oldGate;
    try { await route.fulfill({ response }); } finally { oldHandled(); }
  });
  await page.goto(`${runPhantom.url}/search`);
  await expect(page.locator(row(0))).toBeVisible();
  const oldRequest = page.waitForRequest((req) => new URL(req.url()).pathname === "/api/runs/search" && new URL(req.url()).searchParams.get("q") === "amber-only");
  await page.getByLabel("Search captured runs", { exact: true }).fill("amber-only");
  await oldRequest;
  await page.getByLabel("Search captured runs", { exact: true }).fill("cobalt-only");
  await expect(page.locator(row(1))).toBeVisible();
  await expect(page.locator("[data-run-id]")).toHaveCount(1);
  releaseOld();
  await handled;
  await expect(page.locator(row(0))).toHaveCount(0);
  await expect(page.getByLabel("Search captured runs", { exact: true })).toHaveValue("cobalt-only");
  await page.getByLabel("Search captured runs", { exact: true }).fill("Search fixture 9");
  await expect(page.getByText("No matching runs", { exact: true })).toBeVisible();
  await seedSearchRuns(request, runPhantom.url, 1, 9);
  await expect(page.locator(row(9))).toBeVisible();
  await expect(page.locator("[data-run-id]")).toHaveCount(1);
});

test("mobile search keeps direct links and keyboard controls usable", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${runPhantom.url}/search/${runId(1)}?q=cobalt-only`);
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await expect(page.getByLabel("Search captured runs", { exact: true })).toBeHidden();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await page.getByRole("tab", { name: "Span Tree", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/search/${runId(1)}/spans\\?q=cobalt-only`));
  await page.locator("[data-span-row]").first().click();
  expect(new URL(page.url()).searchParams.get("q")).toBe("cobalt-only");
  // On a phone the step opens as a full-screen sheet that covers the run.
  await page.getByRole("button", { name: "Back to span list", exact: true }).click();
  await page.getByRole("button", { name: "Back to search", exact: true }).click();
  const search = page.getByLabel("Search captured runs", { exact: true });
  await expect(search).toBeVisible();
  await expect(search).toHaveValue("cobalt-only");
  await expect(page.locator(row(1))).toBeVisible();
  await page.getByText("Filters", { exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Status", exact: true })).toBeVisible();
  await expect(page.getByLabel("Model", { exact: true })).toBeVisible();
  const bounds = await page.getByLabel("Search results", { exact: true }).boundingBox();
  expect(bounds!.width).toBeGreaterThan(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(page.locator("[data-run-id]")).toHaveCount(3);
  mkdirSync(evidencePath, { recursive: true });
  await page.screenshot({ path: path.join(evidencePath, "mobile-search-filters.png"), fullPage: true });
});

test("mobile search returns a deep link outside the results to the result list", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${runPhantom.url}/search/${runId(999)}`);
  await expect(page.getByText("No captured runs yet", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search$`));
  await expect(page.getByText("Trace not found", { exact: true })).toHaveCount(0);
  await page.getByRole("main").getByRole("link", { name: "Connect an agent", exact: true }).click();
  await expect(page).toHaveURL(/\/connect$/);
  await expect(page.getByRole("heading", { name: "Connect an agent", level: 1 })).toBeVisible();
});

test("search preserves filters through invalid span routes and external span navigation", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url);
  const base = `${runPhantom.url}/search/${runId(0)}`;
  const filters = "?q=amber-only&model=model-alpha&provider=openai";
  await page.goto(`${base}/span/missing-span${filters}`);
  await expect(page).toHaveURL(`${base}/spans${filters}`);
  await expect(page.getByLabel("Search captured runs", { exact: true })).toHaveValue("amber-only");
  await page.goto(`${base}/convo${filters}`);
  await expect(page).toHaveURL(`${base}${filters}`);
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toBeVisible();
  await page.evaluate((spanId) => window.dispatchEvent(new CustomEvent("runphantom:deep-link-span", { detail: { spanId } })), runId(0).slice(-16));
  await expect(page).toHaveURL(`${base}/span/${runId(0).slice(-16)}${filters}`);
  await expect(page.getByLabel("Model", { exact: true })).toHaveValue("model-alpha");
  await expect(page.getByLabel("Provider", { exact: true })).toHaveValue("openai");
});

test("an imported trace older than the loaded page stays open, with or without a query", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url, 55);
  const trace = (importedId: string, name: string) => ({ name: "old-import.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({
    run: { id: importedId, name: "old-import", event_name: name, display_name: name, started_at: 1000, last_updated_at: 1100 },
    spans: [{ id: `${importedId}-span`, run_id: importedId, name: "old_step", span_type: "TOOL_CALL", status: "OK",
      input_payload: '{"note":"old import"}', output_payload: '{"ok":true}', start_time_ms: 1000, end_time_ms: 1100, duration_ms: 100 }],
    liveEvents: [] })) });
  const importAndSettle = async (importedId: string, name: string) => {
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/runs/search", { timeout: 15_000 });
    await page.getByLabel("Import trace file", { exact: true }).setInputFiles(trace(importedId, name));
    await refreshed;
    await expect(page.getByRole("status").filter({ hasText: /loaded/ })).toBeVisible();
  };

  await page.goto(`${runPhantom.url}/search`);
  await expect(page.getByRole("status").filter({ hasText: "50 runs loaded; more available" })).toBeVisible();
  await importAndSettle("imported-old-checkout", "Imported old checkout");
  await expect(page).toHaveURL(/\/search\/imported-old-checkout$/);
  await expect(page.getByText("Imported old checkout", { exact: true }).first()).toBeVisible();
  await expect(page.locator(`[data-run-id="imported-old-checkout"]`)).toHaveCount(0);

  await page.goto(`${runPhantom.url}/search?q=cobalt-only`);
  await expect(page.locator(row(1))).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/search\\?q=cobalt-only$`));
  await importAndSettle("imported-old-refund", "Imported old refund");
  await expect(page).toHaveURL(/\/search\/imported-old-refund\?q=cobalt-only$/);
  await expect(page.getByText("Imported old refund", { exact: true }).first()).toBeVisible();

  // Changing the query releases the imported run back to the results rule.
  await page.getByRole("textbox", { name: "Search captured runs", exact: true }).fill("amber-only");
  await expect(page).toHaveURL(new RegExp(`/search/${runId(0)}\\?q=amber-only$`));
});

test("runs whose ids hold commas or run to 1024 characters are found and listed with their facts", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url, 3);
  const ids = ["imported,with,commas", `imported-long-${"q".repeat(1010)}`];
  expect(ids[1]).toHaveLength(1024);
  for (const id of ids) {
    const at = Date.now() - 5_000;
    const imported = await request.post(`${runPhantom.url}/api/import-run`, { data: {
      run: { id, name: "odd-id", event_name: "Odd id import", display_name: "Odd id import", started_at: at, last_updated_at: at + 100 },
      spans: [{ id: `${id.slice(0, 40)}-span`, run_id: id, name: "ledger_lookup", span_type: "TOOL_CALL", status: "ERROR",
        input_payload: '{"note":"saffron-marker"}', output_payload: '{"error":"saffron-marker timeout"}', start_time_ms: at, end_time_ms: at + 100, duration_ms: 100 }],
      liveEvents: [] } });
    expect(imported.ok(), `Import ${id.slice(0, 24)} (HTTP ${imported.status()})`).toBe(true);
  }
  await page.goto(`${runPhantom.url}/search`);
  await expect(page.getByRole("status").filter({ hasText: "5 runs loaded" })).toBeVisible();
  await expect(page.getByText("Search unavailable")).toHaveCount(0);
  for (const id of ids) await expect(page.locator(`[data-run-id="${id}"]`)).toBeVisible();

  await page.goto(`${runPhantom.url}/search?q=saffron-marker`);
  await expect(page.getByRole("status").filter({ hasText: "2 runs loaded" })).toBeVisible();
  for (const id of ids) {
    const result = page.locator(`[data-run-id="${id}"]`);
    await expect(result).toContainText("Odd id import");
    await expect(result.locator("[data-run-list-status]")).toHaveAttribute("data-run-list-status", "failed");
    await expect(result.locator("[data-run-match]")).toBeVisible();
  }
  await expect(page.locator("[data-search-facts-unavailable]")).toHaveCount(0);
});

test("a failed run-facts lookup still lists every search result, with facts shown as unknown", async ({ page, request, runPhantom }) => {
  await seedSearchRuns(request, runPhantom.url, 3);
  await page.route(url => url.pathname === "/api/runs" && url.searchParams.has("ids"), route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Run list unavailable" }) }));
  await page.goto(`${runPhantom.url}/search?q=cobalt-only`);
  await expect(page.locator(row(1))).toBeVisible();
  await expect(page.getByText("Search unavailable")).toHaveCount(0);
  await expect(page.locator("[data-search-facts-unavailable]")).toContainText("Run details could not be loaded");
  await expect(page.locator(row(1)).locator('[role="gridcell"]').filter({ hasText: "—" }).first()).toBeVisible();
});

test("search import reports malformed and oversized files before contacting the server", async ({ page, runPhantom }) => {
  let imports = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/import-run") imports++; });
  await page.goto(`${runPhantom.url}/search`);
  const file = page.getByLabel("Import trace file", { exact: true });
  await file.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("{broken") });
  await expect(page.getByRole("alert")).toContainText("This file is not valid JSON.");
  await file.setInputFiles({ name: "oversized.json", mimeType: "application/json", buffer: Buffer.alloc(10 * 1024 * 1024 + 1, " ") });
  await expect(page.getByRole("alert")).toContainText("smaller than 10 MiB");
  expect(imports).toBe(0);
  await expect(page.getByRole("button", { name: "Import trace", exact: true })).toBeEnabled();
  await expect(page.getByLabel("Search captured runs", { exact: true })).toBeVisible();
});
