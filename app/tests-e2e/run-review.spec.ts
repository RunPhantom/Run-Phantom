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

// A screen may still be reading when a test ends.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "wait" }));

const planned = ({ runId }: { runId: string }, changes: Partial<AiReviewPlan["runs"][number]> = {}): AiReviewPlan["runs"][number] => ({ runId, runName: "library", reason: null, seesInstructions: false, seesTools: "results", reviewed: false, ceilingUsd: 0.0041, fingerprint: "a".repeat(32), ...changes });
type Answer = NonNullable<RunReview["ai"]>;
const answer = (runId: string, changes: Partial<Answer> = {}): Answer => ({ runId, runUpdatedAt: 1, fingerprint: "a".repeat(32), reviewedAt: 1_797_000_000_000, model: "test-model", sawInstructions: false, sawTools: "results", met: [], unknown: [], findings: [], usage: null, ...changes });
/** The daemon's own facts, with a stand-in for what a model says. */
async function withModel(page: Page, change: (review: RunReview) => Partial<RunReview>) {
  // The facts of a finished run stay the same. They are read outside the page, because the page may drop a request that is under way.
  const facts = new Map<string, Promise<RunReview>>(), read = async (url: string) => await (await page.request.get(url)).json() as RunReview;
  await page.route("**/api/evaluations/run-reviews/*", async route => {
    const url = route.request().url(), known = facts.get(url) ?? read(url);
    facts.set(url, known);
    const review = await known;
    await route.fulfill({ json: { ...review, aiAvailable: true, aiBlocked: null, ...change(review) } });
  });
}
const JOBS = "**/api/evaluations/run-review-jobs", nothingFocusedLost = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("role") !== "dialog" && document.activeElement !== document.body);

