import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import type { DatasetExecution } from "../../src/evaluations/execution-protocol";
import { executionCandidates } from "../src/components/evaluations/execution-candidates";
import { createEvaluationDataset, EVALUATION_INPUT, seedEvaluationRuns, reviewRuns } from "./evaluation-fixture";
import { expect, test } from "./fixtures";

const executionPath = "/api/evaluations/executions";
const panel = (page: Page) => page.getByRole("region", { name: "Explicit dataset execution" });
const optIn = (page: Page) => panel(page).getByLabel("Enable explicit execution for this dataset");
const consent = (page: Page) => panel(page).getByLabel("I allow new endpoint and tool side effects for every case.");
const start = (page: Page) => panel(page).getByRole("button", { name: "Run frozen revision 2" });
const results = (page: Page) => panel(page).getByRole("region", { name: "Dataset execution results" });

async function inspect(page: Page, request: APIRequestContext, daemon: string) {
  await seedEvaluationRuns(request, daemon);
  const revision = await createEvaluationDataset(request, daemon, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  await page.goto(`${daemon}/evaluations?datasetId=${revision.datasetId}&version=${revision.version}`);
  await expect(optIn(page)).toBeVisible();
  return revision;
}

test("a saved dataset makes no execution requests until the user asks, and a disabled policy never dispatches", async ({ page, request, runPhantom }, testInfo) => {
  const calls: string[] = [];
  page.on("request", item => {
    if (new URL(item.url()).pathname.startsWith(executionPath)) calls.push(item.method());
  });
  await inspect(page, request, runPhantom.url);
  expect(calls).toEqual([]);
  await optIn(page).check();
  await expect(panel(page)).toContainText("Dataset execution is disabled in this daemon.");
  await expect(panel(page)).not.toContainText("Dataset execution is disabled by the local policy.");
  await expect(start(page)).toHaveCount(0);
  await panel(page).getByText("Set up a free local test agent", { exact: true }).click();
  await expect(panel(page).getByText("~/.runphantom/dataset-execution-policy.json", { exact: true })).toBeVisible();
  await expect(panel(page).getByRole("link", { name: /View the policy example/ })).toHaveAttribute("href", /docs\/dataset-execution\.md#/);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 1200 });
    expect(await panel(page).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel(page).screenshot({ path: testInfo.outputPath(`execution-setup-${width}.png`) });
  }
  await panel(page).getByRole("button", { name: "Check local policy again" }).click();
  await expect(panel(page)).toContainText("Dataset execution is disabled in this daemon.");
  await panel(page).getByRole("button", { name: "Execution history" }).click();
  await expect(panel(page)).toContainText("No executions for this revision yet.");
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(method => method === "GET")).toBe(true);
});

type Dispatch = { executionId: string; replayRunId: string; userMessage: string };
const freshId = "0000000000000000000000000000ff01";
async function capture(daemon: string, body: Dispatch) {
  const time = String(BigInt(Date.now()) * 1_000_000n);
  const attributes = {
    "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "checkout-fixture",
    "ai.prompt.messages": JSON.stringify([{ role: "user", content: body.userMessage }]),
    "ai.response.text": '{"status":"paid"}', "runphantom.event.id": body.replayRunId, "runphantom.replay.run_id": body.replayRunId,
  };
  const span = { traceId: freshId, spanId: "000000000000f101", name: "New checkout", status: { code: 1 },
    startTimeUnixNano: time, endTimeUnixNano: time,
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })) };
  const response = await fetch(daemon + "/v1/traces", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }),
  });
  expect(response.ok).toBe(true);
}

