import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./fixtures";

async function capture(request: APIRequestContext, url: string, id: string, name: string, status: "ERROR" | "OK" = "ERROR") {
  const result = await request.post(`${url}/api/import-run`, { data: {
    format: "runphantom-trace/v1",
    run: { id, name, started_at: 1, last_updated_at: 2 },
    spans: [{ id: "response", run_id: id, name: "Agent response", span_type: "AGENT_ROOT", status,
      input_payload: `Input for ${id}`, output_payload: `Reply from ${id}`, attributes: "{}",
      start_time_ms: 1, end_time_ms: 2, duration_ms: 1 }],
    liveEvents: [], annotations: [],
  } });
  expect(result.status()).toBe(200);
}

async function queue(request: APIRequestContext, url: string) {
  const result = await request.post(`${url}/api/review-queues`, { data: { name: "Refund audit" } });
  expect(result.status()).toBe(201);
  return (await result.json()).id as string;
}

test("searching for another run clears the previous run and span before a manual addition", async ({ page, request, runPhantom: { url } }, testInfo) => {
  const id = await queue(request, url);
  await capture(request, url, "source-a", "Checkout charge");
  await capture(request, url, "source-b", "Ticket adjustment");
  await page.goto(`${url}/review-queues?queueId=${id}`);
  const run = page.getByRole("combobox", { name: "Source run", exact: true });
  const span = page.getByRole("combobox", { name: "Response span", exact: true });
  const add = page.getByRole("button", { name: "Add to queue", exact: true });
  await run.selectOption("source-a");
  await span.selectOption("response");
  await expect(add).toBeEnabled();
  await page.getByRole("textbox", { name: "Find a source run" }).fill("adjustment");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(run.getByRole("option", { name: /Checkout charge/ })).toHaveCount(0);
  await expect(run.getByRole("option", { name: /Ticket adjustment/ })).toHaveCount(1);
  await expect(run).toHaveValue("");
  await expect(span).toHaveValue("");
  await expect(add).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("source-search.png"), fullPage: true });
  await run.selectOption("source-b");
  await add.click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Reply from source-b");
  const items = await (await request.get(`${url}/api/review-queues/${id}/items`)).json();
  expect(items.items.map((row: { name: string }) => row.name)).toEqual(["Ticket adjustment"]);
});

test("a linked run waits for an explicit queue and confirmation", async ({ page, request, runPhantom: { url } }) => {
  const id = await queue(request, url);
  await capture(request, url, "refund-a", "Refund denied");
  await page.goto(`${url}/review-queues?runId=refund-a`);
  const linked = page.getByRole("region", { name: "Review this run" });
  await expect(linked).toContainText("refund-a");
  await expect(linked.getByRole("combobox", { name: "Review queue" }).getByRole("option", { selected: true })).toHaveText("Refund audit");
  await page.getByRole("button", { name: "Open queue Refund audit" }).click();
  await expect(page.getByRole("combobox", { name: "Source run", exact: true })).toHaveValue("refund-a");
  const list = await (await request.get(`${url}/api/review-queues/${id}/items`)).json();
  expect(list.items).toHaveLength(0);
  await page.getByRole("button", { name: "Add to queue", exact: true }).click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Reply from refund-a");
  await page.goto(`${url}/review-queues?queueId=${id}&runId=gone`);
  await expect(page.getByRole("alert")).toContainText("The linked run is unavailable");
  await expect(page.getByRole("button", { name: "Add to queue", exact: true })).toBeDisabled();
});

