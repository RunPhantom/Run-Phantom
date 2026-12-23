import { createServer } from "node:http";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, startEvaluation } from "./evaluation-fixture";

async function captureClaim(request: APIRequestContext, daemon: string, traceId: string) {
  const text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const spans = [{
    traceId, spanId: traceId.slice(-16), name: "Refund claim", kind: 1, status: { code: 1 },
    startTimeUnixNano: "1780000000000000000", endTimeUnixNano: "1780000000100000000",
    attributes: [text("runphantom.span.kind", "agent_root"), text("runphantom.input", "Refund USD 249 for order-249."),
      text("runphantom.output", "Refunded $249 to your card.")],
  }];
  const response = await request.post(`${daemon}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(response.ok()).toBe(true);
}

async function verifyRefund(page: Page, request: APIRequestContext, daemon: string, origin: string, runId: string, amount: number, operationId: string) {
  const base = `${daemon}/api/verification`;
  const created = await request.post(`${base}/sessions`, { data: { origin, runId } });
  expect(created.status()).toBe(201);
  const session = await created.json();
  await page.goto(origin);
  await page.evaluate(async ({ url, session }) => {
    const sdk = await import(new URL(session.sdkUrl, url).href);
    sdk.connect({ url, sessionId: session.id, token: session.token, businessResponses: true });
  }, { url: daemon, session });
  let since = 0;
  await expect.poll(async () => {
    const sessions = await (await request.get(`${base}/sessions`)).json();
    const paired = sessions.find((s: { id: string }) => s.id === session.id);
    since = paired?.cursor;
    return paired?.connected;
  }).toBe(true);
  await page.evaluate(async () => (await fetch("/refund", { method: "POST" })).json());
  const predicate = { kind: "business-response", urlContains: "/refund", method: "POST", operationPath: "operationId",
    operationId, path: "refund.amountUsd", equals: 249, phase: "acceptance" };
  const assertion = await request.post(`${base}/sessions/${session.id}/assert`, { data: { predicate, since, name: "Refund amount" } });
  expect(assertion.ok()).toBe(true);
  const report = await assertion.json();
  const status = amount === 249 ? "pass" : "fail";
  expect(report.status).toBe(status);
  const outcomes = await request.get(`${base}/outcomes?runId=${runId}`);
  expect(outcomes.ok()).toBe(true);
  expect(await outcomes.text()).not.toContain("unselected response field");
  expect((await outcomes.json()).checks[0]).toMatchObject({ reportId: report.id, status, operationId, observed: String(amount), expected: "249", httpStatus: 200 });
  return report.id as string;
}

test("a passing refund claim can disagree with a real linked application response", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const { baseline, rejected } = EVALUATION_RUNS;
  for (const id of [baseline, rejected]) await captureClaim(request, url, id);
  const revision = await createEvaluationDataset(request, url, [{ kind: "output", operation: "contains", value: "$249" }], "Refunds");
  const experiment = await startEvaluation(request, url, revision, rejected, "Refund confirmation");
  let amountUsd = 249;
  let operationId = "order-249";
  let matchedReport: string, failedReport: string;
  const server = createServer((req, res) => {
    if (req.url === "/refund" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ operationId, refund: { amountUsd, privateNote: "unselected response field" } }));
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>Local refund test</title>");
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing application port");
    const origin = `http://127.0.0.1:${address.port}`;
    matchedReport = await verifyRefund(page, request, url, origin, baseline, amountUsd, operationId);
    amountUsd = 0;
    failedReport = await verifyRefund(page, request, url, origin, rejected, amountUsd, operationId);
    operationId = "order-250";
    amountUsd = 249;
    await verifyRefund(page, request, url, origin, rejected, amountUsd, operationId);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  await page.goto(`${url}/runs/${baseline}`);
  const more = page.getByRole("button", { name: "More actions", exact: true });
  await more.click();
  await page.getByRole("menuitem", { name: "Outcome evidence" }).click();
  const dialog = page.getByRole("dialog", { name: "Outcome evidence" });
  await expect(dialog.getByText("Contract matched", { exact: true })).toBeVisible();
  await expect(dialog.locator("dd")).toHaveText(["249", "249"]);
  await expect(dialog).toContainText("cannot confirm final settlement");
  await page.screenshot({ path: info.outputPath("outcome-desktop.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();

  await page.goto(`${url}/evaluations/experiments/${experiment.id}`);
  await page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("button", { name: "Passed Checkout result", exact: true }).click();
  const result = page.getByRole("article", { name: "Checkout result: pass", exact: true });
  const trigger = result.getByRole("button", { name: "Outcome evidence" });
  await trigger.press("Enter");
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  await dialog.getByRole("combobox", { name: "Operation" }).selectOption("order-249");
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await expect(dialog.getByText("Contract failed", { exact: true })).toBeVisible();
  await expect(dialog.locator("dd")).toHaveText(["249", "0"]);
  await expect(dialog).toContainText("Checked after the experiment snapshot.");
  await expect(dialog).not.toContainText("unselected response field");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("outcome-mobile.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await dialog.getByRole("link", { name: "View report for order-249" }).click();
  const reportsUrl = `${url}/verification?runId=${rejected}&section=reports`;
  await expect(page).toHaveURL(`${reportsUrl}&reportId=${failedReport}`);
  const original = page.getByRole("article", { name: "Refund amount: fail", exact: true });
  await expect(original).toBeVisible();
  await expect(page.getByText("Showing 1 of 2 loaded reports.")).toBeVisible();
  await page.goto(`${reportsUrl}&reportId=${matchedReport}`);
  await expect(page.getByText(/The selected report is outside/)).toBeVisible();
  await expect(original).toHaveCount(0);
  await page.getByRole("link", { name: "Show all reports for this run" }).click();
  await expect(page).toHaveURL(reportsUrl);
  await expect(original).toBeVisible();
  const reread = await request.get(`${url}/api/evaluations/experiments/${experiment.id}`);
  expect(await reread.json()).toEqual(experiment);
  expect(errors).toEqual([]);
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("outcome evidence loads on demand and distinguishes unavailable reports from an empty run", async ({ page, request, runPhantom }) => {
    const { url } = runPhantom;
    const { missing } = EVALUATION_RUNS;
    await captureClaim(request, url, missing);
    const crossSite = await request.get(`${url}/api/verification/outcomes?runId=${missing}`, { headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(crossSite.status()).toBe(403);
    let calls = 0;
    await page.route("**/api/verification/outcomes?*", route => {
      calls++;
      return calls === 1 ? route.fulfill({ status: 503 }) : route.continue();
    });
    await page.goto(`${url}/runs/${missing}`);
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    expect(calls).toBe(0);
    await page.getByRole("menuitem", { name: "Outcome evidence" }).click();
    const dialog = page.getByRole("dialog", { name: "Outcome evidence" });
    await expect(dialog.getByRole("alert")).toContainText("Could not check");
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(dialog).toContainText("No matching business checks");
    const refresh = dialog.getByRole("button", { name: "Refresh" });
    await refresh.click();
    await expect.poll(() => calls).toBe(3);
    await expect(refresh).toBeFocused();
    for (const control of [refresh, dialog.getByRole("button", { name: "Close" }), dialog.getByRole("link")]) {
      expect(await control.evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    await dialog.getByRole("link", { name: "Pair app for this run" }).click();
    await expect(page).toHaveURL(`${url}/verification?runId=${missing}&section=pair`);
  });
});
