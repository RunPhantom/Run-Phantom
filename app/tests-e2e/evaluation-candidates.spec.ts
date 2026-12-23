import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_INPUT, EVALUATION_RUNS, seedEvaluationRuns, reviewRuns } from "./evaluation-fixture";
import type { DatasetRevision } from "../../src/evaluations/protocol";

const REFUND = "Describe a different customer refund.";

/** A run that asks the same question as the mismatch fixture, started this many milliseconds from it. */
async function captureRefund(request: APIRequestContext, url: string, traceId: string, offset: number, steps = 0) {
  const clock = (ms: number) => String(BigInt(1_780_000_000_000 + offset + ms) * 1_000_000n);
  const attributes = Object.entries({ "runphantom.span.kind": "agent_root", "runphantom.input": REFUND, "runphantom.output": '{"status":"paid"}', "ai.telemetry.metadata.runphantom.eventName": "Refund agent" })
    .map(([key, stringValue]) => ({ key, value: { stringValue } }));
  const span = { traceId, spanId: traceId.slice(-16), name: "Refund agent", kind: 1, startTimeUnixNano: clock(0), endTimeUnixNano: clock(1000), status: { code: 1 }, attributes };
  const children = Array.from({ length: steps }, (_, index) => ({ traceId, spanId: traceId.slice(-8) + String(index + 1).padStart(8, "0"), parentSpanId: span.spanId, name: "step", kind: 1,
    startTimeUnixNano: clock(1), endTimeUnixNano: clock(2), status: { code: 1 }, attributes: [] }));
  expect((await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans: [span, ...children] }] }] } })).ok()).toBe(true);
}

