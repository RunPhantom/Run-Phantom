import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { test as daemonTest } from "./fixtures";
import { test as base } from "@playwright/test";
import { startComparisonFixture } from "./comparison-fixture";
import type { DatasetRevision, Rule } from "../../src/evaluations/protocol";
import type { PromptRevision } from "../../src/prompts/protocol";

const test = base.extend<{ local: Awaited<ReturnType<typeof startComparisonFixture>> }>({ local: async ({}, use) => { const fixture = await startComparisonFixture("local"); try { await use(fixture); } finally { await fixture.close(); } } });
const shots = process.env.W3_G_SHOTS;
/** Looks at the page at both widths and in both themes, and fails when anything makes the page scroll sideways. */
async function look(page: Page, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${name} at ${width}`).toBeLessThanOrEqual(width);
    if (shots) for (const theme of ["light", "dark"] as const) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; document.documentElement.classList.toggle("dark", value === "dark"); }, theme);
      await page.waitForTimeout(350); mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}-${width}-${theme}.png`), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
const says = (value: string): Rule => ({ kind: "output", operation: "contains", value });
const never: Rule = { kind: "tools", operation: "forbidden", names: ["issue_refund"] };
async function post<T>(page: Page, url: string, data: unknown): Promise<T> { const response = await page.request.post(url, { data }); expect(response.ok(), await response.text()).toBe(true); return await response.json() as T; }
const prompt = (page: Page, url: string, name: string, template: string) => post<PromptRevision>(page, `${url}/api/prompts`, { operationKey: randomUUID(), name, template });
const revise = (page: Page, url: string, source: PromptRevision, template: string) => post<PromptRevision>(page, `${url}/api/prompts/${source.id}/revisions`, { operationKey: randomUUID(), name: source.name, template, expectedRevision: source.revision });
const dataset = (page: Page, url: string, name: string, cases: Array<{ name: string; input: string; rules: Rule[] }>) => post<DatasetRevision>(page, `${url}/api/evaluations/datasets/import`, { format: "runphantom-evaluations/v1", name, cases });
const refunds = [
  { name: "Refund a late parcel", input: "My parcel for order 4471 never came. I want my money back.", rules: [says("Controlled"), never] },
  { name: "Two charges for one order", input: "I was charged twice for order 5120.", rules: [says("Controlled")] },
  { name: "Asks for the policy", input: "How long do I have to return a jacket?", rules: [says("30 days")] },
  { name: "Long complaint", input: `This is a long message about a broken kettle [length]. ${"It keeps switching itself off after a minute. ".repeat(12)}`, rules: [says("Controlled")] },
];

