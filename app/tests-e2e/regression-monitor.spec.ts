import type { APIRequestContext, Page, WebSocketRoute } from "@playwright/test";
import type { MonitorRequest, MonitorPreview } from "../../src/evaluations/monitor-protocol";
import { EVALUATION_INPUT, EVALUATION_RUNS, createEvaluationDataset } from "./evaluation-fixture";
import { expect, test } from "./fixtures";

const baseline = EVALUATION_RUNS.baseline;
const rejected = EVALUATION_RUNS.rejected;
const monitorPath = "/api/evaluations/monitor";

async function capture(request: APIRequestContext, url: string, traceId: string, failed = false, crashed = false) {
  const at = BigInt(Date.now() - 1_000) * 1_000_000n;
  const timestamp = (offset: number) => String(at + BigInt(offset) * 1_000_000n);
  const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
  const root = traceId.slice(-8) + "00000001";
  const spans = [
    { traceId, spanId: root, name: "Checkout", kind: 1, startTimeUnixNano: timestamp(0), endTimeUnixNano: timestamp(200),
      status: { code: crashed ? 2 : 1 }, attributes: [text("runphantom.span.kind", "agent_root"), text("runphantom.input", EVALUATION_INPUT),
        ...(crashed ? [] : [text("runphantom.output", "Order received.")])] },
    { traceId, spanId: traceId.slice(-8) + "00000002", parentSpanId: root, name: "submit_order", kind: 1,
      startTimeUnixNano: timestamp(20), endTimeUnixNano: timestamp(100), status: { code: failed ? 2 : 1 },
      attributes: [text("ai.operationId", "ai.toolCall"), text("ai.toolCall.name", "submit_order")] },
  ];
  const receipt = await request.post(url + "/v1/traces", { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(receipt.ok()).toBe(true);
}

async function openDataset(page: Page, request: APIRequestContext, url: string) {
  await capture(request, url, baseline);
  const revision = await createEvaluationDataset(request, url, [{ kind: "errors", max: 0 }], "Checkout safeguards");
  await page.goto(url + `/evaluations?datasetId=${revision.datasetId}&version=${revision.version}`);
  const panel = page.getByRole("region", { name: "Selected dataset", exact: true });
  await expect(panel.getByRole("heading", { name: "Checkout safeguards", exact: true })).toBeVisible();
  await panel.evaluate(node => node.scrollIntoView({ block: "start" }));
  return revision;
}

test("preview is read-only and watching surfaces a new failure with trace and review links", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom;
  const checks: MonitorRequest[] = [];
  page.on("request", request => { if (request.url() === url + monitorPath) checks.push(request.postDataJSON()); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const revision = await openDataset(page, request, url);
  await page.screenshot({ path: info.outputPath("monitor-closed-1440.png") });
  const toggle = page.getByRole("button", { name: "Regression monitor", exact: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.press("Enter");
  const monitor = page.getByRole("region", { name: "Regression monitor", exact: true });
  await expect(monitor.getByRole("button", { name: "Preview recent runs" })).toBeEnabled();
  expect(checks).toEqual([]);
  await monitor.getByRole("button", { name: "Preview recent runs" }).click();
  await expect(monitor.getByText("Pass", { exact: true })).toBeVisible();
  expect(checks).toEqual([{ datasetId: revision.datasetId, version: revision.version, samplePercent: 100, runIds: [baseline] }]);
  await monitor.getByRole("button", { name: "Watch new runs" }).click();
  const stop = monitor.getByRole("button", { name: "Stop watching" });
  await expect(stop).toBeFocused();
  await expect(monitor.getByText("Pass", { exact: true })).toBeVisible();
  const response = page.waitForResponse(res => res.url() === url + monitorPath && res.request().postDataJSON().runIds.includes(rejected));
  await capture(request, url, rejected, true);
  const preview: MonitorPreview = await (await response).json();
  expect(preview.rows).toHaveLength(1);
  expect(preview.rows[0]).toMatchObject({ runId: rejected, status: "fail", caseId: revision.cases[0].id });
  expect(JSON.stringify(preview)).not.toContain(EVALUATION_INPUT);
  const failure = monitor.getByRole("listitem").filter({ hasText: "Fail" });
  await expect(failure).toContainText("Checkout result");
  const evidence = rejected.slice(-8) + "00000002";
  expect(preview.rows[0].sourceSpanId).toBe(evidence);
  await expect(failure.getByRole("link", { name: /Open trace/ })).toHaveAttribute("href", `/runs/${rejected}/span/${evidence}`);
  await expect(failure.getByRole("link", { name: /Review/ })).toHaveAttribute("href", `/review-queues?runId=${rejected}`);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await monitor.evaluate(node => node.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: info.outputPath(`monitor-active-${width}.png`) });
    expect(await monitor.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await stop.click();
  await expect(monitor.getByRole("listitem")).toHaveCount(0);
  await expect(monitor.getByRole("button", { name: "Watch new runs" })).toBeFocused();
  expect(await (await request.get(url + "/api/evaluations/experiments")).json()).toEqual([]);
  expect(await (await request.get(url + "/api/evaluations/datasets/" + revision.datasetId)).json()).toEqual(revision);
  await monitor.getByRole("button", { name: "Preview recent runs" }).click();
  await failure.getByRole("link", { name: /Open trace/ }).click();
  await expect(page).toHaveURL(`${url}/runs/${rejected}/span/${evidence}`);
  await expect(page.getByRole("region", { name: "Span details" })).toContainText("submit_order");
});

test("sampling, collapse, tab visibility and revision changes clear the active watch", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await openDataset(page, request, url);
  const toggle = page.getByRole("button", { name: "Regression monitor", exact: true });
  const panel = page.getByRole("region", { name: "Regression monitor", exact: true });
  const watch = panel.getByRole("button", { name: "Watch new runs" });
  const rows = panel.getByRole("listitem");
  await toggle.click();
  await watch.click();
  await expect(rows).toHaveCount(1);
  await panel.getByRole("combobox", { name: "Sample" }).selectOption("25");
  await expect(rows).toHaveCount(0);
  const receipt = page.waitForRequest(req => req.url() === url + monitorPath);
  await watch.click();
  expect((await receipt).postDataJSON()).toMatchObject({ samplePercent: 25 });
  await expect(rows).toHaveCount(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(watch).toBeVisible();
  await expect(rows).toHaveCount(0);
  await watch.click();
  await expect(rows).toHaveCount(1);
  await toggle.click();
  await toggle.click();
  await expect(rows).toHaveCount(0);
  await watch.click();
  await expect(rows).toHaveCount(1);
  await page.getByRole("combobox", { name: "Revision", exact: true }).selectOption("1");
  await expect(toggle).toHaveCount(0);
  await page.getByRole("combobox", { name: "Revision", exact: true }).selectOption("2");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("a daemon disconnect and live data clear do not silently resume the watch", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  let socket!: WebSocketRoute;
  await page.routeWebSocket("**/ws", current => { socket = current; current.connectToServer(); });
  await openDataset(page, request, url);
  await page.getByRole("button", { name: "Regression monitor", exact: true }).click();
  const panel = page.getByRole("region", { name: "Regression monitor", exact: true });
  const watch = panel.getByRole("button", { name: "Watch new runs" });
  await watch.click();
  await expect(panel.getByRole("listitem")).toHaveCount(1);
  await socket.close({ code: 1013, reason: "Test outage" });
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await expect(watch).toBeEnabled();
  await watch.click();
  await expect(panel.getByRole("listitem")).toHaveCount(1);
  expect((await request.post(url + "/api/clear")).ok()).toBe(true);
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop watching" })).toHaveCount(0);
});

test("a run that crashes without a response fails its case and arrives selected in the review queue", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom;
  expect((await request.post(url + "/api/review-queues", { data: { name: "Checkout failures" } })).status()).toBe(201);
  await openDataset(page, request, url);
  await capture(request, url, rejected, true, true);
  await page.getByRole("button", { name: "Regression monitor", exact: true }).click();
  const monitor = page.getByRole("region", { name: "Regression monitor", exact: true });
  await monitor.getByRole("button", { name: "Preview recent runs" }).click();
  const failure = monitor.getByRole("listitem").filter({ hasText: "Fail" });
  await expect(failure).toContainText("Checkout result");
  await expect(failure).toContainText("1/1 checked · Check 1 failed.");
  await monitor.screenshot({ path: info.outputPath("monitor-crashed-run.png") });
  await failure.getByRole("link", { name: /Review/ }).click();
  await expect(page).toHaveURL(`${url}/review-queues?runId=${rejected}`);
  await expect(page.getByText(/Choose or create a queue to review the linked run/)).toBeVisible();
  await page.getByRole("button", { name: "Open queue Checkout failures" }).click();
  await expect(page.getByRole("combobox", { name: "Source run", exact: true })).toHaveValue(rejected);
  await page.getByRole("button", { name: "Add to queue", exact: true }).click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Response unavailable");
});
