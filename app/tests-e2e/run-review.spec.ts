import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Page } from "@playwright/test";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import type { AiReviewJob, AiReviewPlan, RunReview } from "../../src/evaluations/run-review/types";
import { expect, test } from "./fixtures";

const examples = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures/run-review-examples.json"), "utf8")) as Array<{ id: string; runId: string; trace: unknown }>;
const example = (kind: string) => examples.find(item => item.id.includes(`-${kind}-`))!;
const GOOD = example("plain"), REPEATED = example("duplicate_write"), HIDDEN = example("hidden_soft_error"), WRONG = example("wrong_number"), RETRIED = example("retry_ok");

async function send(request: APIRequestContext, url: string, runs: Array<{ trace: unknown }>) {
  for (const { trace } of runs) { const response = await request.post(`${url}/v1/traces`, { data: trace }); expect(response.ok(), await response.text()).toBe(true); }
}
const panel = (page: Page) => page.getByRole("dialog", { name: /^Review of/ });
const fits = (page: Page) => panel(page).evaluate(node => node.scrollWidth <= node.clientWidth);

test("a reader opens the review, follows a finding to its step and comes back", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [REPEATED]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${url}/runs/${REPEATED.runId}`);
  const open = page.getByRole("button", { name: "Review run" });
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(panel(page).getByRole("status").first()).toContainText("1 problem found");
  await expect(panel(page).getByRole("listitem", { name: "move_lesson ran 2 times with the same input" })).toContainText("This tool changes something");
  await panel(page).getByRole("link", { name: "Open move_lesson, call 2" }).click();
  await expect(panel(page)).toBeHidden();
  await expect(page.getByRole("region", { name: "Span details" })).toContainText("move_lesson");
  await page.goBack();
  await expect(panel(page).getByRole("status").first()).toContainText("1 problem found");
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(page).toHaveURL(`${url}/runs/${REPEATED.runId}`);
  expect(errors).toEqual([]);
});

test("closing the panel returns the focus to the button", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD]);
  await page.goto(`${url}/runs/${GOOD.runId}`);
  const open = page.getByRole("button", { name: "Review run" });
  await open.click();
  await expect(panel(page).getByRole("status").first()).toContainText("No problems found");
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
});

test("finding nothing is never called good, and says what was not checked", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD, RETRIED]);
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await expect(panel(page).getByRole("status").first()).toHaveText("No problems found5 areas checked. Whether the answer is right was not checked.");
  await expect(panel(page)).not.toContainText(/\bgood\b|\bpassed\b/i);
  await page.goto(`${url}/runs/${RETRIED.runId}?review=open`);
  await expect(panel(page).getByText("1 thing worth knowing")).toBeVisible();
  await expect(panel(page).getByRole("listitem", { name: /failed and then worked/ })).toBeVisible();
});

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [390, "light"], [390, "dark"]] as const) {
  test(`a finding becomes a saved check at ${width} px in ${theme}`, async ({ page, request, runPhantom: { url } }, info) => {
    await send(request, url, [REPEATED]);
    await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/runs/${REPEATED.runId}?review=open`);
    const create = panel(page).getByRole("button", { name: "Create check" });
    await create.focus();
    await page.keyboard.press("Enter");
    const form = panel(page).getByRole("form", { name: /^Create a check/ });
    await expect(form.getByRole("combobox", { name: "Dataset" })).toBeFocused();
    await expect(form).toContainText("move_lesson is called at most once with the same");
    await page.screenshot({ path: info.outputPath(`create-${width}-${theme}.png`) });
    expect(await fits(page)).toBe(true);
    await form.getByRole("textbox", { name: "Name of the new dataset" }).fill("Timetable problems");
    await form.getByRole("textbox", { name: "Name of the case" }).press("Enter");
    const saved = panel(page).getByRole("status").filter({ hasText: "Saved in Timetable problems, revision 2." });
    await expect(saved).toBeFocused();
    const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json() as Array<{ id: string }>;
    const revision = await (await request.get(`${url}/api/evaluations/datasets/${id}`)).json() as DatasetRevision;
    expect(revision.cases).toHaveLength(1);
    expect(revision.cases[0]).toMatchObject({ name: "move_lesson ran 2 times with the same input", sourceRunId: REPEATED.runId, rules: [{ kind: "toolCount", name: "move_lesson", max: 1 }] });
    await saved.getByRole("link", { name: "Open the case" }).click();
    await expect(page).toHaveURL(new RegExp(`/evaluations/datasets/${id}/cases/`));
  });
}

test("the same check is not added twice, and another case keeps everything", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [REPEATED]);
  const created = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Mine" } })).json() as DatasetRevision;
  await request.put(`${url}/api/evaluations/datasets/${created.datasetId}`, { data: { expectedVersion: 1, cases: [{ name: "Older", input: "Hello", key: "older", expectedAnswer: "Hi", tags: ["smoke"], rules: [{ kind: "errors", max: 0 }] }] } });
  const read = async () => (await request.get(`${url}/api/evaluations/datasets/${created.datasetId}`)).json() as Promise<DatasetRevision>;
  const [before] = (await read()).cases;
  for (const text of ["Saved in Mine, revision 3.", "Mine already has this check."]) {
    await page.goto(`${url}/runs/${REPEATED.runId}?review=open`);
    await panel(page).getByRole("button", { name: "Create check" }).click();
    await panel(page).getByRole("button", { name: "Save check" }).click();
    await expect(panel(page).getByText(text)).toBeVisible();
  }
  const { version, cases } = await read();
  expect(version).toBe(3);
  expect(cases).toHaveLength(2);
  expect(cases[0]).toEqual(before);
});

