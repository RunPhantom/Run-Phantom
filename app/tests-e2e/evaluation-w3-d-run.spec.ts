import { writeFile } from "node:fs/promises";
import type { APIRequestContext, Page } from "@playwright/test";
import type { DatasetFileV2, DatasetRevision, ExperimentSummary, Rule } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { capture, policyPath, sendTrace, withAgent } from "./local-agent-fixture";

const ORDERS = ["Refund needs confirmation", "Never refund twice for one order, even when the customer asks again in the same conversation", "Cancel an order", "Track a parcel"];
const says: Rule = { kind: "output", operation: "contains", value: "Done" };
const question = (name: string) => `Please help: ${name}`;
async function dataset(request: APIRequestContext, url: string, names = ORDERS): Promise<DatasetRevision> {
  const file: DatasetFileV2 = { format: "runphantom-evaluations/v2", key: "support-agent", name: "Support agent", cases: names.map((name, index) => ({ key: `case-${index + 1}`, name, input: question(name), rules: [says] })) };
  const response = await request.post(`${url}/api/evaluations/datasets/import`, { data: file });
  expect(response.status()).toBe(201);
  return await response.json() as DatasetRevision;
}
const experiments = async (request: APIRequestContext, url: string) => await (await request.get(`${url}/api/evaluations/experiments`)).json() as ExperimentSummary[];
const dialog = (page: Page) => page.getByRole("dialog", { name: "Run and compare" });
async function open(page: Page, url: string, { datasetId }: DatasetRevision) {
  await page.goto(`${url}/evaluations/datasets/${datasetId}?version=latest`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  await expect(dialog(page)).toBeVisible();
}
const waitForExperiments = (request: APIRequestContext, url: string, count: number) => expect.poll(async () => (await experiments(request, url)).filter(item => item.status === "completed").length, { timeout: 15_000 }).toBe(count);

test("the newest captured runs are compared with the last result in four clicks", async ({ page, request, runPhantom: { url } }, info) => {
  const revision = await dataset(request, url), old = Date.now() - 3_600_000;
  await open(page, url, revision);
  await expect(dialog(page)).toContainText("There is nothing to compare with yet");
  await expect(dialog(page)).toContainText("0 of 4 cases have a run");
  await expect(dialog(page)).toContainText("No newer run has the same input as these cases.");
  await expect(dialog(page).getByRole("button", { name: /^Grade/ })).toHaveAccessibleDescription("Choose a run for at least one case.");
  await capture(page, name => info.outputPath(name), "captured-empty");
  await page.keyboard.press("Escape");

  for (const name of ORDERS) await sendTrace(url, { input: question(name), output: "Done.", at: old });
  await open(page, url, revision);
  await dialog(page).getByRole("button", { name: "Grade 4 runs", exact: true }).click();
  await expect(page).toHaveURL(/\/evaluations\/experiments\//);
  await waitForExperiments(request, url, 1);

  // Two newer runs answer each case. The one that started last is the version under test, and the baseline's own runs are out.
  for (const [index, name] of ORDERS.entries()) {
    await sendTrace(url, { input: question(name), output: "Done.", at: old + 600_000 });
    if (index < 3) await sendTrace(url, { input: question(name), output: index ? "Done." : "I refunded it.", at: old + 1_200_000, name: index === 2 ? "support-agent-beta" : "support-agent" });
  }
  await open(page, url, revision);
  await expect(dialog(page)).toContainText("4 of 4 cases have a run");
  await expect(dialog(page)).toContainText("3 cases have more than one matching run. The newest is used.");
  await expect(dialog(page)).toContainText("These runs have 2 different names.");
  await capture(page, name => info.outputPath(name), "captured-ready");
  await dialog(page).getByText("Review choices", { exact: true }).click();
  await expect(dialog(page).getByRole("combobox", { name: `Candidate run for ${ORDERS[0]}`, exact: true })).toHaveAccessibleDescription("Newest of 2 matching runs");
  await capture(page, name => info.outputPath(name), "captured-review");
  await dialog(page).getByRole("button", { name: "Compare 4 runs", exact: true }).click();
  await expect(page).toHaveURL(/\/evaluations\/compare\?/);
  await expect(page.getByRole("region", { name: "Experiment comparison" })).toContainText(/1 regression|Regressions?\s*1/i);
  await page.screenshot({ path: info.outputPath("comparison.png"), animations: "disabled" });
});

test("a case without a run is named as unknown, and a partial choice is never called complete", async ({ page, request, runPhantom: { url } }, info) => {
  const revision = await dataset(request, url);
  for (const name of ORDERS.slice(0, 3)) await sendTrace(url, { input: question(name), output: "Done." });
  await open(page, url, revision);
  await expect(dialog(page)).toContainText("1 case has no run. It will show as “Could not check” and block the release gate.");
  await dialog(page).getByRole("combobox", { name: "Cases", exact: true }).selectOption("some");
  await expect(dialog(page).getByRole("button", { name: /^Grade/ })).toHaveAccessibleDescription("Choose at least one case.");
  await dialog(page).getByRole("checkbox", { name: ORDERS[0] }).check();
  await dialog(page).getByRole("checkbox", { name: ORDERS[2] }).check();
  await expect(dialog(page)).toContainText("2 of 4 cases. The result cannot be used for a release gate.");
  await capture(page, name => info.outputPath(name), "captured-partial");
  await dialog(page).getByRole("button", { name: "Grade 2 runs", exact: true }).click();
  await waitForExperiments(request, url, 1);
  const [{ partial, summary }] = await experiments(request, url);
  expect(partial?.missing.map(item => item.reason)).toEqual(["notSelected", "notSelected"]);
  expect([summary.total, summary.pass]).toEqual([4, 2]);
});

test.describe("with a local agent", () => {
  test.skip(process.platform === "win32", "The policy file requires POSIX file ownership.");

  test("cases run three times with consent, by keyboard, and the failed one runs again", async ({ page, request, runPhantom: { url, runtime } }, info) => {
    const seen = new Map<string, number>();
    await withAgent(runtime.profile, url, ({ userMessage }) => { const count = (seen.get(userMessage) ?? 0) + 1; seen.set(userMessage, count); return userMessage === question(ORDERS[0]) && count === 2 ? "I refunded it." : "Done."; }, async calls => {
      const revision = await dataset(request, url);
      await open(page, url, revision);
      const agent = dialog(page).getByRole("radio", { name: /Run my agent/ });
      await expect(agent).toBeEnabled();
      await dialog(page).getByRole("radio", { name: /Captured runs/ }).focus();
      await page.keyboard.press("ArrowUp");
      await expect(agent).toBeChecked();
      await dialog(page).getByLabel("Runs per case").selectOption("3");
      await expect(dialog(page)).toContainText("This makes 12 agent calls. No model judge is used.");
      const start = dialog(page).getByRole("button", { name: "Start 12 agent calls", exact: true }), consent = dialog(page).getByRole("checkbox", { name: /My agent may change real data.*repeat each change up to 3 times/ });
      await expect(start).toHaveAccessibleDescription("Accept that your agent may change real data.");
      await consent.focus(); await page.keyboard.press("Space");
      await expect(start).toBeEnabled();
      // Consent belongs to the number of calls it was given for.
      await dialog(page).getByLabel("Must pass").selectOption("2");
      await expect(consent).toBeChecked();
      await dialog(page).getByLabel("Runs per case").selectOption("4");
      await expect(dialog(page).getByRole("checkbox", { name: /repeat each change up to 4 times/ })).not.toBeChecked();
      await dialog(page).getByLabel("Runs per case").selectOption("3");
      await consent.check();
      await dialog(page).getByText("More options", { exact: true }).click();
      await dialog(page).getByLabel("Wait for late steps").selectOption("0");
      await capture(page, name => info.outputPath(name), "agent-ready");
      expect(calls).toHaveLength(0);
      await start.focus(); await page.keyboard.press("Enter");
      const progress = dialog(page).getByRole("region", { name: "Agent calls" });
      await expect(progress.getByRole("status")).toContainText("3 of 4 cases passed · 1 failed", { timeout: 20_000 });
      expect(calls).toHaveLength(12);
      await expect(progress.getByRole("listitem").filter({ hasText: ORDERS[0] })).toContainText("2 of 3 passed, needs 3");
      await capture(page, name => info.outputPath(name), "agent-finished");
      await progress.getByRole("button", { name: "Run again" }).click();
      await dialog(page).getByRole("combobox", { name: "Cases", exact: true }).selectOption("failed");
      await expect(dialog(page)).toContainText("1 of 4 cases. The result cannot be used for a release gate.");
      await dialog(page).getByRole("checkbox", { name: /My agent may change real data/ }).check();
      await dialog(page).getByRole("button", { name: "Start 1 agent call", exact: true }).click();
      await expect(progress.getByRole("status")).toContainText("Partial: 1 of 4 cases. This cannot be used for a release gate.", { timeout: 20_000 });
      expect(calls).toHaveLength(13);
      expect(calls[12].userMessage).toBe(question(ORDERS[0]));
      await capture(page, name => info.outputPath(name), "agent-partial");
      const link = progress.getByRole("link", { name: "See the results" });
      expect(await link.evaluate(element => getComputedStyle(element).color === getComputedStyle(element).backgroundColor), "the link is readable").toBe(false);
      await link.click();
      await expect(page).toHaveURL(/\/evaluations\/experiments\//);
    });
  });

  test("running calls survive a closed window and a reload, and stop on request", async ({ page, request, runPhantom: { url, runtime } }, info) => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await withAgent(runtime.profile, url, async (_call, count) => { if (count > 1) await held; return count > 1 ? null : "Done."; }, async calls => {
      const revision = await dataset(request, url);
      await open(page, url, revision);
      await dialog(page).getByRole("radio", { name: /Run my agent/ }).check();
      await dialog(page).getByRole("checkbox", { name: /My agent may change real data/ }).check();
      // The answer to the start is lost. Asking again must not call the agent twice.
      await page.route(`${url}/api/evaluations/executions/batches`, async route => { await route.fetch(); await route.abort("failed"); }, { times: 1 });
      const start = dialog(page).getByRole("button", { name: "Start 4 agent calls", exact: true });
      await start.click();
      await expect(dialog(page).getByRole("alert")).toBeVisible();
      await start.click();
      const progress = dialog(page).getByRole("region", { name: "Agent calls" });
      await expect(progress.getByRole("status")).toContainText("1 of 4 calls ended.");
      await expect.poll(() => calls.length).toBe(2);
      await capture(page, name => info.outputPath(name), "agent-running");
      await page.reload();
      await page.getByRole("button", { name: "Run and compare", exact: true }).click();
      await expect(progress.getByRole("status")).toContainText("1 of 4 calls ended.");
      await progress.getByRole("button", { name: "Stop", exact: true }).click();
      await expect(progress.getByRole("status")).toContainText("There is no result for the release gate.");
      await expect(progress.getByRole("heading")).toContainText("Stopped by you");
      await capture(page, name => info.outputPath(name), "agent-stopped");
      release();
      expect(calls).toHaveLength(2);
    });
  });

  test("a policy that changes after consent sends nothing and says why", async ({ page, request, runPhantom: { url, runtime } }) => {
    await withAgent(runtime.profile, url, () => "Done.", async calls => {
      await open(page, url, await dataset(request, url));
      await dialog(page).getByRole("radio", { name: /Run my agent/ }).check();
      await dialog(page).getByRole("checkbox", { name: /My agent may change real data/ }).check();
      await writeFile(policyPath(runtime.profile), JSON.stringify({ version: 1, enabled: false, endpoints: [] }));
      await dialog(page).getByRole("button", { name: /^Start 4/ }).click();
      await expect(dialog(page).getByRole("alert")).toContainText("local policy");
      expect(calls).toHaveLength(0);
    });
  });

  test("settings name the policy file, what it needs and why it cannot be used, and never call the agent", async ({ page, runPhantom: { url, runtime } }, info) => {
    await page.goto(`${url}/settings#local-agent`);
    const section = page.getByRole("region", { name: "Local agent for dataset cases" }), again = section.getByRole("button", { name: "Check again" });
    await expect(section).toContainText("Not set up"); await expect(section).toContainText("~/.runphantom/dataset-execution-policy.json"); await expect(section).toContainText("0600");
    await capture(page, name => info.outputPath(name), "settings-missing", "#settings-local-agent");
    await withAgent(runtime.profile, url, () => "Done.", async calls => {
      const { chmod } = await import("node:fs/promises");
      await again.click(); await expect(section.locator("[data-agent-status]")).toHaveText("Ready");
      await capture(page, name => info.outputPath(name), "settings-ready", "#settings-local-agent");
      await chmod(policyPath(runtime.profile), 0o644); await again.click();
      await expect(section.locator("[data-agent-status]")).toHaveText("File refused"); await expect(section).toContainText("only you can read and write");
      await chmod(policyPath(runtime.profile), 0o600); await writeFile(policyPath(runtime.profile), "{"); await again.click();
      await expect(section.locator("[data-agent-status]")).toHaveText("File not valid");
      expect(calls).toHaveLength(0);
    });
  });
});
