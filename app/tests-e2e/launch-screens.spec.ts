import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";
import { sendRun, spanId, textMessage, type SpanInput } from "./everyday-fixture";
import { expect, test } from "./fixtures";

const RUN = "e5000000000000000000000000000001", MINUTE = 60_000;
const refund: SpanInput[] = [
  { id: "root", name: "support_agent_for_refunds_and_returns", kind: "agent", at: 0, ms: 9000, messages: [textMessage("user", "Refund order 4471")], output: "Done." },
  { id: "model", parent: "root", name: "chat", kind: "model", at: 10, ms: 720, messages: [textMessage("user", "Refund order 4471")], output: "Done." },
  { id: "refund", parent: "root", name: "issue_refund", kind: "tool", at: 900, ms: 720, error: "Payment service returned 503." },
];

test("every page names itself in the browser tab, and a run, dataset and experiment say which one is open", async ({ page, request, runPhantom: { url } }) => {
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  const experiment = await startEvaluation(request, url, dataset, EVALUATION_RUNS.baseline, "Version 1.2");
  await sendRun(url, RUN, MINUTE, refund);
  for (const [path, title] of [
    ["/", "Home"], ["/runs", "Runs"], ["/search", "Search"], ["/saved", "Saved"], ["/evaluations/datasets", "Datasets · Evaluations"], ["/evaluations/live", "Live checks · Evaluations"],
    ["/review-queues", "Review queues"], ["/prompts", "Prompts"], ["/playground", "Playground"], ["/verification", "Verification"], ["/costs", "Cost & usage"], ["/connect", "Connect an agent"], ["/settings", "Settings"],
    [`/runs/${RUN}`, "support_agent_for_refunds_and_returns · Runs"], [`/evaluations/datasets/${dataset.datasetId}`, "Checkout reference · Evaluations"], [`/evaluations/experiments/${experiment.id}`, "Version 1.2 · Evaluations"],
  ]) {
    await page.goto(url + path);
    await expect(page, path).toHaveTitle(`${title} · Run Phantom`);
  }
});

test("a list that cannot be read stays unavailable, and nothing is called empty", async ({ page, runPhantom: { url } }) => {
  await page.route("**/api/**", route => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Database is locked"}' }));
  for (const path of ["/evaluations/experiments", "/evaluations/reports", "/review-queues"]) {
    await page.goto(url + path);
    await expect(page.getByRole("main").getByRole("alert").first(), path).toBeVisible({ timeout: 20_000 });
    for (let look = 0; look < 12; look++) {
      await page.waitForTimeout(500);
      const said = await page.getByRole("main").innerText();
      expect(said, path).not.toMatch(/Loading|No (experiments|datasets|queues|runs)\b|\b0 (experiments|datasets|queues|items)/i);
      expect(said, path).toMatch(/try again|retry|refresh/i);
    }
  }
});

test("a reviewer opens the run and its failed step, and a missing answer is named at its field", async ({ page, runPhantom: { url } }) => {
  await sendRun(url, RUN, MINUTE, refund);
  const post = async (path: string, body: unknown) => { const response = await fetch(url + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); expect(response.ok, await response.clone().text()).toBe(true); return await response.json(); };
  const queue = await post("/api/review-queues", { name: "Refunds" }) as { id: string };
  const item = await post(`/api/review-queues/${queue.id}/items`, { runId: RUN }) as { id: string };
  await page.goto(`${url}/review-queues?queueId=${queue.id}&itemId=${item.id}`);
  const captured = page.getByRole("region", { name: "Captured run" });
  await expect(captured).toContainText("Payment service returned 503.");
  await expect(captured.getByRole("link", { name: "Open run" })).toHaveAttribute("href", new RegExp(`/runs/${RUN}`));
  await expect(captured.getByRole("link", { name: "Open this step" })).toHaveAttribute("href", new RegExp(spanId("refund")));
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const answer = page.getByLabel("Expected output (required)");
  await expect(answer).toBeFocused();
  await expect(answer).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("alert")).toHaveText(["Fill in “Expected output” before you approve."]);
});

test("a new settings tab starts at its top", async ({ page, runPhantom: { url } }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.goto(`${url}/settings`);
  const heading = page.getByRole("tabpanel").getByRole("heading").first();
  await expect(heading).toBeInViewport();
  await heading.hover();
  await page.mouse.wheel(0, 2000);
  await expect(heading).not.toBeInViewport();
  await page.getByRole("tab", { name: "Agent endpoints" }).dispatchEvent("click");
  await expect(page.getByRole("tabpanel").getByRole("heading", { name: "Agent endpoints" })).toBeInViewport();
});

test("on a phone a run shows its whole name, its model, calls and tokens, and no half duration", async ({ page, runPhantom: { url } }) => {
  await sendRun(url, RUN, MINUTE, refund);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/runs/${RUN}`);
  const name = page.locator("[data-run-heading]");
  await expect(name).toContainText("support_agent_for_refunds_and_returns");
  expect(await name.evaluate(element => [element, ...element.querySelectorAll("*")].every(part => part.scrollWidth <= part.clientWidth + 1 || getComputedStyle(part).display === "inline"))).toBe(true);
  for (const fact of ["[data-run-models]", "[data-run-llm-calls]"]) await expect(page.locator(fact).first()).toBeVisible();
  await expect(page.locator(".rp-meta-metrics").getByText("tokens", { exact: true })).toBeVisible();
  await expect(page.locator(".timeline-bar").first()).toBeVisible();
  const labels = await page.locator(".timeline-bar > span").evaluateAll(spans => spans.map(span => ({ text: span.textContent, cut: span.scrollWidth > span.clientWidth + 1 })));
  expect(labels.filter(label => label.text && label.cut)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});

test.describe("in a German browser", () => {
  test.use({ locale: "de-DE" });
  test("dates follow the language of the browser", async ({ page, request, runPhantom: { url } }) => {
    await seedEvaluationRuns(request, url);
    const dataset = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
    const experiment = await startEvaluation(request, url, dataset, EVALUATION_RUNS.baseline, "Version 1.2");
    await startEvaluation(request, url, dataset, EVALUATION_RUNS.rejected, "Version 1.3");
    const written = new Date(experiment.createdAt).toLocaleString("de-DE", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    await page.goto(`${url}/evaluations/compare`);
    await expect(page.getByLabel("Compare baseline").locator("option", { hasText: "Version 1.2" })).toContainText(written);
  });
});