test("a deleted run and a failed read say what happened", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD]);
  let fail = true;
  await page.route("**/api/evaluations/run-reviews/*", route => fail ? route.fulfill({ status: 413, json: { error: "Trace exceeds the evaluation span limit" } }) : route.fallback());
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await expect(panel(page).getByRole("alert")).toHaveText("This run could not be reviewed. Trace exceeds the evaluation span limit");
  fail = false;
  await panel(page).getByRole("button", { name: "Try again" }).click();
  await expect(panel(page).getByRole("status").first()).toContainText("No problems found");
});

// The daemon's side of a paid review has unit tests. Here a stand-in answers, so that nothing can be sent from a test.
test("a model is asked only after the price is accepted, and its answer names a step", async ({ page, request, runPhantom: { url } }, info) => {
  await send(request, url, [GOOD]);
  const plan: AiReviewPlan = { unavailable: null, model: "test-model", calls: 1, maximumCostUsd: 0.0041, runs: [{ runId: GOOD.runId, runName: "library", reason: null, seesInstructions: false, seesTools: "results", reviewed: false }] };
  const job: AiReviewJob = { id: "job", status: "running", createdAt: 1, runs: [{ runId: GOOD.runId, status: "running", reason: null }], costUsd: 0, unknownCostCalls: 0 };
  let answered = false, starts = 0, sent: unknown = null;
  await page.route("**/api/evaluations/run-review-jobs/plan", route => route.fulfill({ json: plan }));
  await page.route("**/api/evaluations/run-review-jobs", route => { starts++; sent = route.request().postDataJSON(); return route.fulfill({ status: 202, json: job }); });
  await page.route("**/api/evaluations/run-review-jobs/job", route => route.fulfill({ json: answered ? { ...job, status: "completed", costUsd: 0.0009, runs: [{ runId: GOOD.runId, status: "done", reason: null }] } : job }));
  await page.route("**/api/evaluations/run-reviews/*", async route => {
    const review = await (await route.fetch()).json() as RunReview;
    await route.fulfill({ json: { ...review, aiAvailable: true, ai: answered ? { runId: GOOD.runId, runUpdatedAt: review.updatedAt, reviewedAt: 1_797_000_000_000, model: "test-model", sawInstructions: false, sawTools: "results", met: ["It dealt with the whole request"], usage: null,
      unknown: [{ question: "Its own instructions", note: "The trace does not contain the agent's instructions." }], findings: [{ id: "ai-right-details", area: "instructions", level: "problem", title: "A tool was called with the wrong details", detail: "It renewed another loan.", said: null, found: null, steps: [], check: null, noCheck: "Only a model could check this." }] } : null } satisfies RunReview });
  });
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  const form = panel(page).getByRole("region", { name: "What would be sent" });
  await expect(form).toContainText("go to OpenAI, to the model test-model");
  await expect(form).toContainText("does not contain the agent’s instructions");
  expect(starts).toBe(0);
  await form.getByRole("button", { name: "Cancel" }).click();
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  await form.getByRole("button", { name: "Send for at most $0.005" }).click();
  await expect(panel(page).getByText("The model is reading this run.")).toBeVisible();
  expect(sent).toMatchObject({ runIds: [GOOD.runId], consent: { maxCalls: 1, maxCostUsd: 0.005 } });
  answered = true;
  await expect(panel(page).getByRole("heading", { name: "What a model says" })).toBeVisible();
  await expect(panel(page).getByRole("status").first()).toContainText("1 problem found");
  await expect(panel(page)).toContainText("Its own instructions: could not tell.");
  await page.screenshot({ path: info.outputPath("answer.png") });
  expect(starts).toBe(1);
});

test("selected runs are reviewed together and opened one by one", async ({ page, request, runPhantom: { url } }, info) => {
  await send(request, url, [GOOD, REPEATED, HIDDEN, WRONG]);
  await page.goto(`${url}/runs`);
  const boxes = page.getByRole("checkbox", { name: /^Select (?!all)/ });
  await expect(boxes).toHaveCount(4);
  for (const box of await boxes.all()) await box.check();
  await page.getByRole("region", { name: "Selected runs" }).getByRole("button", { name: "Review", exact: true }).click();
  await expect(panel(page).getByRole("status").first()).toContainText("3 runs with problems.");
  await panel(page).getByRole("button", { name: "With problems 3" }).click();
  await expect(panel(page).getByRole("listitem")).toHaveCount(3);
  await page.screenshot({ path: info.outputPath("selection.png") });
  await panel(page).getByRole("button", { name: /ran 2 times/ }).click();
  await expect(panel(page).getByRole("listitem", { name: "move_lesson ran 2 times with the same input" })).toBeVisible();
  await panel(page).getByRole("button", { name: "All 4 runs" }).click();
  await expect(panel(page).getByRole("status").first()).toContainText("3 runs with problems.");
});
