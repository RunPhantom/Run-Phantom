import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createDataset, editDataset, seedShop } from "./evaluation-w3-c-fixture";
import { refund, saveConversation } from "./evaluation-w3-e-fixture";

/** Does the work, but keeps the reply back until the reader is on another page. */
async function hold(page: Page, method: string, path: RegExp) {
  const reply = Promise.withResolvers<void>(), arrived = Promise.withResolvers<void>();
  await page.route(url => path.test(url.pathname), async route => {
    if (route.request().method() !== method) return route.fallback();
    const response = await route.fetch(); arrived.resolve(); await reply.promise; await route.fulfill({ response });
  }, { times: 1 });
  return { arrived: arrived.promise, async release() {
    const seen = page.waitForResponse(response => response.request().method() === method && path.test(new URL(response.url()).pathname));
    reply.resolve(); await seen; await page.waitForTimeout(500);
  } };
}
const nav = (page: Page, name: string) => page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name, exact: true });
async function staysOn(page: Page, address: string, reply: Awaited<ReturnType<typeof hold>>) { await expect(page).toHaveURL(address); await reply.release(); expect(page.url()).toBe(address); }

for (const from of ["runs", "search"]) test(`sample runs that load late do not pull back a reader who left ${from}`, async ({ page, runPhantom: { url } }) => {
  await page.goto(`${url}/${from}`); const reply = await hold(page, "POST", /\/demo-traces\/replay$/);
  await page.getByRole("button", { name: "Load sample runs" }).click(); await reply.arrived;
  await nav(page, "Prompts").click(); await staysOn(page, `${url}/prompts`, reply);
});

test("a trace file that is imported late does not pull back a reader who left the search", async ({ page, runPhantom: { url } }) => {
  await page.request.post(`${url}/api/demo-traces/replay`); const [{ id }] = await (await page.request.get(`${url}/api/runs`)).json() as Array<{ id: string }>;
  const trace = await (await page.request.get(`${url}/api/runs/${id}/export`)).body();
  await page.goto(`${url}/search`); const reply = await hold(page, "POST", /\/import-run$/);
  await page.getByLabel("Import trace file").setInputFiles({ name: "trace.json", mimeType: "application/json", buffer: trace }); await reply.arrived;
  await nav(page, "Prompts").click(); await staysOn(page, `${url}/prompts`, reply);
});

test("a view that is saved late does not change the address of the next page", async ({ page, runPhantom: { url } }) => {
  await page.request.post(`${url}/api/demo-traces/replay`); await page.goto(`${url}/prompts`); await nav(page, "Runs").click(); const reply = await hold(page, "POST", /\/saved-views$/);
  await page.getByRole("button", { name: "Save view" }).click(); const dialog = page.getByRole("dialog", { name: "Save view" }); await dialog.getByRole("textbox").fill("Mine"); await dialog.getByRole("button", { name: "Save view" }).click(); await reply.arrived;
  await page.goBack(); await staysOn(page, `${url}/prompts`, reply);
});

test("stable keys that are added late do not pull back a reader who left the dataset", async ({ page, request, runPhantom: { url } }) => {
  const { datasetId } = await createDataset(request, url, "Small", [{ name: "One", input: "hello", tags: [], rules: [{ kind: "errors", max: 0 }] }]);
  await page.goto(`${url}/evaluations/datasets/${datasetId}`); const reply = await hold(page, "POST", /\/adopt-keys$/);
  await page.getByRole("button", { name: "Prepare for a repository file" }).click(); await reply.arrived;
  await nav(page, "Prompts").click(); await staysOn(page, `${url}/prompts`, reply);
});

test("a conversation that is deleted late does not pull back a reader who left the list", async ({ page, request, runPhantom: { url } }) => {
  await saveConversation(request, url); await page.goto(`${url}/evaluations`); await page.getByRole("link", { name: "Conversations", exact: true }).click(); const reply = await hold(page, "DELETE", /\/scenarios\//);
  await page.getByRole("button", { name: `Delete ${refund.name}` }).click(); await page.getByRole("button", { name: "Delete conversation" }).click(); await reply.arrived;
  await page.goBack(); await staysOn(page, `${url}/evaluations`, reply);
});

test("a regrade that starts late does not pull back a reader who left the experiment", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, after } = await seedShop(request, url); await editDataset(request, url, dataset, cases => cases.slice(0, 2));
  await page.goto(`${url}/evaluations/experiments`); const list = page.url(); await page.getByRole("button", { name: `Open experiment ${after.name}`, exact: true }).click(); await expect(page).toHaveURL(new RegExp(after.id)); const reply = await hold(page, "POST", /\/regrade$/);
  await page.getByRole("button", { name: "Regrade", exact: true }).click(); await page.getByRole("button", { name: "Regrade 2 cases" }).click(); await reply.arrived;
  await page.goBack(); await staysOn(page, list, reply);
});