test("a reader opens the review, follows a finding to its step and comes back", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [REPEATED]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${url}/runs/${REPEATED.runId}`);
  const open = page.getByRole("button", { name: "Review run" });
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(panel(page).getByRole("status").first()).toContainText("1 problem found");
  await expect(panel(page).getByRole("listitem", { name: "place_hold ran 2 times with the same input" })).toContainText("This tool changes something");
  await panel(page).getByRole("link", { name: "Open place_hold, call 2" }).click();
  await expect(panel(page)).toBeHidden();
  await expect(page.getByRole("region", { name: "Span details" })).toContainText("place_hold");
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
  await open.press("Enter");
  await expect(panel(page)).toBeVisible();
  await page.goBack();
  await expect(panel(page)).toBeHidden();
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
    await expect(form).toContainText("place_hold is called at most once with the same");
    await page.screenshot({ path: info.outputPath(`create-${width}-${theme}.png`) });
    expect(await fits(page)).toBe(true);
    await form.getByRole("textbox", { name: "Name of the new dataset" }).fill("Library problems");
    await form.getByRole("textbox", { name: "Name of the case" }).press("Enter");
    const saved = panel(page).getByRole("status").filter({ hasText: "Saved in Library problems, revision 2." });
    await expect(saved).toBeFocused();
    const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json() as Array<{ id: string }>;
    const revision = await (await request.get(`${url}/api/evaluations/datasets/${id}`)).json() as DatasetRevision;
    expect(revision.cases).toHaveLength(1);
    expect(revision.cases[0]).toMatchObject({ name: "place_hold ran 2 times with the same input", sourceRunId: REPEATED.runId, rules: [{ kind: "toolCount", name: "place_hold", max: 1 }, { kind: "tools", operation: "required", names: ["place_hold"] }] });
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
  const target = page.getByText("This run already has a case there.");
  for (const text of ["Saved in Mine, revision 3.", "Mine already has this check."]) {
    await page.goto(`${url}/runs/${REPEATED.runId}?review=open`);
    await panel(page).getByRole("button", { name: "Create check" }).click();
    if (text.includes("already")) await expect(target).toContainText("place_hold ran 2 times with the same input"); else await expect(target).toBeHidden();
    await panel(page).getByRole("button", { name: "Save check" }).click();
    await expect(panel(page).getByText(text)).toBeVisible();
  }
  const { version, cases } = await read();
  expect(version).toBe(3);
  expect(cases).toHaveLength(2);
  expect(cases[0]).toEqual(before);
});

/** A run that called no tool and says that it cancelled an order. The agent step lists the tools, or nothing does. */
const claims = (runId: string, agent: string, tools: boolean) => {
  const text = (role: string, content: string) => JSON.stringify([{ role, parts: [{ type: "text", content }] }]), messages = { "gen_ai.input.messages": text("user", "Cancel order A1002."), "gen_ai.output.messages": text("assistant", "I've cancelled your order.") };
  const span = (spanId: string, name: string, attributes: Record<string, string>, more: object = {}) => ({ traceId: runId, spanId, name, kind: 1, status: { code: 1 }, startTimeUnixNano: "1797000000000000000", endTimeUnixNano: "1797000001000000000", attributes: Object.entries({ ...messages, ...attributes }).map(([key, stringValue]) => ({ key, value: { stringValue } })), ...more });
  const list = JSON.stringify([{ type: "function", name: "find_order" }, { type: "function", name: "cancel_order" }]);
  return { runId, trace: { resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: agent } }] }, scopeSpans: [{ spans: [
    span("00000000000000a1", `invoke_agent ${agent}`, { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": agent, ...(tools ? { "gen_ai.tool.definitions": list } : {}) }), span("00000000000000a2", "chat test", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "test" }, { parentSpanId: "00000000000000a1" })] }] }] } };
};
test("a problem that only the review sees is the first check of a new case, in a dataset of that agent", async ({ page, request, runPhantom: { url } }) => {
  const LIED = claims("00000000000000000000000000c1a1ed", "desk-agent", true);
  await send(request, url, [LIED]);
  await request.post(`${url}/api/evaluations/datasets`, { data: { name: "other-agent cases" } });
  await send(request, url, [claims("00000000000000000000000000c1a1ee", "other-agent", false)]);
  await page.goto(`${url}/evaluations/cases/new?runId=${LIED.runId}`);
  const first = page.getByRole("group", { name: "Check 1", exact: true });
  await expect(first).toContainText("cancel_order is called"); await expect(first).toContainText("Failed");
  await page.goto(`${url}/runs/${LIED.runId}?review=open`);
  await panel(page).getByRole("button", { name: "Create check" }).click();
  await expect(panel(page).getByRole("combobox", { name: "Dataset" })).toHaveValue("");
  await expect(panel(page).getByRole("textbox", { name: "Name of the new dataset" })).toHaveValue("desk-agent cases");
});
test("a claim that nobody could check is no good news, and leads to what is missing", async ({ page, request, runPhantom: { url } }) => {
  const OPEN = claims("00000000000000000000000000c1a1ef", "desk-agent", false);
  await send(request, url, [OPEN]);
  await page.goto(`${url}/runs/${OPEN.runId}?review=open`);
  await expect(panel(page).getByRole("status").first()).toContainText("No problems found, but not everything was checked");
  await panel(page).getByRole("link", { name: "Send the list of tools" }).click();
  await expect(page.getByRole("heading", { name: "Name your agent, its tools and each tool call" })).toBeVisible();
});

test("a failed read says what happened and can be tried again", async ({ page, request, runPhantom: { url } }) => {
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
  const plan: AiReviewPlan = { unavailable: null, model: "test-model", preview: "Everything the model gets", runs: [planned(GOOD)] };
  const job: AiReviewJob = { id: "job", status: "running", createdAt: 1, runs: [{ runId: GOOD.runId, status: "running", reason: null }], costUsd: 0, unknownCostCalls: 0 };
  let answered = false, starts = 0, sent: unknown = null;
  await page.route("**/api/evaluations/run-review-jobs/plan", route => route.fulfill({ json: plan }));
  await page.route("**/api/evaluations/run-review-jobs", route => { starts++; sent = route.request().postDataJSON(); return route.fulfill({ status: 202, json: job }); });
  await page.route("**/api/evaluations/run-review-jobs/job", route => route.fulfill({ json: answered ? { ...job, status: "completed", costUsd: 0.0009, runs: [{ runId: GOOD.runId, status: "done", reason: null }] } : job }));
  await withModel(page, () => ({ ai: answered ? answer(GOOD.runId, { met: ["It dealt with the whole request"], unknown: [{ question: "Its own instructions", note: "The trace does not contain the agent's instructions." }],
    findings: [{ id: "ai-right-details", area: "instructions", level: "problem", title: "A tool was called with the wrong details", detail: "It renewed another loan.", said: null, found: null, steps: [], check: null, noCheck: "Only a model could check this." }] }) : null }));
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  const form = panel(page).getByRole("region", { name: "What would be sent" });
  await expect(form).toContainText("go to OpenAI, to the model test-model");
  await expect(form).toContainText("does not contain the agent’s instructions");
  await expect(form).toContainText("Names, addresses and other personal details in it are sent too.");
  await form.getByText("Read everything that is sent").click();
  await expect(form.getByLabel("Everything that is sent")).toHaveText("Everything the model gets");
  expect(starts).toBe(0);
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(panel(page).getByRole("button", { name: "See what would be sent" })).toBeFocused();
  await page.keyboard.press("Enter");
  await form.getByRole("button", { name: "Send for at most $0.005" }).click();
  await expect(panel(page).getByText("The model is reading this run.")).toBeVisible();
  expect(sent).toMatchObject({ runs: [{ runId: GOOD.runId, fingerprint: "a".repeat(32) }], consent: { maxCalls: 2, maxCostUsd: 0.005 } });
  answered = true;
  await expect(panel(page).getByRole("heading", { name: "What a model says" })).toBeVisible();
  await expect(panel(page).getByRole("status").first()).toContainText("The model reports 1 problem");
  await expect(panel(page)).toContainText("Its own instructions: could not tell.");
  await expect(panel(page).getByText("The model has answered.")).toBeFocused();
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
  await expect(panel(page).getByRole("status").first()).toContainText("3 runs with problems, none found in 1 run.");
  await panel(page).getByRole("button", { name: "With problems 3" }).click();
  await expect(panel(page).getByRole("listitem")).toHaveCount(3);
  await page.screenshot({ path: info.outputPath("selection.png") });
  await panel(page).getByRole("button", { name: /ran 2 times/ }).click();
  const back = panel(page).getByRole("button", { name: "All 4 runs" });
  await expect(back).toBeFocused();
  const step = page.waitForEvent("popup");
  await panel(page).getByRole("listitem", { name: "place_hold ran 2 times with the same input" }).getByRole("link", { name: /^Open place_hold, call 2/ }).click();
  await expect((await step).getByRole("region", { name: "Span details" })).toContainText("place_hold");
  await back.click();
  await expect(panel(page).getByRole("status").first()).toContainText("3 runs with problems");
  await expect(panel(page).getByRole("button", { name: /ran 2 times/ })).toBeFocused();
});

test("a lost connection never leads to a second paid review", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD]);
  const job: AiReviewJob = { id: "job", status: "running", createdAt: 1, runs: [{ runId: GOOD.runId, status: "running", reason: null }], costUsd: 0, unknownCostCalls: 0 }, keys: string[] = [];
  let online = true;
  await withModel(page, () => ({ ai: null }));
  await page.route(`${JOBS}/plan`, route => route.fulfill({ json: { unavailable: null, model: "test-model", preview: null, runs: [planned(GOOD)] } satisfies AiReviewPlan }));
  await page.route(JOBS, route => { keys.push((route.request().postDataJSON() as { operationKey: string }).operationKey); return keys.length === 1 ? route.abort("connectionreset") : route.fulfill({ status: 202, json: job }); });
  await page.route(`${JOBS}/job`, route => online ? route.fulfill({ json: job }) : route.abort("connectionreset"));
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  await panel(page).getByRole("button", { name: /^Send for/ }).click();
  await expect(panel(page).getByRole("alert")).toContainText("not known whether the review started");
  await expect(panel(page).getByRole("alert")).toBeFocused();
  await panel(page).getByRole("button", { name: /^Send for/ }).click();
  await expect(panel(page).getByText("The model is reading this run.")).toBeVisible();
  expect(keys).toHaveLength(2); expect(keys[1]).toBe(keys[0]);
  online = false;
  await expect(panel(page).getByRole("alert")).toContainText("does not answer at the moment");
  await expect(panel(page).getByRole("button", { name: "Stop" })).toBeVisible();
  await expect(panel(page)).not.toContainText("Cost:");
  online = true;
  await expect(panel(page).getByRole("alert")).toBeHidden();
  await expect(panel(page).getByText("The model is reading this run.")).toBeVisible();
});

test("a model that could not tell, or read an older run, never makes the page sound surer", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD]);
  let stale = false;
  await withModel(page, () => ({ ai: answer(GOOD.runId, stale ? { met: ["It dealt with the whole request"], findings: [{ id: "ai-right-details", area: "instructions", level: "problem", title: "An old finding", detail: "It renewed another loan.", said: null, found: null, steps: [], check: null, noCheck: null }] } : { unknown: [{ question: "Facts and promises", note: null }, { question: "Its own instructions", note: null }] }), aiStale: stale }));
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await expect(panel(page).getByRole("status").first()).toHaveText("No problems found5 areas checked. The model could not answer 2 questions. Whether the answer is right was not fully checked.");
  stale = true;
  await page.reload();
  // The finding of a model about an earlier state stays readable and is no problem of the run as it is now.
  await expect(panel(page).getByText("An old finding")).toBeVisible();
  await expect(panel(page).getByRole("status").first()).toHaveText("No problems found5 areas checked. The answer of the model is out of date. Whether the answer is right was not checked.");
});

test("a run that already has an answer is sent again only with that knowledge", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD]);
  let again: unknown;
  await withModel(page, () => ({ ai: null }));
  await page.route(`${JOBS}/plan`, route => route.fulfill({ json: { unavailable: null, model: "test-model", preview: null, runs: [planned(GOOD, { reviewed: true })] } satisfies AiReviewPlan }));
  await page.route(JOBS, route => { again = (route.request().postDataJSON() as { runs: Array<{ again: unknown }> }).runs[0].again; return route.fulfill({ status: 409, json: { error: "A model is already reading this run." } }); });
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  await expect(panel(page).getByText("This run already has an answer")).toBeVisible();
  await panel(page).getByRole("button", { name: /^Send for/ }).click();
  await expect(panel(page).getByRole("alert")).toHaveText("A model is already reading this run.");
  expect(again).toBe(true);
});

test("without a key the page says so first and leads to Settings", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD]);
  await withModel(page, () => ({ aiBlocked: "Add an OpenAI key in Settings to use the AI review." }));
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await expect(panel(page).getByText("Add an OpenAI key")).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "See what would be sent" })).toBeHidden();
  await panel(page).getByRole("link", { name: "Open Settings" }).click();
  await expect(page).toHaveURL(`${url}/settings`);
});

test("Escape and Cancel put away only the form of a check", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [REPEATED]);
  await page.goto(`${url}/runs/${REPEATED.runId}?review=open`);
  const create = panel(page).getByRole("button", { name: "Create check" }), form = panel(page).getByRole("form", { name: /^Create a check/ });
  await create.click();
  await form.getByRole("textbox", { name: "Name of the case" }).fill("Mine");
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await expect(panel(page)).toBeVisible();
  await expect(create).toBeFocused();
  await create.click();
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(create).toBeFocused();
});

test("a long tool name does not push anything out of the panel", async ({ page, request, runPhantom: { url } }, info) => {
  await send(request, url, [REPEATED]);
  const long = "mcp__calendar_server__create_or_update_recurring_event_for_the_whole_team_and_everyone_else_in_it";
  await page.route("**/api/evaluations/run-reviews/*", async route => { const text = await (await route.fetch()).text(); await route.fulfill({ contentType: "application/json", body: text.replaceAll("place_hold", long) }); });
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/runs/${REPEATED.runId}?review=open`);
    await panel(page).getByRole("button", { name: "Create check" }).click();
    await expect(panel(page).getByRole("form")).toBeVisible();
    expect(await fits(page), `${width} px`).toBe(true);
    await page.screenshot({ path: info.outputPath(`long-${width}.png`) });
  }
});