test("candidate matching preserves a chosen response, leaves ambiguous cases open and grades the matched run", async ({ page, request, runPhantom }, testInfo) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const updated = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: {
    expectedVersion: revision.version, cases: [
      { name: "Refund", input: "Describe a different customer refund.", rules: [{ kind: "json" }] },
      { name: "Checkout", sourceRunId: EVALUATION_RUNS.baseline, rules: [{ kind: "output", operation: "contains", value: "parallel" }] },
      { name: "No capture", input: "A different question", rules: [{ kind: "json" }] },
    ],
  } });
  expect(updated.ok()).toBe(true);
  const frozen = await updated.json() as DatasetRevision;
  await page.goto(`${url}/evaluations?datasetId=${frozen.datasetId}&version=${frozen.version}`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const pick = (name: string) => dialog.getByRole("combobox", { name: `Candidate run for ${name}`, exact: true });
  await reviewRuns(page, "Refund reliability");
  await pick("Checkout").selectOption(EVALUATION_RUNS.ambiguous);
  const chosen = dialog.getByRole("combobox", { name: /^Response span for Checkout/ });
  const responseId = EVALUATION_RUNS.ambiguous.slice(-8) + "00000004";
  await chosen.selectOption(responseId);
  await dialog.evaluate(element => { element.scrollTop = 0; });
  await page.screenshot({ path: testInfo.outputPath("assignment-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("assignment-mobile.png") });
  await pick("Refund").selectOption("");
  await dialog.getByRole("button", { name: "Use newest runs" }).click();
  await expect(pick("Refund")).toHaveValue(EVALUATION_RUNS.mismatch);
  await expect(pick("Checkout")).toHaveValue(EVALUATION_RUNS.ambiguous);
  await expect(chosen).toHaveValue(responseId);
  await expect(pick("No capture")).toHaveValue("");
  await expect(dialog).toContainText("1 case has no run.");
  await pick("No capture").selectOption(EVALUATION_RUNS.rejected);
  await dialog.getByRole("button", { name: "Preview candidate for No capture" }).click();
  await expect(dialog.getByText(/input differs/i)).toBeVisible();
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
  const started = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/evaluations/experiments"));
  await dialog.getByRole("button", { name: /^(?:Grade|Compare) \d+ runs?$/ }).click();
  const payload = (await started).postDataJSON();
  expect(payload.assignments[0]).toMatchObject({ expectedUpdatedAt: expect.any(Number), expectedSnapshotTag: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(payload.assignments[1]).toMatchObject({ outputSpanId: responseId });
  expect(payload.assignments[2]).toMatchObject({ expectedSnapshotTag: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const results = page.getByRole("region", { name: "Experiment results" });
  await expect(results.getByRole("status").first()).toHaveText("completed");
  for (const [name, words, outcome] of [["Refund", "Passed", "pass"], ["Checkout", "Passed", "pass"], ["No capture", "Could not check", "inconclusive"]]) {
    await results.getByRole("button", { name: `${words} ${name}`, exact: true }).click();
    await expect(results.getByRole("article", { name: `${name}: ${outcome}`, exact: true })).toBeVisible();
  }
});

test("source runs and earlier runs are labelled for manual use and never filled as a fix", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const response = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: { expectedVersion: revision.version, cases: [
    { name: "Refund regression", sourceRunId: EVALUATION_RUNS.mismatch, rules: [{ kind: "json" }] },
    { name: "Refund wording", input: REFUND, rules: [{ kind: "json" }] },
  ] } });
  const frozen = await response.json() as DatasetRevision;
  await page.goto(`${url}/evaluations?datasetId=${frozen.datasetId}&version=${frozen.version}`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const pick = (name: string) => dialog.getByRole("combobox", { name: `Candidate run for ${name}`, exact: true });
  const fill = dialog.getByRole("button", { name: "Use newest runs" });
  for (const name of ["Refund regression", "Refund wording"]) {
    await expect(pick(name)).toHaveAccessibleDescription("Only source runs match");
    await expect(pick(name).locator(`option[value="${EVALUATION_RUNS.mismatch}"]`)).toHaveText(/^Source ·/);
  }
  await expect(fill).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("candidates-only-sources.png"), animations: "disabled" });

  await captureRefund(request, url, "0000000000000000000000000000f001", -60_000);
  await dialog.getByRole("button", { name: "Refresh matches" }).click();
  await expect(pick("Refund regression")).toHaveAccessibleDescription("Only an earlier run matches · choose manually");
  await expect(pick("Refund wording")).toHaveAccessibleDescription("Exact input");
  await pick("Refund wording").selectOption("");
  await expect(pick("Refund wording")).toHaveAccessibleDescription("1 exact match");
  await page.screenshot({ path: testInfo.outputPath("candidates-earlier-run.png"), animations: "disabled" });

  const fix = "0000000000000000000000000000f002";
  await captureRefund(request, url, fix, 60_000);
  await dialog.getByRole("button", { name: "Refresh matches" }).click();
  await expect(pick("Refund regression")).toHaveAccessibleDescription("1 exact match");
  await expect(pick("Refund wording")).toHaveAccessibleDescription("2 exact matches · choose one");
  await fill.click();
  await expect(pick("Refund regression")).toHaveValue(fix);
  await expect(pick("Refund wording")).toHaveValue(fix);
  await expect(pick("Refund wording")).toHaveAccessibleDescription("Newest of 2 matching runs");
  await page.screenshot({ path: testInfo.outputPath("candidates-fix-filled.png"), animations: "disabled" });
});

test("matches for a deleted source are labelled as undated instead of earlier", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom, match = "0000000000000000000000000000f003";
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const response = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: { expectedVersion: revision.version, cases: [
    { name: "Refund regression", sourceRunId: EVALUATION_RUNS.mismatch, rules: [{ kind: "json" }] },
  ] } });
  const frozen = await response.json() as DatasetRevision;
  await captureRefund(request, url, match, 60_000);
  expect((await request.delete(`${url}/api/runs/${EVALUATION_RUNS.mismatch}`)).ok()).toBe(true);
  await page.goto(`${url}/evaluations?datasetId=${frozen.datasetId}&version=${frozen.version}`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const choose = dialog.getByRole("combobox", { name: "Candidate run for Refund regression", exact: true });
  await expect(choose).toHaveAccessibleDescription("The match may be older than the deleted source · choose manually");
  await expect(choose.locator(`option[value="${match}"]`)).toHaveText(/^Age unknown ·/);
  await expect(dialog.getByRole("button", { name: "Use newest runs" })).toBeDisabled();
  await choose.selectOption(match);
  await expect(choose).toHaveAccessibleDescription("Exact input · may be older than the source");
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("candidates-deleted-source.png"), animations: "disabled" });
});

