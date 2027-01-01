import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation, traceFixture } from "./evaluation-fixture";
import type { DatasetRevision } from "../src/api/evaluations";

test("one summary request per page and keyboard review of frozen evidence", async ({ page, request, runPhantom }) => {
  const url = runPhantom.url;
  await seedEvaluationRuns(request, url);
  const first = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  const dataset = await request.put(`${url}/api/evaluations/datasets/${first.datasetId}`, { data: {
    expectedVersion: first.version,
    cases: ["Payment state", "Submitted"].map((name, i) => ({ name, sourceRunId: EVALUATION_RUNS.baseline,
      rules: i ? [{ kind: "tools", operation: "required", names: ["submit_order"] }] : first.cases[0].rules })),
  } });
  expect(dataset.status()).toBe(201);
  const rev = await dataset.json() as DatasetRevision;
  await startEvaluation(request, url, rev, EVALUATION_RUNS.baseline, "Approved");
  await startEvaluation(request, url, rev, EVALUATION_RUNS.rejected, "Declined");
  await startEvaluation(request, url, rev, EVALUATION_RUNS.repaired, "Recovered");
  const calls: string[] = [];
  page.on("request", req => {
    if (req.url().includes("/api/evaluations/compare")) calls.push(new URL(req.url()).pathname);
  });
  await page.goto(url + "/evaluations/experiments");
  const show = page.getByRole("button", { name: "Show 1 regression against Approved" });
  await expect(show).toBeVisible();
  expect(calls).toEqual(["/api/evaluations/compare-summaries"]);
  await show.click();
  const pane = page.getByRole("region", { name: "Experiment comparison", exact: true });
  await expect(pane.locator("del")).toContainText("paid");
  await expect(pane.locator("ins")).toContainText("declined");
  await expect(pane.getByRole("link", { name: "2. submit_order" })).toHaveCount(2);
  const ordered = pane.getByRole("region", { name: "Tool path comparison" });
  await expect(ordered).toContainText("Same sequence of 2 tool calls.");
  await expect(ordered).toContainText("Some arguments are unavailable.");
  await expect(ordered.getByRole("link")).toHaveCount(0);
  await pane.getByRole("button", { name: "All 2", exact: true }).click();
  const cases = pane.getByRole("list", { name: "Compared cases" }).getByRole("button");
  await cases.first().press("ArrowDown");
  await expect(cases.last()).toBeFocused();
  await expect(pane.getByText("No check changed.")).toBeVisible();
  await cases.last().press("k");
  await expect(cases.first()).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pane.getByRole("link", { name: "Open candidate run" })).toBeVisible();
  expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("compare repeated tool calls without revealing arguments and jump to the exact changed span", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom;
  for (const kind of ["baseline", "rejected", "repaired", "mismatch"] as const) {
    const trace = traceFixture(kind);
    const spans = trace.resourceSpans[0].scopeSpans[0].spans;
    for (const index of [1, 2]) {
      const span = spans[index];
      span.name = "submit_order";
      span.attributes = span.attributes.filter(item => item.key !== "ai.toolCall.name");
      const order = kind === "rejected" && index === 2 ? "private-change" : "private-control";
      span.attributes.push(
        { key: "ai.toolCall.name", value: { stringValue: "submit_order" } },
        { key: "ai.toolCall.args", value: { stringValue: JSON.stringify({ order }) } },
      );
    }
    if (kind === "repaired") spans[2].startTimeUnixNano = spans[1].startTimeUnixNano;
    expect((await request.post(url + "/v1/traces", { data: trace })).ok()).toBe(true);
  }
  const revision = await createEvaluationDataset(request, url, [
    { kind: "toolArgument", name: "submit_order", path: "order", match: "all", equals: "private-control" },
  ]);
  const start = (kind: keyof typeof EVALUATION_RUNS) => startEvaluation(request, url, revision, EVALUATION_RUNS[kind], kind);
  const baseline = await start("baseline"), changed = await start("rejected");
  const tied = await start("repaired"), other = await start("mismatch");
  await page.goto(url + "/evaluations/compare");
  const pane = page.getByRole("region", { name: "Experiment comparison", exact: true });
  const review = pane.getByRole("region", { name: "Tool path comparison" });
  const compare = (id: string) => pane.getByRole("combobox", { name: "Compare candidate" }).selectOption(id);
  await pane.getByRole("combobox", { name: "Compare baseline" }).selectOption(baseline.id);
  await compare(tied.id);
  await expect(review).toContainText("tied or overlapping");
  await expect(review.getByRole("link")).toHaveCount(0);
  await compare(other.id);
  await expect(review).toContainText("verified match to the case input");
  await compare(changed.id);
  await expect(review).toContainText("First observed change at step 2");
  await expect(review).toContainText("The candidate passed different arguments.");
  await expect(pane.locator(".evaluation-review-focus")).not.toContainText(/private-control|private-change/);
  await expect(pane.locator(".evaluation-review-focus")).toContainText("submit_order argument check");
  await expect(pane.locator("del")).toContainText("paid");
  await expect(pane.locator("ins")).toContainText("declined");
  await expect(pane.locator('.evaluation-tool-path a[aria-current="step"]')).toHaveCount(2);
  const jump = review.getByRole("link", { name: "Candidate step 2, submit_order" });
  const expectedPath = (run: typeof baseline) => `/runs/${run.results[0].runId}/span/${run.results[0].snapshot.tools[1].spanId}`;
  await expect(review.getByRole("link", { name: "Baseline step 2, submit_order" })).toHaveAttribute("href", expectedPath(baseline));
  await expect(jump).toHaveAttribute("href", expectedPath(changed));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 960 });
    await pane.getByRole("list", { name: "Compared cases" }).getByRole("button").focus();
    const evidence = pane.getByRole("group", { name: "Case evidence" });
    for (const stop of [
      evidence.getByRole("link", { name: "Open submit_order (step 2)", exact: true }),
      review.getByRole("link", { name: "Baseline step 2, submit_order" }),
    ]) {
      await page.keyboard.press("Tab");
      await expect(stop).toBeFocused();
    }
    await page.keyboard.press("Tab");
    await expect(jump).toBeFocused();
    await expect(jump).toBeInViewport();
    expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect((await jump.boundingBox())!.height).toBeGreaterThan(43.99);
    await pane.locator(".evaluation-review-focus").screenshot({ path: testInfo.outputPath(`divergence-${width}.png`) });
  }
  await jump.press("Enter");
  await expect.poll(() => new URL(page.url()).pathname).toBe(expectedPath(changed));
});