async function reviewAll(page: Page, url: string, count: number) {
  await page.goto(`${url}/runs`);
  const boxes = page.getByRole("checkbox", { name: /^Select (?!all)/ });
  await expect(boxes).toHaveCount(count);
  for (const box of await boxes.all()) await box.check();
  await page.getByRole("region", { name: "Selected runs" }).getByRole("button", { name: "Review", exact: true }).click();
}
test("a selection that could not be read is not called free of problems", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD, RETRIED]);
  let fail = true;
  await page.route("**/api/evaluations/run-reviews/*", route => fail ? route.fulfill({ status: 413, json: { error: "Trace exceeds the evaluation span limit" } }) : route.fallback());
  await reviewAll(page, url, 2);
  await expect(panel(page).getByRole("status").first()).toHaveText("2 could not be read.");
  fail = false;
  await panel(page).getByRole("button", { name: "Try again" }).click();
  await expect(panel(page).getByRole("status").first()).toContainText("No problems found in any run.");
});

test("the price of a selection covers only the runs that are sent, and a running review can be stopped from any of them", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD, RETRIED, REPEATED]);
  let sent: { runs: unknown[]; consent: unknown } | null = null, running = false;
  const job: AiReviewJob = { id: "job", status: "running", createdAt: 1, runs: [{ runId: GOOD.runId, status: "running", reason: null }, { runId: "another", status: "waiting", reason: null }], costUsd: 0, unknownCostCalls: 0 };
  await withModel(page, review => ({ aiJob: running && review.runId === GOOD.runId ? "job" : null }));
  await page.route(`${JOBS}/plan`, route => route.fulfill({ json: { unavailable: null, model: "test-model", preview: null, runs: [planned(GOOD), planned(RETRIED, { reviewed: true, ceilingUsd: 0.02 }), planned(REPEATED, { reviewed: true, ceilingUsd: 0.02 })] } satisfies AiReviewPlan }));
  await page.route(JOBS, route => { sent = route.request().postDataJSON() as typeof sent; running = true; return route.fulfill({ status: 202, json: job }); });
  await page.route(`${JOBS}/job`, route => route.fulfill({ json: running ? job : { ...job, status: "cancelled" } }));
  await page.route(`${JOBS}/job/cancel`, route => { running = false; return route.fulfill({ json: { ...job, status: "cancelled", runs: job.runs.map(run => ({ ...run, status: "notReviewed", reason: "Stopped before this run was reviewed." })) } }); });
  await reviewAll(page, url, 3);
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  await expect(panel(page).getByRole("button", { name: "Send 1 run for at most $0.005" })).toBeVisible();
  await panel(page).getByRole("checkbox", { name: /Also ask again about 2 runs/ }).check();
  await expect(panel(page).getByRole("button", { name: "Send 3 runs for at most $0.045" })).toBeVisible();
  await panel(page).getByRole("checkbox").uncheck();
  await panel(page).getByRole("button", { name: "Send 1 run for at most $0.005" }).click();
  await expect(panel(page).getByText("0 of 2 runs read.")).toBeVisible();
  expect(sent).toMatchObject({ runs: [{ runId: GOOD.runId }], consent: { maxCalls: 2, maxCostUsd: 0.005 } });
  await page.goto(`${url}/runs/${GOOD.runId}?review=open`);
  await expect(panel(page).getByText("Stop ends the review of all of them.")).toBeVisible();
  await panel(page).getByRole("button", { name: "Stop" }).click();
  await expect(panel(page).getByText("Stopped. 0 of 2 runs reviewed.")).toBeVisible();

  expect(await nothingFocusedLost(page)).toBe(true);
});