test("several earlier runs are not offered as exact matches, and an unread newer run is reported", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const earlier = ["0000000000000000000000000000d001", "0000000000000000000000000000d002"];
  for (const [index, id] of earlier.entries()) await captureRefund(request, url, id, -120_000 + index * 30_000);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const response = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: { expectedVersion: revision.version, cases: [
    { name: "Refund regression", sourceRunId: EVALUATION_RUNS.mismatch, rules: [{ kind: "json" }] },
  ] } });
  const frozen = await response.json() as DatasetRevision;
  await page.goto(`${url}/evaluations?datasetId=${frozen.datasetId}&version=${frozen.version}`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const choose = dialog.getByRole("combobox", { name: "Candidate run for Refund regression", exact: true });
  const fill = dialog.getByRole("button", { name: "Use newest runs" });
  const refresh = dialog.getByRole("button", { name: "Refresh matches" });
  await expect(choose).toHaveAccessibleDescription("Only earlier runs match · choose manually");
  await expect(fill).toBeDisabled();
  for (const id of earlier) await expect(choose.locator(`option[value="${id}"]`)).toHaveText(/^Earlier ·/);
  await expect(choose.locator("option", { hasText: /^Exact ·/ })).toHaveCount(0);
  await choose.selectOption(earlier[1]);
  await expect(choose).toHaveAccessibleDescription("Exact input · earlier run cannot show a fix");
  await page.screenshot({ path: testInfo.outputPath("candidates-two-earlier-picked.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Preview candidate for Refund regression" }).click();
  await expect(dialog.getByRole("region", { name: "Candidate snapshot" })).toBeVisible();
  await expect(choose).toHaveAccessibleDescription("Exact input · earlier run cannot show a fix");
  await choose.selectOption("");

  const unread = "0000000000000000000000000000d003";
  await captureRefund(request, url, unread, 60_000, 2100);
  await refresh.click();
  await expect(choose).toHaveAccessibleDescription("A newer run could not be checked · choose manually");
  await expect(fill).toBeDisabled();
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath("candidates-newer-unread.png"), animations: "disabled" });

  const fixes = ["0000000000000000000000000000d004", "0000000000000000000000000000d005"];
  for (const [index, id] of fixes.entries()) await captureRefund(request, url, id, 120_000 + index * 30_000);
  await refresh.click();
  await expect(choose).toHaveAccessibleDescription("2 exact matches · choose one · another run could not be checked");
  await expect(choose.locator("option", { hasText: /^Exact ·/ })).toHaveCount(2);
  await expect(choose.locator("option", { hasText: /^Earlier ·/ })).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("candidates-exact-beside-unread.png"), animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 900 });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await choose.selectOption(fixes[0]);
  await expect(choose).toHaveAccessibleDescription("Exact input");
});