test("sampling makes a deliberate subset of drafts, then a human approves and promotes one", async ({ page, request, runPhantom: { url } }, testInfo) => {
  const id = await queue(request, url);
  const dataset = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Refund regressions" } })).json();
  await capture(request, url, "declined", "Refund declined");
  await capture(request, url, "duplicate", "Duplicate refund");
  await capture(request, url, "complete", "Refund processed", "OK");
  await page.goto(`${url}/review-queues?queueId=${id}`);
  const toggle = page.getByRole("button", { name: "Sample recent runs" });
  await toggle.focus();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const pane = page.getByRole("region", { name: "Sample recent runs" });
  const preview = pane.getByRole("button", { name: "Preview sample" });
  await preview.click();
  await expect(pane).toContainText("3 checked · 2 in scope · 2 sampled");
  await expect(pane.getByRole("checkbox")).toHaveCount(2);
  await expect(pane.getByRole("link", { name: "Open run Duplicate refund" })).toHaveAttribute("href", "/runs/duplicate");
  await expect(pane).not.toContainText("Reply from");
  await pane.getByLabel("Runs to sample").selectOption("finished");
  await expect(pane.getByRole("checkbox")).toHaveCount(0);
  await preview.click();
  await expect(pane.getByRole("checkbox")).toHaveCount(3);
  await pane.getByLabel("Runs to sample").selectOption("errors");
  await preview.click();
  await pane.getByRole("checkbox", { name: /Refund declined/ }).press("Space");
  const add = pane.getByRole("button", { name: "Add 1 draft", exact: true });
  await expect(add).toBeEnabled();
  const stored = async () => (await (await request.get(`${url}/api/review-queues/${id}/items`)).json()).items;
  expect(await stored()).toHaveLength(0);
  await pane.screenshot({ path: testInfo.outputPath("sample-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => pane.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await pane.screenshot({ path: testInfo.outputPath("sample-mobile.png"), animations: "disabled" });
  await add.click();
  await expect(pane).toContainText("Added 1 draft.");
  expect(await stored()).toMatchObject([{ name: "Duplicate refund", state: "draft" }]);
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Reply from duplicate");
  await preview.click();
  await expect(pane).toContainText("1 already queued");
  await expect(pane.getByRole("checkbox", { name: /Duplicate refund/ })).toHaveCount(0);
  await toggle.click();
  await page.getByRole("textbox", { name: /Expected output \(required\)/ }).fill("Refunded once");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.poll(stored).toMatchObject([{ state: "approved" }]);
  await page.getByRole("combobox", { name: "Destination dataset", exact: true }).selectOption(dataset.datasetId);
  await page.getByRole("button", { name: "Add approved items to dataset", exact: true }).click();
  await expect(page.getByRole("region", { name: "Dataset promotion" })).toContainText("Saved revision 2");
  const revision = await (await request.get(`${url}/api/evaluations/datasets/${dataset.datasetId}?version=2`)).json();
  expect(revision.cases).toMatchObject([{ sourceOutput: "Reply from duplicate", rules: [{ value: "Refunded once" }] }]);
  expect(await stored()).toMatchObject([{ state: "promoted" }]);
});

test("a visible watch takes updated failures only and stops at the chosen cap", async ({ page, request, runPhantom: { url } }, testInfo) => {
  const id = await queue(request, url);
  await capture(request, url, "historic", "Previously failed");
  await page.goto(`${url}/review-queues?queueId=${id}`);
  await page.getByRole("button", { name: "Sample recent runs" }).click();
  const pane = page.getByRole("region", { name: "Sample recent runs" });
  await pane.getByLabel("Draft limit").selectOption("1");
  await pane.getByRole("button", { name: "Preview sample" }).click();
  await expect(pane).toContainText("Previously failed");
  await pane.getByRole("button", { name: "Watch updates" }).click();
  await expect(pane).toContainText("Watching updates · 0 of 1 draft added");
  await expect(pane.getByRole("button", { name: "Stop watching" })).toBeFocused();
  await expect(pane.getByLabel("Draft limit")).toBeDisabled();
  await pane.screenshot({ path: testInfo.outputPath("watch-desktop.png"), animations: "disabled" });
  await capture(request, url, "succeeded", "Refund completed", "OK");
  await capture(request, url, "incoming", "New refund failure");
  await expect(pane).toContainText("Draft limit reached.", { timeout: 15000 });
  await expect(pane.getByRole("button", { name: "Preview sample" })).toBeFocused();
  await expect(pane.getByRole("button", { name: "Stop watching" })).toHaveCount(0);
  await expect(pane.getByLabel("Draft limit")).toBeEnabled();
  await capture(request, url, "later", "Later refund failure");
  await pane.getByRole("button", { name: "Preview sample" }).click();
  await expect(pane).toContainText("Later refund failure");
  const result = await (await request.get(`${url}/api/review-queues/${id}/items`)).json();
  expect(result.items).toMatchObject([{ name: "New refund failure", state: "draft" }]);
});

test("stopping or leaving during a slow watch preview cancels the pending write", async ({ page, request, runPhantom: { url } }) => {
  const id = await queue(request, url);
  const other = await (await request.post(`${url}/api/review-queues`, { data: { name: "Delivery audit" } })).json();
  await page.goto(`${url}/review-queues?queueId=${id}`);
  const pane = page.getByRole("region", { name: "Sample recent runs" });
  await page.getByRole("button", { name: "Sample recent runs" }).click();
  let submissions = 0;
  page.on("request", req => { if (req.url().endsWith("/intake")) submissions++; });
  for (const reason of ["stop", "switch"]) {
    await pane.getByRole("button", { name: "Preview sample" }).click();
    await pane.getByRole("button", { name: "Watch updates" }).click();
    const endpoint = `**/api/review-queues/${id}/intake/preview`;
    let release!: () => void, started!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const intercepted = new Promise<void>(resolve => { started = resolve; });
    await page.route(endpoint, async route => {
      const response = await route.fetch();
      started();
      await barrier;
      await route.fulfill({ response });
    }, { times: 1 });
    await capture(request, url, reason, "Delayed " + reason);
    await intercepted;
    if (reason === "stop") {
      await pane.getByRole("button", { name: "Stop watching" }).click();
      await expect(pane).toContainText("Watching stopped.");
    } else {
      await page.getByRole("button", { name: "Open queue Delivery audit" }).click();
      await expect(page.getByRole("heading", { name: "Add a run to Delivery audit" })).toBeVisible();
    }
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  for (const queueId of [id, other.id]) {
    const result = await (await request.get(`${url}/api/review-queues/${queueId}/items`)).json();
    expect(result.items).toHaveLength(0);
  }
  expect(submissions).toBe(0);
});

test("closing the intake panel or clearing the workspace disarms the watch", async ({ page, request, runPhantom: { url } }) => {
  const id = await queue(request, url);
  await page.goto(`${url}/review-queues?queueId=${id}`);
  const toggle = page.getByRole("button", { name: "Sample recent runs" });
  const pane = page.getByRole("region", { name: "Sample recent runs" });
  const start = async () => {
    await toggle.click();
    await pane.getByRole("button", { name: "Preview sample" }).click();
    await pane.getByRole("button", { name: "Watch updates" }).click();
    await expect(pane.getByRole("button", { name: "Stop watching" })).toBeVisible();
  };
  await start();
  await toggle.click();
  await expect(pane).toBeHidden();
  await capture(request, url, "closed", "Arrived after close");
  await start();
  expect((await (await request.get(`${url}/api/review-queues/${id}`)).json()).counts.total).toBe(0);
  const clear = await request.post(`${url}/api/clear`);
  expect(clear.status()).toBe(200);
  await expect(page.getByRole("button", { name: "Create a review queue" })).toBeVisible();
  await expect(pane).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop watching" })).toHaveCount(0);
});

test("a stale preview never swaps in a different draft", async ({ page, request, runPhantom: { url } }) => {
  const id = await queue(request, url);
  await capture(request, url, "first", "Original failure");
  await capture(request, url, "elsewhere", "Reviewed elsewhere", "OK");
  await page.goto(`${url}/review-queues?queueId=${id}`);
  await page.getByRole("button", { name: "Sample recent runs" }).click();
  const pane = page.getByRole("region", { name: "Sample recent runs" });
  await pane.getByRole("button", { name: "Preview sample" }).click();
  const add = pane.getByRole("button", { name: "Add 1 draft", exact: true });
  await expect(add).toBeVisible();
  const changed = await request.post(`${url}/api/review-queues/${id}/items`, { data: { runId: "elsewhere" } });
  expect(changed.status()).toBe(201);
  await add.click();
  await expect(pane.getByRole("alert")).toContainText("Preview again");
  await expect(add).toHaveCount(0);
  const list = await (await request.get(`${url}/api/review-queues/${id}/items`)).json();
  expect(list.items).toMatchObject([{ name: "Reviewed elsewhere" }]);
  await pane.getByRole("button", { name: "Preview sample" }).click();
  await expect(pane.getByRole("checkbox", { name: /Original failure/ })).toBeChecked();
  await add.click();
  await expect(pane).toContainText("Added 1 draft.");
});

test("the narrow queue picker shows every count and keeps keyboard selection available", async ({ page, request, runPhantom: { url } }, testInfo) => {
  const id = await queue(request, url);
  await capture(request, url, "held", "Refund on hold");
  expect((await request.post(`${url}/api/review-queues/${id}/items`, { data: { runId: "held" } })).status()).toBe(201);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${url}/review-queues`);
  const list = page.getByRole("region", { name: "Queue list" });
  await expect(list.getByText("1 item · 1 to review · 0 approved · 0 added to a dataset")).toBeVisible();
  await expect.poll(() => list.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  const open = list.getByRole("button", { name: "Open queue Refund audit" });
  await open.focus();
  await open.press("Enter");
  await expect(open).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Add a run to Refund audit" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("queue-narrow.png"), animations: "disabled" });
});