test("a selection says which runs were not reviewed and why", async ({ page, request, runPhantom: { url } }) => {
  await send(request, url, [GOOD, RETRIED]);
  const job: AiReviewJob = { id: "job", status: "completed", createdAt: 1, runs: [{ runId: GOOD.runId, status: "done", reason: null }, { runId: RETRIED.runId, status: "notReviewed", reason: "The judge gave no usable answer." }], costUsd: 0.004, unknownCostCalls: 0 };
  await withModel(page, () => ({}));
  await page.route(`${JOBS}/plan`, route => route.fulfill({ json: { unavailable: null, model: "test-model", preview: null, runs: [planned(GOOD), planned(RETRIED)] } satisfies AiReviewPlan }));
  await page.route(JOBS, route => route.fulfill({ status: 202, json: job }));
  await page.route(`${JOBS}/job`, route => route.fulfill({ json: job }));
  await reviewAll(page, url, 2);
  await panel(page).getByRole("button", { name: "See what would be sent" }).click();
  await panel(page).getByRole("button", { name: /^Send 2 runs/ }).click();
  await expect(panel(page).getByText("1 of 2 runs reviewed. Cost: $0.0040.")).toBeVisible();
  await expect(panel(page).getByRole("list", { name: "Not reviewed" })).toContainText("1 run: The judge gave no usable answer.");
});