test("ambiguous inputs stay manual and model costs follow explicit response choices without dispatch", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const rubric = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Is the answer accurate?", threshold: .75 } as const;
  const rules = [rubric, { ...rubric, model: "gpt-5-nano" }];
  const draft = await createEvaluationDataset(request, url, rules);
  // Typed input has no source run, so every capture of this question competes.
  const saved = await request.put(`${url}/api/evaluations/datasets/${draft.datasetId}`, { data: {
    expectedVersion: draft.version, cases: [{ name: "Checkout result", input: EVALUATION_INPUT, rules }],
  } });
  const revision = await saved.json() as DatasetRevision;
  await page.goto(`${url}/evaluations?datasetId=${revision.datasetId}&version=${revision.version}`);
  const report = page.waitForResponse(response => response.url().includes("/candidates?"));
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  expect(await (await report).text()).not.toContain(EVALUATION_INPUT);
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const choose = dialog.getByRole("combobox", { name: "Candidate run for Checkout result", exact: true });
  await reviewRuns(page, "Review before charging");
  await expect(choose).toHaveAccessibleDescription("Newest of 5 matching runs");
  await choose.selectOption("");
  await expect(choose).toHaveAccessibleDescription("5 exact matches · choose one");
  const charges = dialog.getByRole("region", { name: "Model judge preview" });
  await expect(charges).toHaveCount(0);
  await choose.selectOption(EVALUATION_RUNS.baseline);
  await expect(charges).toContainText("Up to 2 judge calls");
  await expect(charges).toContainText("OpenAI · gpt-5-nano");
  await expect(charges).toContainText("OpenAI · gpt-4.1-mini");
  await expect(charges).toContainText(/Estimated \$0\.\d+/);
  const allow = dialog.getByRole("checkbox", { name: /^Allow model judges/ });
  const start = dialog.getByRole("button", { name: /^(?:Grade|Compare) \d+ runs?$/ });
  await expect(start).toBeDisabled();
  await allow.check();
  await expect(start).toBeEnabled();
  await choose.selectOption(EVALUATION_RUNS.ambiguous);
  await expect(allow).not.toBeChecked();
  await expect(charges).toContainText("Estimate unavailable");
  await allow.check();
  const span = dialog.getByRole("combobox", { name: /^Response span for Checkout result/ });
  await span.selectOption(EVALUATION_RUNS.ambiguous.slice(-8) + "00000004");
  await expect(allow).not.toBeChecked();
  await expect(allow).toBeDisabled();
  await expect(start).toHaveAccessibleDescription(/Preview each unverified response/);
  await dialog.getByRole("button", { name: /^Preview candidate for/ }).click();
  await expect(allow).toBeEnabled();
  await expect(charges).toContainText(/Estimated \$0\.\d+/);
  await expect(start).toBeDisabled();
  await dialog.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.screenshot({ path: testInfo.outputPath("judge-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.screenshot({ path: testInfo.outputPath("judge-mobile.png") });
  expect(await (await request.get(`${url}/api/evaluations/experiments`)).json()).toEqual([]);
});

test("large run and span lists stay searchable and keep the selected IDs when filtered", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  await page.route(/\/api\/runs$/, async route => {
    const response = await route.fetch();
    const rows = await response.json();
    const extra = Array.from({ length: 5000 - rows.length }, (_, index) => ({
      id: `extra-run-${index}`, started_at: 1, last_updated_at: 1, name: "Another run",
      metadata: index === 25 ? JSON.stringify({ demo: true, default: true }) : null,
    }));
    await route.fulfill({ response, json: [...extra, ...rows] });
  });
  await page.route("**/response-spans", async route => {
    const response = await route.fetch();
    const row = await response.json();
    const extra = Array.from({ length: 500 }, (_, index) => ({ id: `span-${index}`, name: "Other", spanType: "MODEL" }));
    await route.fulfill({ response, json: { ...row, spans: [...extra, ...row.spans] } });
  });
  await page.goto(`${url}/evaluations?datasetId=${revision.datasetId}&version=${revision.version}`);
  await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const choose = dialog.getByRole("combobox", { name: "Candidate run for Checkout result", exact: true });
  const search = dialog.getByRole("searchbox", { name: /^Search captured runs/ });
  await expect(search).toBeVisible();
  await expect(choose.locator("option")).toHaveCount(41);
  await expect(choose.locator('option[value="extra-run-25"]')).toHaveText(/^Sample ·/);
  await search.fill(EVALUATION_RUNS.mismatch);
  await expect(choose.locator("option")).toHaveCount(2);
  await choose.selectOption(EVALUATION_RUNS.mismatch);
  await search.fill("unmatched-search");
  await expect(choose).toHaveValue(EVALUATION_RUNS.mismatch);
  await expect(choose.locator("option")).toHaveCount(2);
  const spans = dialog.getByRole("combobox", { name: /^Response span for Checkout result/ });
  const spanSearch = dialog.getByRole("searchbox", { name: /^Search spans/ });
  await expect(spanSearch).toBeVisible();
  await expect(spans.locator("option")).toHaveCount(41);
  const selected = EVALUATION_RUNS.mismatch.slice(-8) + "00000004";
  await spanSearch.fill(selected);
  await spans.selectOption(selected);
  await spanSearch.fill("");
  await expect(spans).toHaveValue(selected);
  await expect(spans.locator("option")).toHaveCount(42);
  await search.fill("");
  await expect(choose).toHaveValue(EVALUATION_RUNS.mismatch);
  await expect(choose.locator("option")).toHaveCount(42);
});

test("stale input matches require refresh and closing a pending preview cancels the fetch", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }]);
  const response = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: {
    expectedVersion: revision.version, cases: [{ name: "Refund", input: "Describe a different customer refund.", rules: [{ kind: "json" }] }],
  } });
  const current = await response.json() as DatasetRevision;
  await page.route("**/candidates?*", async route => {
    const original = await route.fetch();
    const data = await original.json();
    data.matches[0].updatedAt--;
    await route.fulfill({ response: original, json: data });
  }, { times: 1 });
  await page.goto(`${url}/evaluations?datasetId=${current.datasetId}&version=${current.version}`);
  const open = page.getByRole("button", { name: "Run and compare", exact: true });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Run and compare" });
  const choose = dialog.getByRole("combobox", { name: "Candidate run for Refund", exact: true });
  await expect(choose).toHaveAccessibleDescription("Run changed · refresh");
  const fill = dialog.getByRole("button", { name: "Use newest runs" });
  await expect(fill).toBeDisabled();
  await dialog.getByRole("button", { name: "Refresh matches" }).click();
  await expect(choose).toHaveValue(EVALUATION_RUNS.mismatch);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/snapshot", async route => {
    await gate;
    await route.continue();
  });
  const started = page.waitForRequest("**/snapshot");
  const aborted = page.waitForEvent("requestfailed", { predicate: req => req.url().endsWith("/snapshot"), timeout: 10_000 });
  await dialog.getByRole("button", { name: "Preview candidate for Refund" }).click();
  await started;
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  release();
  await aborted;
  await open.click();
  await reviewRuns(page);
  await expect(choose).toHaveValue(EVALUATION_RUNS.mismatch);
  await expect(dialog.getByRole("region", { name: "Candidate snapshot" })).toHaveCount(0);
});
