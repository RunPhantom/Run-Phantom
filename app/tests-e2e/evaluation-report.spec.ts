import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, REPO_ROOT_PATH } from "./fixtures";
import { seedEvaluationRuns, createEvaluationDataset, startEvaluation, EVALUATION_RUNS } from "./evaluation-fixture";
import type { Experiment } from "../../src/evaluations/protocol";

async function gate(args: string[]) {
  const child = spawn("bun", ["scripts/check-evaluation.ts", ...args], { cwd: REPO_ROOT_PATH, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += String(data); });
  child.stderr.on("data", data => { stderr += String(data); });
  const exitCode = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  return { exitCode, stdout, stderr };
}

test("evaluation reports: user downloads JSON/JUnit and a real CLI gate distinguishes pass, failure, unknown and incompatible input", async ({ page, request, runPhantom }, testInfo) => {
  await seedEvaluationRuns(request, runPhantom.url);
  const revision = await createEvaluationDataset(request, runPhantom.url, [{ kind: "output", operation: "equals", value: '{"status":"paid"}' }]);
  async function evaluate(runId: string) {
    const response = await request.post(`${runPhantom.url}/api/evaluations/experiments`, { data: { datasetId: revision.datasetId, name: `Report ${runId}`, assignments: [{ caseId: revision.cases[0].id, runId }] } });
    expect(response.status()).toBe(202);
    const initial = await response.json() as Experiment;
    await expect.poll(async () => (await (await request.get(`${runPhantom.url}/api/evaluations/experiments/${initial.id}`)).json() as Experiment).status).toBe("completed");
    return initial.id;
  }
  const passed = await evaluate(EVALUATION_RUNS.baseline);
  const failed = await evaluate(EVALUATION_RUNS.rejected);
  const unknown = await evaluate(EVALUATION_RUNS.mismatch);
  await page.goto(`${runPhantom.url}/evaluations?experimentId=${passed}`);
  await page.getByRole("region", { name: "Experiment results", exact: true }).getByText("Reports and CI", { exact: true }).click();
  for (const format of ["JSON", "JUnit"]) {
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: `Download ${format} report`, exact: true }).click();
    const download = await downloadPromise;
    const file = testInfo.outputPath(download.suggestedFilename());
    await download.saveAs(file);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("Describe the result of this checkout.");
    expect(text).not.toContain('{"status":"paid"}');
    if (format === "JSON") expect(JSON.parse(text).gate.pass).toBe(true);
    else {
      const validity = await page.evaluate(xml => {
        const document = new DOMParser().parseFromString(xml, "application/xml");
        return { errors: document.querySelectorAll("parsererror").length, tests: document.documentElement.getAttribute("tests") };
      }, text);
      expect(validity).toEqual({ errors: 0, tests: "1" });
    }
  }
  const tablePromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download table (CSV)", exact: true }).click();
  const table = await tablePromise;
  expect(table.suggestedFilename()).toBe(`results-${passed}.csv`);
  const tableFile = testInfo.outputPath(table.suggestedFilename());
  await table.saveAs(tableFile);
  const lines = await readFile(tableFile, "utf8");
  expect(lines).toContain("Describe the result of this checkout.");
  expect(lines).toContain('"{""status"":""paid""}"');
  await expect(page.getByText("Table downloaded. It holds the inputs and responses of the cases, so check it before you share it.")).toBeVisible();
  for (const [id, code] of [[passed, 0], [failed, 1], [unknown, 1]] as const) {
    const result = await gate(["--url", runPhantom.url, "--experiment", id]);
    expect(result.exitCode, result.stderr).toBe(code);
    expect(JSON.parse(result.stdout).gate.pass).toBe(code === 0);
  }
  const file = path.join(testInfo.outputDir, "ci.junit.xml");
  const regression = await gate(["--url", runPhantom.url, "--experiment", failed, "--baseline", passed, "--format", "junit", "--output", file]);
  expect(regression.exitCode, regression.stderr).toBe(1);
  expect(await readFile(file, "utf8")).toContain('<failure message="Evaluation failed">');
  const badBaseline = await gate(["--url", runPhantom.url, "--experiment", passed, "--baseline", "missing"]);
  expect(badBaseline.exitCode).toBe(2);
  expect((await gate(["--experiment", passed, "--format", "bad"])).exitCode).toBe(2);
  expect((await request.get(`${runPhantom.url}/api/evaluations/experiments/${passed}/report?format=bad`)).status()).toBe(400);
});

