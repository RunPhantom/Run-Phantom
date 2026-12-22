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
  await expect(page.getByText(/Choose or create a queue/)).toBeVisible();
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