test("a changed input stays visible when the same step also records a new error", async ({ page, request, runPhantom }, testInfo) => {
  const { url } = runPhantom;
  for (const kind of ["baseline", "rejected"] as const) {
    const trace = traceFixture(kind);
    const span = trace.resourceSpans[0].scopeSpans[0].spans[2];
    const order = kind === "baseline" ? "private-control" : "private-wrong";
    span.attributes.push({ key: "ai.toolCall.args", value: { stringValue: JSON.stringify({ order }) } });
    if (kind === "rejected") span.status = { code: 2 };
    expect((await request.post(url + "/v1/traces", { data: trace })).ok()).toBe(true);
  }
  const revision = await createEvaluationDataset(request, url, [
    { kind: "toolArgument", name: "submit_order", path: "order", match: "all", equals: "private-control" },
  ]);
  await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Approved");
  await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Wrong order");
  await page.goto(url + "/evaluations/experiments");
  await page.getByRole("button", { name: "Show 1 regression against Approved" }).click();
  const pane = page.getByRole("region", { name: "Experiment comparison", exact: true });
  const review = pane.getByRole("region", { name: "Tool path comparison" });
  await expect(review).toContainText("First observed change at step 2");
  await expect(review).toContainText("The candidate passed different arguments and recorded a new tool error.");
  await expect(pane.locator(".evaluation-review-focus")).not.toContainText(/private-control|private-wrong/);
  await pane.locator(".evaluation-review-focus").screenshot({ path: testInfo.outputPath("arguments-and-error.png") });
});