test("a reviewer can download the full comparison and enforce per-case limits in CI", async ({ page, request, runPhantom }, testInfo) => {
  await seedEvaluationRuns(request, runPhantom.url);
  const revision = await createEvaluationDataset(request, runPhantom.url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  const start = async (runId: string) => (await startEvaluation(request, runPhantom.url, revision, runId, "Private experiment " + runId.slice(-3))).id;
  const prior = await start(EVALUATION_RUNS.rejected);
  const repaired = await start(EVALUATION_RUNS.repaired);
  const unknown = await start(EVALUATION_RUNS.missing);
  const slower = await start(EVALUATION_RUNS.baseline);
  const compare = (candidate: string, baseline: string, ...args: string[]) => gate([
    "--url", runPhantom.url, "--experiment", candidate, "--baseline", baseline, "--format", "markdown", ...args,
  ]);
  const passing = await compare(repaired, prior, "--max-token-increase", "0", "--max-duration-increase-ms", "0");
  expect(passing.exitCode, passing.stderr).toBe(0);
  expect(passing.stdout).toContain("| Improved cases | 1 |");
  expect(passing.stdout).toContain("| Tokens | 1/1 | -25 | -25 | 0 | Pass |");
  const over = await compare(slower, repaired, "--max-token-increase", "24");
  expect(over.exitCode, over.stderr).toBe(1);
  expect(over.stdout).toContain("| Tokens | 1/1 | +25 | +25 | 24 | Fail |");
  const missing = await compare(unknown, repaired, "--max-cost-increase-usd", "1");
  expect(missing.exitCode, missing.stderr).toBe(1);
  expect(missing.stdout).toContain("| Cost (USD) | 0/1 | Unavailable | Unavailable | 1 | Incomplete |");
  const regressed = await compare(prior, repaired);
  expect(regressed.exitCode).toBe(1);
  expect(regressed.stdout).toContain("| Regressed cases | 1 |");

  const path = `${runPhantom.url}/api/evaluations/experiments/${prior}/report`;
  const legacy = await request.get(`${path}?baseline=${repaired}`);
  expect((await legacy.json()).comparison).not.toHaveProperty("metrics");
  const response = await request.get(`${path}?format=markdown&baseline=${repaired}`);
  expect(response.headers()["cache-control"]).toBe("no-store");
  expect(response.headers()["content-type"]).toContain("text/markdown");
  expect(await response.text()).toBe(regressed.stdout);
  expect((await request.get(`${path}?include=metrics`)).status()).toBe(400);
  expect((await request.get(`${path}?format=markdown&baseline=${prior}`)).status()).toBe(409);
  await page.goto(`${runPhantom.url}/evaluations/compare`);
  const region = page.getByRole("region", { name: "Experiment comparison", exact: true });
  await region.getByRole("combobox", { name: "Compare baseline" }).selectOption(repaired);
  await region.getByRole("combobox", { name: "Compare candidate" }).selectOption(prior);
  await region.getByRole("button", { name: "Fixed 0", exact: true }).click();
  const download = region.getByRole("button", { name: "Download Markdown", exact: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 920 });
    await region.getByRole("combobox", { name: "Compare candidate" }).focus();
    await page.keyboard.press("Tab");
    await expect(region.getByRole("button", { name: "Copy check command", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(region.getByRole("link", { name: "runphantom eval exec", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(region.locator("summary").filter({ hasText: /^Details$/ })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(download).toBeFocused();
    await expect(download).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await region.screenshot({ path: testInfo.outputPath(`report-${width}.png`) });
  }
  const file = page.waitForEvent("download");
  await download.press("Enter");
  const artifact = await file;
  expect(artifact.suggestedFilename()).toBe("runphantom-comparison.md");
  const markdown = await readFile(await artifact.path(), "utf8");
  expect(markdown).toBe(regressed.stdout);
  for (const hidden of [prior, repaired, "Private experiment", "Checkout result", EVALUATION_RUNS.rejected, "Describe the result", "declined"]) {
    expect(markdown).not.toContain(hidden);
  }
  await page.route("**/report?**", route => route.fulfill({ status: 409, json: { error: "Comparison is unavailable" } }));
  await download.click();
  await expect(region.getByRole("alert")).toContainText("Comparison is unavailable");
  await expect(download).toBeEnabled();
});