async function withEndpoint(profile: string, daemon: string, behavior: "retry" | "hold", work: (calls: Dispatch[]) => Promise<void>) {
  const calls: Dispatch[] = [];
  const errors: unknown[] = [];
  const endpoint = createServer((request, response) => {
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Dispatch;
      calls.push(body);
      if (behavior === "hold") return;
      if (calls.length === 1) { response.writeHead(503).end(); return; }
      await capture(daemon, body);
      response.writeHead(200, { "content-type": "application/json" }).end('{"status":"completed","runId":"untrusted","actualCostUsd":0}');
    })().catch(error => { errors.push(error); response.writeHead(500).end(); });
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  try {
    const url = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/replay`;
    const directory = path.join(profile, ".runphantom");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory, "agents.json"), JSON.stringify({ checkout: { url } }), { mode: 0o600 });
    await writeFile(path.join(directory, "dataset-execution-policy.json"), JSON.stringify({ version: 1, enabled: true, endpoints: [{
      endpointName: "checkout", url, revision: "r1", enabled: true, costAccount: "checkout", costMode: "free_local",
      maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1,
    }] }), { mode: 0o600 });
    await work(calls);
    expect(errors).toEqual([]);
  } finally {
    const closed = once(endpoint, "close");
    endpoint.close();
    endpoint.closeAllConnections();
    await closed;
  }
}

test.describe("registered agents on a private local profile", () => {
  test.skip(process.platform === "win32", "The execution policy requires POSIX file ownership. The disabled journey runs on every platform.");

  test("run a frozen revision with consent, inspect fresh evidence and recover it after reload", async ({ page, request, runPhantom }, testInfo) => {
    await withEndpoint(runPhantom.runtime.profile, runPhantom.url, "retry", async calls => {
      const revision = await inspect(page, request, runPhantom.url);
      await optIn(page).check();
      await panel(page).getByLabel("Registered execution endpoint").selectOption("checkout");
      await consent(page).check();
      await panel(page).getByLabel("Maximum attempts per case").selectOption("2");
      await expect(consent(page)).not.toBeChecked();
      await consent(page).check();
      await expect(start(page)).toBeDisabled();
      await panel(page).getByLabel("I allow repeated side effects when an attempt fails or times out.").check();
      await expect(start(page)).toBeEnabled();
      expect(calls).toEqual([]);
      await panel(page).screenshot({ path: testInfo.outputPath("execution-consent.png") });
      await page.setViewportSize({ width: 320, height: 1400 });
      expect(await panel(page).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await panel(page).screenshot({ path: testInfo.outputPath("execution-consent-320.png") });
      await page.setViewportSize({ width: 1440, height: 900 });
      await start(page).click();
      await expect(results(page).getByRole("status")).toBeFocused();
      await expect(results(page).getByRole("status")).toContainText("Execution completed", { timeout: 15_000 });
      await expect(results(page).locator("li .evaluation-outcome")).toHaveText("Passed");
      await expect(results(page)).toContainText("Attempt 1: Request failed");
      await expect(results(page)).toContainText("Attempt 2: Response received");
      await expect(results(page).getByRole("link", { name: "Open newly captured run" })).toHaveAttribute("href", "/runs/" + freshId);
      await expect(results(page)).toContainText("Actual cost: Unavailable");
      await results(page).getByText("Checks and attempts", { exact: true }).click();
      await expect(results(page).getByText(/Observed.*paid/)).toBeVisible();
      expect(calls.map(item => item.userMessage)).toEqual([EVALUATION_INPUT, EVALUATION_INPUT]);
      expect(calls[0].executionId).toBe(calls[1].executionId);
      expect(calls[0].replayRunId).not.toBe(calls[1].replayRunId);
      await expect(optIn(page)).not.toBeChecked();
      const pending = page.waitForEvent("download");
      await results(page).getByRole("button", { name: "Download execution JSON" }).click();
      const filename = await (await pending).path();
      const record = JSON.parse(await readFile(filename!, "utf8")) as DatasetExecution;
      expect(record.id).toBe(calls[0].executionId);
      expect(record.cases[0].grading).toMatchObject({ status: "pass", runId: freshId });
      expect(record.cases[0].attempts.map(item => item.status)).toEqual(["failed", "transport_success"]);
      expect(executionCandidates(record, revision)).toEqual({
        datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash,
        assignments: [{ caseId: revision.cases[0].id, runId: freshId }],
      });
      await panel(page).getByRole("button", { name: "Hide results" }).click();
      await expect(panel(page).getByRole("button", { name: "Execution history" })).toBeFocused();
      await expect(results(page)).toHaveCount(0);
      await page.reload();
      await panel(page).getByRole("button", { name: "Execution history" }).click();
      await expect(results(page)).toContainText(record.id);
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: width < 500 ? 1400 : 900 });
        expect(await panel(page).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await panel(page).screenshot({ path: testInfo.outputPath(`execution-history-${width}.png`) });
      }
      await page.getByRole("combobox", { name: "Revision", exact: true }).selectOption("1");
      await expect(results(page)).toHaveCount(0);
      expect(calls).toHaveLength(2);
    });
  });

  test("captures from a finished execution prefill an experiment that only starts on request", async ({ page, request, runPhantom }) => {
    await withEndpoint(runPhantom.runtime.profile, runPhantom.url, "retry", async () => {
      const revision = await inspect(page, request, runPhantom.url);
      await optIn(page).check();
      await panel(page).getByLabel("Registered execution endpoint").selectOption("checkout");
      await panel(page).getByLabel("Maximum attempts per case").selectOption("2");
      await consent(page).check();
      await panel(page).getByLabel("I allow repeated side effects when an attempt fails or times out.").check();
      await start(page).click();
      const propose = results(page).getByRole("button", { name: "Use captures in experiment" });
      await expect(propose).toBeVisible({ timeout: 15_000 });

      const dialog = page.getByRole("dialog");
      const candidate = dialog.getByRole("combobox", { name: `Candidate run for ${revision.cases[0].name}`, exact: true });
      await propose.press("Enter");
      await expect(candidate).toHaveValue(freshId);
      await expect(dialog).toContainText("Verified the captured runs for this revision.");
      const experiments = `${runPhantom.url}/api/evaluations/experiments`;
      expect(await (await request.get(experiments)).json()).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(propose).toBeFocused();

      await page.getByRole("button", { name: "Run and compare", exact: true }).click();
      // Without a proposal the newest matching run is offered, which is the same fresh capture.
      await reviewRuns(page);
      await expect(candidate).toHaveValue(freshId);
      await page.keyboard.press("Escape");

      await propose.press("Enter");
      await expect(candidate).toHaveValue(freshId);
      await dialog.getByRole("textbox", { name: "Experiment name" }).fill("Fresh capture");
      await dialog.getByRole("button", { name: /^(?:Grade|Compare) \d+ runs?$/ }).click();
      await page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("button", { name: `Passed ${revision.cases[0].name}`, exact: true }).click({ timeout: 15_000 });
      await expect(page.getByRole("article", { name: `${revision.cases[0].name}: pass` })).toBeVisible();
      const [saved] = await (await request.get(experiments)).json();
      const experiment = await (await request.get(`${experiments}/${saved.id}`)).json();
      expect(experiment.results.map((row: { runId: string }) => row.runId)).toEqual([freshId]);
    });
  });

  test("a lost admission response can be recovered and cancelled without another dispatch", async ({ page, request, runPhantom }) => {
    await withEndpoint(runPhantom.runtime.profile, runPhantom.url, "hold", async calls => {
      await inspect(page, request, runPhantom.url);
      await optIn(page).check();
      await panel(page).getByLabel("Registered execution endpoint").selectOption("checkout");
      await consent(page).check();
      await page.route(runPhantom.url + executionPath, async route => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort("failed");
      }, { times: 1 });
      await start(page).click();
      await expect(panel(page).getByRole("alert")).toContainText("Check execution history");
      await expect.poll(() => calls.length).toBe(1);
      // Losing dispatch authority must never remove the ability to inspect and cancel admitted work.
      await writeFile(path.join(runPhantom.runtime.profile, ".runphantom", "dataset-execution-policy.json"),
        JSON.stringify({ version: 1, enabled: false, endpoints: [] }));
      await page.reload();
      await panel(page).getByRole("button", { name: "Execution history" }).click();
      await expect(results(page).getByRole("status")).toContainText("Execution running");
      await results(page).getByRole("button", { name: "Cancel remaining work" }).click();
      await expect(results(page).getByRole("status")).toContainText("Execution cancelled");
      await expect(results(page)).toContainText("External side effects may have occurred");
      await expect(results(page).locator("li .evaluation-outcome")).toHaveText("Could not check");
      await results(page).getByRole("button", { name: "Refresh execution" }).click();
      await expect(results(page).getByRole("status")).toContainText("Execution cancelled");
      expect(calls).toHaveLength(1);
    });
  });

  test("an endpoint policy change invalidates consent before any dispatch", async ({ page, request, runPhantom }) => {
    await withEndpoint(runPhantom.runtime.profile, runPhantom.url, "hold", async calls => {
      await inspect(page, request, runPhantom.url);
      await optIn(page).check();
      await panel(page).getByLabel("Registered execution endpoint").selectOption("checkout");
      await consent(page).check();
      const file = path.join(runPhantom.runtime.profile, ".runphantom", "dataset-execution-policy.json");
      const policy = JSON.parse(await readFile(file, "utf8"));
      policy.endpoints[0].revision = "r2";
      await writeFile(file, JSON.stringify(policy));
      await start(page).click();
      await expect(panel(page).getByRole("alert")).toContainText("The endpoint policy changed");
      await expect(optIn(page)).not.toBeChecked();
      await optIn(page).check();
      await expect(consent(page)).not.toBeChecked();
      await expect(start(page)).toBeDisabled();
      expect(calls).toEqual([]);
    });
  });
});