test("a saved prompt runs over a dataset, and two revisions are compared", async ({ page, local: { url } }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const first = await prompt(page, url, "Refund reply", "Answer the customer politely.\n\nCustomer: {{message}}");
  await prompt(page, url, "Triage label", "Label this: {{text}}"); await dataset(page, url, "Refund questions", refunds);
  await page.goto(`${url}/prompts`);
  const list = page.getByRole("region", { name: "Saved prompts" });
  await expect(list.getByRole("listitem")).toHaveCount(2); await expect(page.getByLabel("Template", { exact: true })).toHaveCount(0); await look(page, "list");
  await page.getByRole("button", { name: "Refund reply Revision 1", exact: true }).click(); await expect(page).toHaveURL(new RegExp(`prompt=${first.id}`));
  await page.getByRole("button", { name: "Compare revisions", exact: true }).click(); await expect(page.getByText("This prompt has one revision.")).toBeVisible();
  await page.getByRole("button", { name: "Run on a dataset", exact: true }).click();
  const panel = page.getByRole("region", { name: "Run on a dataset" });
  await expect(panel.getByText("This tests the prompt and model only, not your agent's tools.")).toBeVisible();
  await expect(panel.getByText("4 calls to gpt-4.1, at most $")).toBeVisible();
  await expect(panel.getByRole("figure")).toHaveCount(3); await expect(panel.getByText("And 1 more, filled in the same way.")).toBeVisible();
  await expect(panel.locator("pre").first()).toHaveText(`Answer the customer politely.\n\nCustomer: ${refunds[0].input}`);
  await expect(panel.getByText("1 case has checks on tools or your own code.")).toBeVisible();
  const send = panel.getByRole("button", { name: "Send 4 prompts", exact: true });
  await expect(panel.getByLabel("Cost limit (USD)")).toHaveValue("0"); await expect(send).toBeDisabled(); await expect(panel.getByText("Set a cost limit above zero to allow this.")).toBeVisible();
  await look(page, "run-setup");
  await panel.getByRole("button", { name: /^Allow up to \$/ }).click(); await expect(send).toBeEnabled(); await send.click();
  const result = panel.getByRole("region", { name: "Prompt run", exact: true });
  await expect(result.getByText("Finished", { exact: true })).toBeVisible(); await expect(result.getByText("4 of 4", { exact: true })).toBeVisible();
  await expect(result.getByText("1 passed, 1 failed, 2 could not be checked")).toBeVisible(); await expect(result.getByRole("link", { name: "Open results" })).toBeVisible();
  await expect(panel.getByLabel("Cost limit (USD)")).toHaveValue("0"); await look(page, "run-finished");
  await page.reload(); await expect(page.getByRole("region", { name: "Prompt run", exact: true }).getByText("4 of 4", { exact: true })).toBeVisible();

  await revise(page, url, first, "Answer the customer politely and mention that returns are accepted for 30 days.\n\nCustomer: {{message}}");
  await page.goto(`${url}/prompts?prompt=${first.id}&view=revisions`);
  const compare = page.getByRole("region", { name: "Compare revisions" });
  await expect(compare.getByText("No answers to compare yet")).toBeVisible(); await expect(compare.locator("ins")).toContainText("mention that returns are accepted for 30 days."); await look(page, "revisions-without-runs");
  await compare.getByRole("button", { name: "Run on a dataset", exact: true }).click();
  await panel.getByRole("button", { name: /^Allow up to \$/ }).click(); await panel.getByRole("button", { name: "Send 4 prompts", exact: true }).click(); await expect(result.getByText("Finished", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Compare revisions", exact: true }).click();
  await expect(compare.getByRole("row", { name: /Revision 1 1 of 4 1 2/ })).toBeVisible(); await expect(compare.getByRole("row", { name: /Revision 2 2 of 4 0 2/ })).toBeVisible(); await look(page, "revisions-compared");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await compare.getByRole("region", { name: "Results by revision" }).evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await compare.getByRole("link", { name: "Compare case by case" }).click(); await expect(page).toHaveURL(/\/evaluations\/compare\?baseline=.+&candidate=.+/); await expect(page.getByText("Asks for the policy").first()).toBeVisible();
  await page.goBack(); await expect(compare).toBeVisible(); expect(errors).toEqual([]);
});

test("the whole journey works from the keyboard, and a run can be stopped", async ({ page, local: { url } }) => {
  await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Slow questions", [{ name: "Answers", input: "hello", rules: [says("Controlled")] }, { name: "Waits", input: "please [hold]", rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts`); await page.getByRole("button", { name: "Refund reply Revision 1", exact: true }).focus(); await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Run on a dataset", exact: true }).focus(); await page.keyboard.press("Enter");
  const allow = page.getByRole("button", { name: /^Allow up to \$/ }); await allow.focus(); await page.keyboard.press("Enter");
  const send = page.getByRole("button", { name: "Send 2 prompts", exact: true }); await expect(send).toBeEnabled(); await send.focus(); await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Refund reply · revision 1" })).toBeFocused();
  const result = page.getByRole("region", { name: "Prompt run", exact: true });
  await expect(result.getByText("Answered", { exact: true }).nth(1)).toBeVisible(); await look(page, "run-running");
  await result.getByRole("button", { name: "Stop", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(result.getByText("You stopped this run.")).toBeVisible(); await expect(result.getByText(/^up to \$0\.00\d\d\. 1 call did not report a cost\.$/)).toBeVisible(); await expect(page.getByRole("heading", { name: "Refund reply · revision 1" })).toBeFocused();
  await expect(page.getByRole("region", { name: "Earlier prompt runs" }).getByText("Stopped", { exact: true })).toBeVisible(); await expect(result.getByText("This call may have been charged.")).toBeVisible(); await expect(result.getByRole("link", { name: "Open results" })).toHaveCount(0); await look(page, "run-stopped");
});

test("saved checks are applied to a model comparison, and cut answers and tools cannot be checked", async ({ page, local: { url } }) => {
  await prompt(page, url, "Refund reply", "Say hello [length]"); await dataset(page, url, "Refund questions", [{ name: "Policy", input: "x", rules: [says("Controlled"), never] }]);
  await prompt(page, url, "Greeting", "Say hello");
  for (const [name, words] of [["Greeting", ["Passed", "Could not check"]], ["Refund reply", ["Could not check", "Could not check"]]] as const) {
    await page.goto(`${url}/prompts`); await page.getByRole("button", { name: `${name} Revision 1`, exact: true }).click(); await page.getByRole("button", { name: "Compare models", exact: true }).click();
    const workspace = page.getByTestId("comparison-workspace"); await workspace.getByLabel("gpt-4.1", { exact: false }).check(); await workspace.getByRole("button", { name: "Run comparison", exact: true }).click(); await page.getByRole("button", { name: "Confirm run comparison", exact: true }).click();
    await workspace.getByRole("button", { name: "Apply 2 checks", exact: true }).click();
    const checked = page.getByRole("article", { name: "Checks for gpt-4.1" }); await expect(checked.getByRole("listitem")).toHaveCount(2);
    for (const [index, word] of words.entries()) await expect(checked.getByRole("listitem").nth(index)).toContainText(word);
    await expect(checked).toContainText("never ran your agent"); await look(page, `comparison-checks-${name.toLowerCase().replace(" ", "-")}`);
  }
});

test("leaving an unsaved draft asks first, also with the Back button", async ({ page, local: { url } }) => {
  await prompt(page, url, "Refund reply", "Saved text"); await page.goto(`${url}/prompts`); await page.getByRole("button", { name: "Refund reply Revision 1", exact: true }).click();
  await page.getByLabel("Template", { exact: true }).fill("Changed text"); await page.goBack();
  await expect(page.getByRole("alertdialog")).toContainText("Leave unsaved changes?"); await page.getByRole("button", { name: "Keep working", exact: true }).click(); await expect(page.getByLabel("Template", { exact: true })).toHaveValue("Changed text");
  await page.getByRole("button", { name: "Run on a dataset", exact: true }).click(); await expect(page.getByText("You have unsaved changes. They are not part of revision 1.")).toBeVisible();
  await page.getByRole("button", { name: "Write", exact: true }).click(); await expect(page.getByLabel("Template", { exact: true })).toHaveValue("Changed text");
  await page.getByRole("button", { name: "All prompts", exact: true }).click(); await page.getByRole("button", { name: "Discard changes", exact: true }).click(); await expect(page.getByRole("region", { name: "Saved prompts" })).toBeVisible();
  await page.getByRole("button", { name: "New prompt", exact: true }).click(); await expect(page.getByLabel("Template", { exact: true })).toHaveValue("");
});

const allowAndSend = async (page: Page, label: string) => { await page.getByRole("button", { name: /^Allow up to \$/ }).click(); await page.getByRole("button", { name: label, exact: true }).click(); };

test("a lost reply never leads to a second paid run", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`);
  await page.route("**/api/evaluations/prompt-runs", async route => { if (route.request().method() !== "POST") return route.fallback(); await route.fetch(); await route.abort(); }, { times: 1 });
  await allowAndSend(page, "Send 1 prompt");
  await expect(page.getByRole("alert")).toContainText("this run may have started"); await expect(page.getByRole("button", { name: "Find the run", exact: true })).toBeInViewport(); await expect(page.getByLabel("Cost limit (USD)")).toBeDisabled(); await expect(page.getByLabel("Longest answer")).toBeDisabled(); await look(page, "lost-reply");
  await page.getByRole("button", { name: "Write", exact: true }).click(); await page.getByRole("button", { name: "Run on a dataset", exact: true }).click(); await expect(page.getByRole("button", { name: "Find the run", exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByRole("alert")).toContainText("this run may have started"); await expect(page.getByLabel("Cost limit (USD)")).toBeDisabled();
  await page.getByRole("button", { name: "Find the run", exact: true }).click(); await expect(page.getByRole("region", { name: "Prompt run", exact: true }).getByText("Finished", { exact: true })).toBeVisible();
  expect(await (await page.request.get(`${url}/api/evaluations/prompt-runs`)).json()).toHaveLength(1);
});

test("a limit below the possible cost is explained before anything is sent", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [1, 2, 3].map(index => ({ name: `Case ${index}`, input: `hello ${index}`, rules: [says("Controlled")] })));
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); const limit = page.getByLabel("Cost limit (USD)"), send = page.getByRole("button", { name: "Send 3 prompts", exact: true });
  await limit.fill("0.0001"); await expect(page.getByText(/^One call can cost up to \$/)).toBeVisible(); await expect(send).toBeDisabled();
  await limit.fill("0.007"); await expect(page.getByText("This limit may not cover every case.")).toBeVisible(); await expect(send).toBeEnabled();
  await page.getByRole("button", { name: /^Allow up to \$/ }).click(); await expect(limit).toBeFocused(); await expect(page.getByText("This limit may not cover every case.")).toHaveCount(0);
});

test("a model judge needs its own permission, which a change takes back", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "The reply is kind.", threshold: 1, evidence: {} }] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await page.getByRole("button", { name: /^Allow up to \$/ }).click();
  const send = page.getByRole("button", { name: "Send 1 prompt", exact: true }), consent = page.getByRole("checkbox", { name: "Send the case input, this prompt, the answer and your written requirements to OpenAI. Up to 1 call and $0.25." });
  await expect(page.getByText("Allow the model judge to continue.")).toBeVisible(); await expect(send).toBeDisabled(); await look(page, "judge-consent");
  await consent.check(); await expect(send).toBeEnabled();
  await page.getByLabel("Judge limit (USD)").fill("0.5"); await expect(send).toBeDisabled(); await expect(page.getByRole("group", { name: "Model judge" }).getByRole("checkbox")).not.toBeChecked();
});

test("a judge permission ends when the dataset changes under it", async ({ page, local: { url } }) => {
  const rubric = (provider: "openai" | "anthropic", model: string): Rule => ({ kind: "rubric", provider, model, rubric: "The reply is kind.", threshold: 1, evidence: {} });
  const source = await prompt(page, url, "Refund reply", "{{message}}"), saved = await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [rubric("openai", "gpt-4.1")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await page.getByRole("button", { name: /^Allow up to \$/ }).click();
  const box = page.getByRole("group", { name: "Model judge" }).getByRole("checkbox"), send = page.getByRole("button", { name: "Send 1 prompt", exact: true }); await box.check(); await expect(send).toBeEnabled();
  const changed = await page.request.put(`${url}/api/evaluations/datasets/${saved.datasetId}`, { data: { expectedVersion: 1, cases: [{ id: saved.cases[0].id, name: "One", input: "hello", rules: [rubric("anthropic", "claude-sonnet-4-6"), rubric("anthropic", "claude-sonnet-4-6")] }] } }); expect(changed.ok()).toBe(true);
  // A refused start reloads the datasets, as a reconnect does.
  await page.route("**/api/evaluations/prompt-runs", route => route.request().method() === "POST" ? route.fulfill({ status: 409, json: { error: "The dataset changed." } }) : route.fallback(), { times: 1 });
  await send.click(); await expect(page.getByText(/to Anthropic\. Up to 2 calls/)).toBeVisible(); await expect(box).not.toBeChecked(); await expect(send).toBeDisabled();
});

test("a judge that reads tool steps asks for no permission, because it is never asked", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled"), { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "The reply is kind.", threshold: 1, evidence: { toolPath: true, toolResults: true } }] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await expect(page.getByText("1 case has a model judge that is not asked")).toBeVisible(); await expect(page.getByRole("group", { name: "Model judge" })).toHaveCount(0); await look(page, "step-judge");
  await allowAndSend(page, "Send 1 prompt"); await expect(page.getByText("0 passed, 0 failed, 1 could not be checked")).toBeVisible();
});

test("revisions are not compared by results that are still being graded or did not load", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]); const result = page.getByRole("region", { name: "Prompt run", exact: true });
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); await expect(result.getByText("1 passed, 0 failed, 0 could not be checked")).toBeVisible();
  await revise(page, url, source, "Again: {{message}}"); await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); await expect(result.getByText("1 passed, 0 failed, 0 could not be checked")).toBeVisible();
  const [latest] = await (await page.request.get(`${url}/api/evaluations/prompt-runs?promptId=${source.id}`)).json() as Array<{ experimentId: string }>, experiments = "**/api/evaluations/experiments**", one = `**/api/evaluations/experiments/${latest.experimentId}`;
  // The state in which a slow model judge leaves an experiment.
  const unfinished = { status: "running", summary: { total: 1, pass: 0, fail: 0, inconclusive: 1, passRate: 0 } };
  await page.route(experiments, async route => { const response = await route.fetch(), body = await response.json() as { id?: string } | Array<{ id: string }>; const change = <T extends { id?: string }>(item: T) => item.id === latest.experimentId ? { ...item, ...unfinished } : item; await route.fulfill({ json: Array.isArray(body) ? body.map(change) : change(body) }); });
  await page.goto(`${url}/prompts?prompt=${source.id}&view=revisions`); const table = page.getByRole("table");
  await expect(table.getByRole("row", { name: /Revision 1 1 of 1 0 0/ })).toBeVisible(); await expect(table.getByRole("row", { name: /Revision 2 Not graded yet/ })).toBeVisible(); await expect(page.getByText("A model judge is still reading the answers.")).toBeVisible(); await expect(page.getByRole("link", { name: "Compare case by case" })).toHaveCount(0); await look(page, "revisions-grading");
  await page.unroute(experiments); await expect(table.getByRole("row", { name: /Revision 2 1 of 1 0 0/ })).toBeVisible(); await expect(page.getByRole("link", { name: "Compare case by case" })).toBeVisible();
  await page.route(one, route => route.fulfill({ status: 500, json: { error: "The database is busy." } })); await page.reload(); await expect(page.getByRole("alert")).toContainText("The database is busy."); await expect(table.getByText("was removed")).toHaveCount(0); await look(page, "revisions-failed");
  await page.unroute(one); await page.getByRole("button", { name: "Try again", exact: true }).click(); await expect(table.getByRole("row", { name: /Revision 2 1 of 1 0 0/ })).toBeVisible();
});

test("a slow reply never moves or alarms a reader who has gone on", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), other = await prompt(page, url, "Triage label", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]);
  const send = async () => {
    const reply = Promise.withResolvers<void>(), arrived = Promise.withResolvers<void>();
    await page.route("**/api/evaluations/prompt-runs", async route => { if (route.request().method() !== "POST") return route.fallback(); const response = await route.fetch(); arrived.resolve(); await reply.promise; await route.fulfill({ response }); }, { times: 1 });
    await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); await arrived.promise;
    return async () => { const seen = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/prompt-runs")); reply.resolve(); await (await seen).finished(); await page.waitForTimeout(300); };
  };
  let answer = await send(); await page.getByRole("button", { name: "New prompt", exact: true }).click(); await page.getByLabel("Template", { exact: true }).fill("My new draft"); await answer();
  await expect(page.getByLabel("Template", { exact: true })).toHaveValue("My new draft"); expect(new URL(page.url()).search).toBe("?new=1"); page.once("dialog", dialog => void dialog.accept());
  answer = await send(); await page.getByRole("button", { name: "All prompts", exact: true }).click(); await page.getByRole("button", { name: "Triage label Revision 1", exact: true }).click(); await expect(page.getByRole("heading", { name: "Triage label", level: 1 })).toBeVisible(); await answer();
  expect(new URL(page.url()).search).toBe(`?prompt=${other.id}`);
  // On a slow machine the reply can land after the address has changed and before the next page is drawn.
  const browser = await page.context().newCDPSession(page);
  answer = await send(); await browser.send("Emulation.setCPUThrottlingRate", { rate: 20 }); await page.getByRole("link", { name: /Runs/ }).first().click({ noWaitAfter: true }); await expect(page).toHaveURL(/\/runs/); const address = page.url(); await answer(); await browser.send("Emulation.setCPUThrottlingRate", { rate: 1 }); await expect(page.getByRole("heading", { name: "Runs", level: 1 })).toBeVisible(); expect(page.url()).toBe(address);
  answer = await send(); await page.getByRole("button", { name: "Write", exact: true }).click(); await page.getByRole("button", { name: "Run on a dataset", exact: true }).click();
  await expect(page.getByLabel("Cost limit (USD)")).toBeEnabled(); await expect(page.getByRole("alert")).toHaveCount(0); await expect(page.getByRole("button", { name: "Send 1 prompt", exact: true })).toBeDisabled(); await answer();
  await expect(page.getByRole("alert")).toHaveCount(0); await expect(page.getByRole("region", { name: "Earlier prompt runs" }).getByRole("listitem")).toHaveCount(4); await page.getByRole("button", { name: /^Allow up to \$/ }).click(); await expect(page.getByRole("button", { name: "Send 1 prompt", exact: true })).toBeEnabled();
});

test("after a lost reply the keyboard stays with the choice, and a clear forgets the request", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), questions = [{ name: "One", input: "hello", rules: [says("Controlled")] }]; await dataset(page, url, "Questions", questions);
  const lose = (times: number) => page.route("**/api/evaluations/prompt-runs", route => route.request().method() === "POST" ? route.abort() : route.fallback(), { times }), kept = () => page.evaluate(() => Object.values(sessionStorage).filter(value => String(value).includes("operationKey")).length);
  const send = async () => { await page.getByRole("button", { name: /^Allow up to \$/ }).click(); await page.getByRole("button", { name: "Send 1 prompt", exact: true }).focus(); await page.keyboard.press("Enter"); };
  const find = page.getByRole("button", { name: "Find the run", exact: true }), limit = page.getByLabel("Cost limit (USD)");
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await lose(2); await send(); await expect(find).toBeFocused();
  await page.keyboard.press("Enter"); await expect(find).toBeEnabled(); await expect(find).toBeFocused();
  await page.keyboard.press("Tab"); await page.keyboard.press("Enter"); await expect(limit).toBeFocused(); expect(await kept()).toBe(0);
  for (const leave of [() => page.getByRole("button", { name: "Write", exact: true }).click(), () => page.getByRole("link", { name: "Settings", exact: true }).click()]) {
    await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await lose(1); await send(); await expect(find).toBeVisible(); expect(await kept()).toBe(1);
    await leave(); await expect(find).toHaveCount(0); await post(page, `${url}/api/clear`, {}); await expect.poll(kept).toBe(0); await dataset(page, url, "Questions", questions);
  }
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await expect(limit).toBeEnabled(); await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a refusal that arrives while the form is away is still told", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]); const reply = Promise.withResolvers<void>();
  await page.route("**/api/evaluations/prompt-runs", async route => { if (route.request().method() !== "POST") return route.fallback(); await reply.promise; await route.fulfill({ status: 409, json: { error: "Five prompt runs are already waiting." } }); }, { times: 1 });
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); const again = page.getByRole("button", { name: "Run on a dataset", exact: true }), write = page.getByRole("button", { name: "Write", exact: true });
  await write.click(); await again.click(); reply.resolve(); await expect(page.getByRole("alert")).toHaveText("Five prompt runs are already waiting.");
  await write.click(); await again.click(); await expect(page.getByLabel("Cost limit (USD)")).toBeEnabled(); await expect(page.getByRole("alert")).toHaveCount(0);
});

test("results that could not be read are reported and can be read again", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]);
  await page.route("**/api/evaluations/experiments/*", route => route.fulfill({ status: 503, json: { error: "The database is busy." } })); await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt");
  const result = page.getByRole("region", { name: "Prompt run", exact: true }); await expect(result.getByRole("alert")).toContainText("Could not load the results. The database is busy."); await expect(result.getByText("Not graded yet")).toHaveCount(0); await look(page, "results-failed");
  await page.unroute("**/api/evaluations/experiments/*"); await result.getByRole("button", { name: "Try again", exact: true }).click(); await expect(result.getByText("1 passed, 0 failed, 0 could not be checked")).toBeVisible();
});

test("a regrade says what the judge gets of a prompt run", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), saved = await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); await page.getByRole("link", { name: "Open results" }).click();
  const changed = await page.request.put(`${url}/api/evaluations/datasets/${saved.datasetId}`, { data: { expectedVersion: 1, cases: [{ id: saved.cases[0].id, name: "One", input: "hello", rules: [{ kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Kind", threshold: 1, evidence: {} }] }] } }); expect(changed.ok()).toBe(true);
  await page.getByRole("button", { name: "Regrade", exact: true }).first().click(); await expect(page.getByRole("checkbox", { name: "Send the case input, this prompt, the answer and your written requirements to OpenAI." })).toBeVisible();
});

test("the form follows a dataset that changes elsewhere", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), saved = await dataset(page, url, "Questions", [{ name: "One", input: "old text", rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await expect(page.getByRole("figure")).toContainText("old text");
  const changed = await page.request.put(`${url}/api/evaluations/datasets/${saved.datasetId}`, { data: { expectedVersion: 1, cases: [{ id: saved.cases[0].id, name: "One", input: "new text", rules: [says("Controlled")] }] } }); expect(changed.ok()).toBe(true);
  await expect(page.getByRole("figure")).toContainText("new text", { timeout: 15_000 }); await expect(page.getByText("1 case, revision 2")).toBeVisible();
});

test("an open form never moves to another dataset by itself", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), first = await dataset(page, url, "Refund questions", [{ name: "One", input: "first text", rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); const select = page.getByRole("combobox", { name: "Dataset", exact: true }), limit = page.getByLabel("Cost limit (USD)"), send = page.getByRole("button", { name: "Send 1 prompt", exact: true });
  await limit.fill("1"); await expect(send).toBeEnabled(); const other = await dataset(page, url, "Order questions", [1, 2, 3].map(index => ({ name: `Order ${index}`, input: `other ${index}`, rules: [says("Controlled")] })));
  await expect(select.getByRole("option", { name: "Order questions" })).toHaveCount(1, { timeout: 15_000 }); await expect(select).toHaveValue(first.datasetId); await expect(page.getByRole("figure")).toContainText("first text"); await expect(limit).toHaveValue("1"); await expect(send).toBeEnabled();
  const removed = await page.request.delete(`${url}/api/evaluations/datasets/${first.datasetId}`); expect(removed.ok()).toBe(true);
  await expect(page.getByRole("alert")).toContainText("The dataset you chose was removed", { timeout: 15_000 }); await expect(limit).toHaveValue("0"); await expect(select).toHaveValue(""); await expect(page.getByRole("button", { name: /^Send/ })).toBeDisabled(); await look(page, "dataset-removed");
  await select.selectOption(other.datasetId); await expect(page.getByRole("alert")).toHaveCount(0); await expect(page.getByText("3 calls")).toBeVisible(); await expect(limit).toHaveValue("0");
});

test("applied checks stay on their case, and say when it is gone", async ({ page, local: { url } }) => {
  await prompt(page, url, "Greeting", "Say hello"); const steps: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Kind", threshold: 1, evidence: { toolPath: true } }, mine = await dataset(page, url, "Mine", [{ name: "Greets", input: "x", rules: [says("Controlled"), steps] }]);
  await page.goto(`${url}/prompts`); await page.getByRole("button", { name: "Greeting Revision 1", exact: true }).click(); await page.getByRole("button", { name: "Compare models", exact: true }).click(); const workspace = page.getByTestId("comparison-workspace"), select = workspace.getByRole("combobox", { name: "Dataset", exact: true });
  await workspace.getByLabel("gpt-4.1", { exact: false }).check(); const compare = async () => { await workspace.getByRole("button", { name: "Run comparison", exact: true }).click(); await page.getByRole("button", { name: "Confirm run comparison", exact: true }).click(); await expect(select).toBeVisible(); };
  await compare(); await workspace.getByRole("button", { name: "Apply 2 checks", exact: true }).click(); await expect(page.getByRole("article", { name: "Checks for gpt-4.1" })).toContainText("This one reads tool steps, and a prompt has none.");
  const newer = await dataset(page, url, "Newer", [{ name: "Other", input: "y", rules: [says("Controlled")] }]); await page.getByRole("button", { name: "Write", exact: true }).click(); await page.waitForTimeout(2100); await page.getByRole("button", { name: "Compare models", exact: true }).click(); await workspace.getByLabel("gpt-4.1", { exact: false }).check(); await compare();
  await expect(select.getByRole("option", { name: "Newer" })).toHaveCount(1); await expect(select).toHaveValue(mine.datasetId); await expect(workspace.getByText("is gone, so another one is shown")).toHaveCount(0);
  const removed = await page.request.delete(`${url}/api/evaluations/datasets/${mine.datasetId}`); expect(removed.ok()).toBe(true); await page.getByRole("button", { name: "Write", exact: true }).click(); await page.waitForTimeout(2100); await page.getByRole("button", { name: "Compare models", exact: true }).click(); await workspace.getByLabel("gpt-4.1", { exact: false }).check(); await compare();
  await expect(workspace.getByText("The dataset that you used before is gone, so another one is shown.")).toBeVisible(); await select.selectOption(newer.datasetId).catch(() => undefined); await look(page, "checks-dataset-gone");
});

test("opening a revision and filling in a prompt keep the keyboard focus", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "Hello"); await revise(page, url, source, "Hello again"); await page.goto(`${url}/prompts?prompt=${source.id}`);
  for (const name of ["Revision 1", "Revision 2"]) { const button = page.getByRole("region", { name: "Prompt history" }).getByRole("button", { name, exact: true }); await button.focus(); await page.keyboard.press("Enter"); await expect(button).toHaveAttribute("aria-pressed", "true"); await expect(button).toBeFocused(); }
  const compile = page.getByRole("button", { name: "Compile revision 2", exact: true }); await compile.focus(); await page.keyboard.press("Enter"); await expect(page.getByTestId("prompt-compiled")).toHaveText("Hello again"); await expect(compile).toBeFocused();
});

test("a prompt run whose answers all passed is not shown as unchecked", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); await page.getByRole("link", { name: "Open results" }).click();
  await expect(page.getByText("All cases passed", { exact: true })).toBeVisible(); await expect(page.getByText("Could not check", { exact: true })).toHaveCount(0); await expect(page.getByText("Prompt run", { exact: true })).toBeVisible(); await look(page, "all-passed");
  await page.goto(`${url}/evaluations/experiments`); await expect(page.getByRole("row", { name: /Refund reply · revision 1 · gpt-4\.1/ })).toContainText("All cases passed");
});

test("watching agents is not disturbed by a prompt run over many cases", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), saved = await dataset(page, url, "Questions", Array.from({ length: 40 }, (_, index) => ({ name: `Case ${index}`, input: `question ${index}`, rules: [says("refunded")] })));
  const agent = async (id: string, input: string) => { await post(page, `${url}/api/import-run`, { format: "runphantom-trace/v1", run: { id, name: "Support agent", started_at: Date.now(), last_updated_at: Date.now() }, spans: [{ id: `${id}-root`, run_id: id, name: "Support agent", span_type: "AGENT_ROOT", status: "ERROR", input_payload: input, output_payload: "Order received.", attributes: "{}", start_time_ms: 1, end_time_ms: 2, duration_ms: 1 }], liveEvents: [], annotations: [] }); };
  await agent("failing-agent", "question 3"); const { id } = await post<{ id: string }>(page, `${url}/api/review-queues`, { name: "Failures" }), intake = await page.context().newPage(), asked: string[] = [];
  await page.goto(`${url}/evaluations/live`); await page.getByText("Watch a dataset", { exact: true }).click(); await page.getByRole("button", { name: "Regression monitor", exact: true }).click(); const monitor = page.getByRole("region", { name: "Regression monitor", exact: true });
  await monitor.getByRole("button", { name: "Watch new runs" }).click(); const failure = monitor.getByRole("listitem").filter({ hasText: "Fail" }); await expect(failure).toHaveCount(1); page.on("request", request => { if (request.url().endsWith("/api/evaluations/monitor")) asked.push(request.url()); });
  await intake.goto(`${url}/review-queues?queueId=${id}`); await intake.getByRole("button", { name: "Sample recent runs" }).click(); const pane = intake.getByRole("region", { name: "Sample recent runs" }); await pane.getByRole("button", { name: "Preview sample" }).click(); await expect(pane).toContainText("Support agent");
  await pane.getByRole("button", { name: "Watch updates" }).click(); await expect(pane.getByRole("button", { name: "Stop watching" })).toBeVisible(); intake.on("request", request => { if (request.url().includes("/intake/")) asked.push(request.url()); });
  const connect = await page.context().newPage(); await connect.goto(`${url}/connect`); await expect(connect.getByRole("heading", { name: "Connect an agent", level: 1 })).toBeVisible();
  const run = await post<{ id: string }>(page, `${url}/api/evaluations/prompt-runs`, { promptId: source.id, revision: 1, datasetId: saved.datasetId, version: 1, datasetHash: saved.hash, target: { provider: "openai", model: "gpt-4.1" }, options: { maxOutputTokens: 100, temperature: 0 }, variables: { message: { from: "input" } }, name: "Many", operationKey: randomUUID(), maxCostUsd: 0.9 });
  await expect.poll(async () => (await (await page.request.get(`${url}/api/evaluations/prompt-runs/${run.id}`)).json() as { status: string }).status, { timeout: 20_000 }).toBe("completed"); await page.waitForTimeout(1000);
  await expect(failure).toHaveCount(1); await expect(monitor.getByRole("button", { name: "Stop watching" })).toBeVisible(); await expect(monitor.getByText("never ran your agent")).toHaveCount(0); expect(asked).toEqual([]);
  await expect(pane.getByRole("button", { name: "Stop watching" })).toBeVisible();
  await expect(connect.getByText("Run received")).toHaveCount(0); await agent("second-agent", "hello"); await expect(connect.getByText("Run received")).toBeVisible();
  const scenario = connect.waitForRequest(request => request.url().includes("/api/runs?") && request.url().includes("limit=50")); await connect.goto(`${url}/evaluations/conversations/file`); await connect.getByRole("radio", { name: "Captured runs" }).click(); expect((await scenario).url()).toContain("agentsOnly=1");
});

test("a second tab learns of a run that the first one started", async ({ page, context, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "Waits", input: "please [hold]", rules: [says("Controlled")] }]);
  const second = await context.newPage(); for (const tab of [page, second]) { await tab.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await expect(tab.getByText("1 call")).toBeVisible(); }
  await allowAndSend(page, "Send 1 prompt"); await expect(second.getByRole("region", { name: "Earlier prompt runs" }).getByText("Running", { exact: true })).toBeVisible({ timeout: 15_000 });
});

test("a run that ends while nobody follows it still updates the page", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"), saved = await dataset(page, url, "Questions", [{ name: "Waits", input: "please [hold]", rules: [says("Controlled")] }]);
  const run = await post<{ id: string }>(page, `${url}/api/evaluations/prompt-runs`, { promptId: source.id, revision: 1, datasetId: saved.datasetId, version: 1, datasetHash: saved.hash, target: { provider: "openai", model: "gpt-4.1" }, options: { maxOutputTokens: 100, temperature: 0 }, variables: { message: { from: "input" } }, name: "Held", operationKey: randomUUID(), maxCostUsd: 0.5 });
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); const history = page.getByRole("region", { name: "Earlier prompt runs" }); await expect(history.getByText("Running", { exact: true })).toBeVisible();
  await post(page, `${url}/api/evaluations/prompt-runs/${run.id}/cancel`, {}); await expect(history.getByText("Stopped", { exact: true })).toBeVisible();
  await history.getByRole("button").click(); await expect(page.getByRole("heading", { name: "Held", exact: true })).toBeFocused(); await expect(page.getByRole("heading", { name: "Held", exact: true })).toBeInViewport();
});

test("one failed call leaves the other cases comparable", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "Fits", input: "hello", rules: [says("Controlled")] }, { name: "Too long", input: "word ".repeat(1000), rules: [says("Controlled")] }]);
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); const result = page.getByRole("region", { name: "Prompt run", exact: true });
  await expect(result.getByText("1 case has no answer.")).toBeVisible(); await revise(page, url, source, "Again: {{message}}"); await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await allowAndSend(page, "Send 1 prompt"); await expect(result.getByText("Finished", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Compare revisions", exact: true }).click(); await page.getByRole("link", { name: "Compare case by case" }).click();
  await expect(page.getByText("Fits").first()).toBeVisible(); await expect(page.getByText("This baseline has cases without a result.")).toHaveCount(0); await look(page, "partial-comparison");
});

test("saving confirms, keeps focus in the page and fits long names", async ({ page, local: { url } }) => {
  await page.goto(`${url}/prompts`); const name = `Refund_reply_${"x".repeat(90)}`;
  await page.getByLabel("Prompt name", { exact: true }).fill(name); await page.getByLabel("Template", { exact: true }).fill("Hello"); await page.getByRole("button", { name: "Save prompt", exact: true }).focus(); await page.keyboard.press("Enter");
  const title = page.getByRole("heading", { name, level: 1 }); await expect(title).toBeFocused(); await expect(page.getByText("Revision 1 saved.")).toBeVisible(); await page.waitForTimeout(300); await expect(page.getByText("Revision 1 saved.")).toBeVisible();
  await page.getByLabel("Template", { exact: true }).fill("Hello again"); await page.getByRole("button", { name: "Save new revision", exact: true }).focus(); await page.keyboard.press("Enter"); await expect(page.getByText("Revision 2 saved.")).toBeVisible(); await expect(title).toBeFocused();
  for (const width of [1440, 768, 390]) { await page.setViewportSize({ width, height: 900 }); const [box, inner] = await title.evaluate(element => [element.clientWidth, element.scrollWidth]); expect(inner).toBeLessThanOrEqual(box); }
  await look(page, "long-name");
});

test("a slow save does not pull back someone who left, and a clear adds no step", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Controlled")] }]); const list = page.getByRole("region", { name: "Saved prompts" });
  for (const [open, path, saved] of [[() => list.getByRole("button", { name: /^Refund reply/ }).click(), "revisions", "Revision 2 of Refund reply saved."], [() => page.getByRole("button", { name: "New prompt", exact: true }).click(), "", "Revision 1 of Second prompt saved."]] as const) {
    await page.goto(`${url}/prompts`); await open(); if (!path) await page.getByLabel("Prompt name", { exact: true }).fill("Second prompt"); await page.getByLabel("Template", { exact: true }).fill("Changed");
    const reply = Promise.withResolvers<void>(); await page.route(path ? `**/api/prompts/${source.id}/revisions` : "**/api/prompts", async route => { if (route.request().method() !== "POST") return route.fallback(); const response = await route.fetch(); await reply.promise; await route.fulfill({ response }); }, { times: 1 });
    await page.getByRole("button", { name: path ? "Save new revision" : "Save prompt", exact: true }).click(); await page.goBack(); await page.getByRole("button", { name: "Discard changes", exact: true }).click(); await expect(page).toHaveURL(`${url}/prompts`); reply.resolve();
    await expect(page.getByText(saved)).toBeVisible(); await expect(page).toHaveURL(`${url}/prompts`); await expect(list).toBeVisible(); await expect(page.getByLabel("Template", { exact: true })).toHaveCount(0);
  }
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await expect(page.getByText("1 call")).toBeVisible(); const steps = await page.evaluate(() => history.length);
  await post(page, `${url}/api/clear`, {}); await expect(page.getByText("No cases to run yet")).toBeVisible(); expect(await page.evaluate(() => history.length)).toBe(steps);
});

test("saving a revision adds no step for the Back button, and an odd address still works", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "{{message}}"); await page.goto(`${url}/prompts`); const list = page.getByRole("region", { name: "Saved prompts" }), save = async (text: string, revision: number) => { await page.getByLabel("Template", { exact: true }).fill(text); await page.getByRole("button", { name: "Save new revision", exact: true }).click(); await expect(page.getByText(`Revision ${revision} saved.`)).toBeVisible(); };
  await list.getByRole("button", { name: /^Refund reply/ }).click(); await save("Second", 2); await page.goBack(); await expect(list).toBeVisible(); await expect(page).toHaveURL(`${url}/prompts`);
  await page.goto(`${url}/prompts?prompt=${source.id}&new=1`); await expect(page.getByRole("heading", { name: "Refund reply", level: 1 })).toBeVisible(); await save("Third", 3); await page.getByRole("button", { name: "All prompts", exact: true }).click(); await expect(list).toBeVisible();
});

test("revisions filled in different ways are not compared, and a clear removes old results", async ({ page, local: { url } }) => {
  const source = await prompt(page, url, "Refund reply", "Be {{tone}}: {{message}}"); await dataset(page, url, "Questions", [{ name: "One", input: "hello", rules: [says("Be kind")] }]);
  const run = async (tone: string) => {
    await page.getByLabel("{{tone}} is filled with").selectOption("text"); await page.getByLabel("Text for tone").fill(tone); await expect(page.getByLabel("Filled prompt for One")).toContainText(`Be ${tone}`);
    await allowAndSend(page, "Send 1 prompt"); await expect(page.getByRole("region", { name: "Prompt run", exact: true }).getByText("Finished", { exact: true })).toBeVisible();
  };
  await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await run("kind"); await revise(page, url, source, "Be {{tone}}!: {{message}}"); await page.goto(`${url}/prompts?prompt=${source.id}&view=dataset`); await run("rude");
  await page.getByRole("button", { name: "Compare revisions", exact: true }).click(); await expect(page.getByText("No answers to compare yet")).toBeVisible();
  await page.getByRole("region", { name: "Compare revisions" }).getByRole("button", { name: "Run on a dataset", exact: true }).click(); await run("kind");
  await page.getByRole("button", { name: "Compare revisions", exact: true }).click(); await expect(page.getByRole("row", { name: /Revision 2/ })).toBeVisible();
  await page.request.post(`${url}/api/clear`, { data: {} }); await expect(page.getByRole("row", { name: /Revision 2/ })).toHaveCount(0); await expect(page.getByText("No answers to compare yet")).toBeVisible();
});

test("a prompt that fails to load can be tried again and never shows another prompt", async ({ page, local: { url } }) => {
  const first = await prompt(page, url, "Refund reply", "First text"); await prompt(page, url, "Triage label", "Second text"); await page.goto(`${url}/prompts`);
  await page.route(`**/api/prompts/${first.id}/history`, route => route.fulfill({ status: 500, json: { error: "Prompt request failed." } }), { times: 1 });
  await page.getByRole("button", { name: "Refund reply Revision 1", exact: true }).click(); await expect(page.getByRole("alert")).toBeVisible(); await expect(page.getByLabel("Template", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh prompts", exact: true }).click(); await expect(page.getByLabel("Template", { exact: true })).toHaveValue("First text");
  await page.getByRole("button", { name: "All prompts", exact: true }).focus(); await page.keyboard.press("Enter"); await expect(page.getByRole("heading", { name: "Prompts", level: 1 })).toBeFocused();
  await page.getByRole("button", { name: "Triage label Revision 1", exact: true }).focus(); await page.keyboard.press("Enter"); await expect(page.getByRole("heading", { name: "Triage label", level: 1 })).toBeFocused();
});

daemonTest("without data, a key or a spending limit the page says what to do next", async ({ page, runPhantom: { url } }) => {
  await page.goto(`${url}/prompts`); await expect(page.getByText("No prompts yet. Save your first template to start its history.")).toBeVisible(); await look(page, "empty");
  const saved = await prompt(page, url, "Refund reply", "{{message}} {{tone}}"); await page.goto(`${url}/prompts?prompt=${saved.id}&view=dataset`);
  await expect(page.getByText("No cases to run yet")).toBeVisible(); await look(page, "no-dataset");
  await dataset(page, url, "Refund questions", [{ name: "Not JSON", input: "plain", rules: [says("a")] }, { name: "JSON", input: '{"tone":"kind"}', rules: [says("a")] }]); await page.reload();
  const panel = page.getByRole("region", { name: "Run on a dataset" });
  await expect(panel.getByText("Choose what fills tone.").first()).toBeVisible();
  await panel.getByLabel("{{tone}} is filled with").selectOption("inputJson"); await panel.getByLabel("Field for tone").fill("tone");
  await expect(panel.getByText("1 case cannot be sent")).toBeVisible(); await panel.getByText("1 case cannot be sent").click(); await expect(panel.getByText("The input is not JSON that can be read exactly.")).toBeVisible();
  await expect(panel.getByText(/No OpenAI key is saved|No spending limit is set/)).toBeVisible(); await expect(panel.getByRole("button", { name: "Send 1 prompt", exact: true })).toBeDisabled(); await look(page, "blocked");
  await page.route("**/api/evaluations/prompt-runs/preview", route => route.fulfill({ status: 500, json: { error: "Evaluation request failed" } })); await panel.getByLabel("Longest answer").fill("100");
  await expect(panel.getByRole("alert")).toContainText("Evaluation request failed"); await look(page, "preview-error");
  await page.goto(`${url}/prompts?prompt=${randomUUID()}`); await expect(page.getByRole("alert")).toBeVisible(); await expect(page.getByRole("button", { name: "All prompts", exact: true })).toBeVisible(); await look(page, "not-found");
});
