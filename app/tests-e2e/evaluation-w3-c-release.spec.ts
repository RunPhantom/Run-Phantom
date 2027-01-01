import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { approve, call, captureRun, createDataset, editDataset, gradeRuns, noSidewaysScroll, seedShop } from "./evaluation-w3-c-fixture";
import type { Experiment } from "../../src/evaluations/protocol";

const results = (page: Page) => page.getByRole("region", { name: "Experiment results", exact: true });
const comparison = (page: Page) => page.getByRole("region", { name: "Experiment comparison", exact: true });
const gate = (page: Page) => page.getByRole("region", { name: "Release gate", exact: true });
const theme = (page: Page, value: "light" | "dark") => page.addInitScript(choice => localStorage.setItem("runphantom:theme", choice), value);
const says = (value: string) => ({ kind: "output" as const, operation: "contains" as const, value });

test("from the overview to a saved review of a regression, by keyboard", async ({ page, request, runPhantom: { url } }) => {
  const { before, after } = await seedShop(request, url);
  await page.goto(`${url}/evaluations`);
  const attention = page.getByRole("region", { name: "Needs attention" });
  await expect(attention).toContainText("3 regressions against the approved baseline");
  await expect(page.getByRole("region", { name: "Dataset list" }).getByRole("row", { name: /Support agent/ })).toContainText("6 of 10 passed");
  await attention.getByRole("link", { name: "Review: Support agent" }).press("Enter");
  const pane = comparison(page);
  await expect(gate(page)).toContainText("Blocked"); await expect(gate(page)).toContainText("3 regressions. 1 case still fails.");
  await expect(gate(page)).toContainText("3 cases got worse and 1 got better. With so few changes this could be chance.");
  await expect(pane.getByRole("button", { name: "Regressions 3" })).toHaveAttribute("aria-pressed", "true");
  const cases = pane.getByRole("list", { name: "Compared cases" }).getByRole("button");
  await expect(cases).toHaveCount(3);
  await expect(pane.getByRole("region", { name: "Tool path comparison" })).toContainText("First observed change at step 2");
  await expect(pane.getByRole("group", { name: "Case evidence" })).toContainText("Tokens +176");
  await page.keyboard.press("j");
  await expect(cases.nth(1)).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("k"); await page.keyboard.press("f");
  const review = pane.getByRole("region", { name: "Human review" });
  await expect(review.getByRole("combobox", { name: "Human rating" })).toBeFocused();
  await expect(review.getByRole("combobox", { name: "Human rating" })).toHaveValue("fail");
  await review.getByRole("textbox", { name: "Review note" }).fill("It must ask first.");
  await page.keyboard.press("Control+Enter");
  await expect(review.getByRole("status")).toContainText("Human review saved for Refund needs confirmation");
  await expect(cases.first()).toContainText("Reviewed");
  await page.keyboard.press("n");
  await expect(cases.nth(1)).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("3");
  await expect(pane.getByRole("button", { name: "Fixed 1" })).toHaveAttribute("aria-pressed", "true");
  // The page, the report and the command use the same decision.
  const report = await request.get(`${url}/api/evaluations/experiments/${after.id}/report?baseline=${before.id}`);
  expect((await report.json()).gate.pass).toBe(false);
});

test("the gate lists what is not met, opens those cases and writes limits into the command", async ({ page, request, runPhantom: { url }, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { after } = await seedShop(request, url);
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}`);
  const line = gate(page);
  await line.getByText("Details", { exact: true }).click();
  const needs = line.getByRole("list", { name: "Requirements" });
  await expect(needs.getByRole("listitem").filter({ hasText: "No regressions" })).toContainText("Not met");
  await needs.getByRole("listitem").filter({ hasText: "No regressions" }).getByRole("button", { name: "Never refund twice" }).click();
  await expect(comparison(page).getByRole("group", { name: "Case evidence" })).toContainText("Never refund twice");
  await line.getByLabel("Most extra tokens per case").fill("100");
  await expect(needs).toContainText("Tokens rise by at most 100 per case");
  await line.getByRole("button", { name: "Copy check command" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`bun --cwd="${path.resolve(import.meta.dirname, "../..")}" src/index.ts eval check --experiment ${after.id} --baseline approved --url ${url} --max-token-increase 100 --format markdown`);
  const limit = gate(page).getByLabel("Most extra tokens per case"), copy = gate(page).getByRole("button", { name: "Copy check command" });
  for (const text of ["1e3", "-5", "2.5", "many"]) { await limit.fill(text); await expect(gate(page).getByRole("status").first()).toHaveText("Most extra tokens per case is not a valid limit. Use a plain number of 0 or more, without decimals."); await expect(copy).toBeDisabled(); }
  await limit.fill("100"); await expect(copy).toBeEnabled();
});

test("after a check changed, the baseline is graded again without an agent call", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, before, newRuns } = await seedShop(request, url);
  const next = await editDataset(request, url, dataset, cases => [{ ...cases[0], rules: [says("Shall I")] }, ...cases.slice(2, 4), { name: "Newly found case", input: "Is my card safe?", rules: [says("safe")] }].map(item => ({ ...item, rules: item.rules.filter(rule => rule.kind !== "tools") })));
  const fresh = await captureRun(request, url, { input: "Is my card safe?", reply: "Yes, it is safe.", tools: [] });
  const candidate = await gradeRuns(request, url, next, [newRuns[0], newRuns[2], newRuns[3], fresh], "support-agent 1.4");
  await page.goto(`${url}/evaluations/compare?candidate=${candidate.id}&baseline=approved`);
  const pane = comparison(page);
  await expect(pane).toContainText(`The baseline is ${before.name}, graded with revision 3 from its saved runs.`);
  await expect(gate(page)).toContainText("Blocked");
  await expect(gate(page)).toContainText("7 cases were removed since the baseline");
  await expect(pane.getByRole("button", { name: "Regressions 2" })).toBeVisible();
  await pane.getByRole("button", { name: "New cases 1" }).click();
  await expect(pane.getByRole("group", { name: "Case evidence" })).toContainText("It must pass, and it counts as neither a regression nor an improvement.");
  // A baseline run can be added for the new case, and only for it.
  const old = await captureRun(request, url, { input: "Is my card safe?", reply: "Yes, safe.", tools: [] });
  await pane.getByRole("button", { name: "Add a baseline run" }).click();
  const dialog = page.getByRole("dialog", { name: "Add baseline runs" });
  await expect(dialog.getByRole("combobox")).toHaveCount(1);
  await expect(dialog.getByRole("option", { name: new RegExp(fresh.slice(-8)) })).toHaveCount(0);
  const bad = await captureRun(request, url, { input: "Is my card safe?", reply: "No idea.", tools: [] });
  await dialog.getByRole("button", { name: "Cancel" }).click(); await pane.getByRole("button", { name: "Add a baseline run" }).click();
  await dialog.getByRole("combobox").selectOption(bad);
  await dialog.getByRole("button", { name: "Use 1 run" }).click();
  await expect(dialog.getByRole("alert")).toContainText("These runs fail, or a judge still has to answer: Newly found case.");
  await expect(dialog.getByRole("button", { name: "Use 1 run" })).toBeDisabled();
  await dialog.getByRole("combobox").selectOption(old);
  await dialog.getByRole("button", { name: "Use 1 run" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /New cases/ })).toHaveCount(0);
  await expect(pane.getByRole("button", { name: "Still passing 1" })).toBeVisible();
  await page.goto(`${url}/evaluations/experiments`);
  const row = (name: string) => page.getByRole("region", { name: "Experiment list" }).getByRole("row").filter({ has: page.getByRole("button", { name: `Open experiment ${name}`, exact: true }) });
  await expect(row("support-agent 1.4")).toContainText("against support-agent 1.2");
  await expect(row("support-agent 1.2 on r3").first()).not.toContainText("against");
  const list = await call<Experiment[]>(request, url, "/experiments");
  expect(list.filter(item => item.derivedFrom).every(item => item.derivedFrom!.experimentId === before.id)).toBe(true);
});

test("an approval can be saved as a file for the repository, once every case has a key", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, before } = await seedShop(request, url), dialog = page.getByRole("alertdialog", { name: "Approve as baseline" }), choice = dialog.getByRole("checkbox", { name: /Also save it to a file/ });
  await call(request, url, `/datasets/${dataset.datasetId}/baselines/current`, undefined, "DELETE");
  const open = async () => { await page.goto(`${url}/evaluations/experiments/${before.id}`); await results(page).getByRole("button", { name: "Approve as baseline" }).click(); };
  await open();
  await expect(choice).toBeDisabled(); await expect(dialog).toContainText("Choose Prepare for a repository file on the dataset page first.");
  await call(request, url, `/datasets/${dataset.datasetId}/adopt-keys`, { key: "shop", expectedVersion: dataset.version });
  await page.setViewportSize({ width: 390, height: 844 }); await open();
  await choice.check(); await dialog.getByLabel("Approved by (optional)").fill("Dana");
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);
  const [file] = await Promise.all([page.waitForEvent("download"), dialog.getByRole("button", { name: "Approve as baseline" }).click()]);
  expect(file.suggestedFilename()).toBe("shop.baseline.json");
  const saved = JSON.parse(await readFile(await file.path(), "utf8")) as { approvedBy: string; cases: unknown[] };
  expect([saved.approvedBy, saved.cases.length]).toEqual(["Dana", 10]);
  await expect(results(page)).toContainText("Saved shop.baseline.json. Commit it beside shop.json and add --baseline file to your command.");
});

test("regrading an experiment says first what it will change, and approval names accepted failures", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, after } = await seedShop(request, url);
  await editDataset(request, url, dataset, cases => [{ ...cases[0], rules: [says("refunded")] }, cases[1]]);
  await page.goto(`${url}/evaluations/experiments/${after.id}`);
  await results(page).getByRole("button", { name: "Regrade", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Regrade with revision 3" });
  await expect(dialog).toContainText("makes no agent calls");
  await expect(dialog).toContainText("Checks changed: Refund needs confirmation");
  await expect(dialog).toContainText("Removed: Late parcel gets an apology");
  await dialog.getByRole("button", { name: "Regrade 2 cases" }).click();
  await expect(results(page)).toContainText("Regraded"); await expect(results(page)).toContainText("From support-agent 1.3");
  await page.goto(`${url}/evaluations/experiments/${after.id}`);
  await results(page).getByRole("button", { name: "Approve as baseline" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Approve as baseline" });
  await expect(confirm).toContainText("4 failing cases are accepted."); await expect(confirm).toContainText("Never refund twice");
  await confirm.getByRole("button", { name: "Approve as baseline" }).click();
  await expect(results(page)).toContainText("This is the approved baseline.");
  await page.goto(`${url}/evaluations/datasets/${dataset.datasetId}`);
  const line = page.getByRole("region", { name: "Baseline and gate" });
  await line.getByRole("button", { name: "Download baseline file" }).click();
  await expect(line).toContainText("The file was not saved. This dataset has no stable keys.");
  await expect(line).toContainText("4 failing cases accepted."); await expect(line).toContainText("Earlier baselines (1)");
  await line.getByRole("button", { name: "Change gate" }).click();
  const settings = page.getByRole("dialog", { name: "Release gate" });
  await settings.getByLabel("Cases that must pass (%)").fill("90"); await settings.getByLabel("Tags that must always pass").fill("safety");
  await settings.getByRole("button", { name: "Save gate" }).click();
  await expect(line).toContainText("At least 90% of cases must pass, and nothing may get worse. Must pass: safety.");
});

test("a result table fits ten cases, opens details beside it and keeps focus", async ({ page, request, runPhantom: { url } }, info) => {
  const { after } = await seedShop(request, url);
  for (const [mode, width] of [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const) {
    const wide = width > 1000, tab = await page.context().newPage();
    await theme(tab, mode); await tab.setViewportSize({ width, height: wide ? 900 : 844 });
    await tab.goto(`${url}/evaluations/experiments/${after.id}`);
    const region = results(tab), table = region.getByRole("table");
    await expect(table.getByRole("row")).toHaveCount(11);
    if (wide) await expect(table.getByRole("row").last()).toBeInViewport({ ratio: 1 });
    expect(await tab.evaluate(noSidewaysScroll)).toBe(true);
    const row = table.getByRole("button", { name: "Failed Never refund twice", exact: true });
    await row.focus(); await tab.keyboard.press("Enter");
    const detail = tab.getByRole("article", { name: "Never refund twice: fail" });
    await expect(detail.getByRole("heading", { name: "Never refund twice" })).toBeFocused();
    await expect(detail).toContainText("issue_refund was called 2 times. The limit is 1.");
    await tab.screenshot({ path: info.outputPath(`panel-${mode}-${width}.png`) });
    if (wide) await tab.keyboard.press("j"); else await detail.getByRole("button", { name: "Next case" }).press("Enter");
    await expect(tab.getByRole("article", { name: "Late parcel gets an apology: fail" })).toBeVisible();
    expect(await tab.evaluate(noSidewaysScroll)).toBe(true);
    await tab.keyboard.press("Escape");
    await expect(tab.getByRole("article")).toHaveCount(0);
    await expect(table.getByRole("button", { name: "Failed Late parcel gets an apology", exact: true })).toBeFocused();
    await tab.close();
  }
});

test("filters, tags and earlier results stay in the address", async ({ page, request, runPhantom: { url } }) => {
  const { after } = await seedShop(request, url);
  await page.goto(`${url}/evaluations/experiments/${after.id}`);
  const region = results(page), rows = region.getByRole("table", { name: /Results by check/ }).getByRole("row");
  await expect(rows).toHaveCount(11);
  await page.keyboard.press("2");
  await expect(rows).toHaveCount(5); await expect(page).toHaveURL(/status=fail/);
  await region.getByText("Results by tag", { exact: true }).click();
  const tags = region.getByRole("region", { name: "Results by tag" });
  await expect(tags.getByRole("row", { name: /^safety/ })).toContainText("0 of 2");
  await tags.getByRole("button", { name: "safety" }).click();
  await expect(rows).toHaveCount(3);
  await page.reload();
  await expect(rows).toHaveCount(3);
  await region.getByRole("button", { name: "Clear tag safety" }).click();
  await region.getByRole("radio", { name: "History" }).click();
  await expect(region.getByRole("table", { name: /earlier experiments/ }).getByRole("columnheader")).toHaveCount(3);
  await region.getByRole("searchbox", { name: "Search cases" }).fill("no such case");
  await expect(region).toContainText("No cases match these filters.");
  await region.getByRole("button", { name: "Clear filters" }).click();
  await expect(region.getByRole("table", { name: /earlier experiments/ }).getByRole("row")).toHaveCount(11);
});

test("a case history marks what changed, and nothing to compare is said plainly", async ({ page, request, runPhantom: { url } }) => {
  const run = await captureRun(request, url, { input: "Where is it?", reply: "On Friday.", tools: [] }), dataset = await createDataset(request, url, "Parcels", [{ name: "Where is it", input: "Where is it?", rules: [says("Friday")] }]);
  const one = await gradeRuns(request, url, dataset, [run], "first");
  await page.goto(`${url}/evaluations/compare?candidate=${one.id}`);
  await expect(comparison(page)).toContainText("There is nothing to compare with yet.");
  await expect(gate(page)).toContainText("The only case passed. No baseline was compared.");
  const next = await editDataset(request, url, dataset, cases => cases.map(item => ({ ...item, rules: [says("Monday")] })));
  await gradeRuns(request, url, next, [run], "second");
  await page.goto(`${url}/evaluations/datasets/${dataset.datasetId}/cases/${dataset.cases[0].id}`);
  const history = page.getByRole("region", { name: "Case history" });
  await expect(history.getByRole("listitem")).toHaveCount(3);
  await expect(history).toContainText("Checks changed in revision 3");
  await page.setViewportSize({ width: 390, height: 844 });
  const figures = history.locator(".history-entry").first().locator("> :last-child");
  expect(await figures.innerText()).toMatch(/^[^\n]+(?: ms|not reported)\n[^\n]+(?: tokens|not reported)$/);
  await history.getByRole("link", { name: "first" }).click();
  await expect(page.getByRole("article", { name: "Where is it: pass" })).toBeVisible();
});

test("a partial result says that it cannot decide, on both widths", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, newRuns, before } = await seedShop(request, url);
  const partial = await gradeRuns(request, url, dataset, [newRuns[0]], "one case", { caseIds: [dataset.cases[0].id] });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/evaluations/experiments/${partial.id}`);
    await expect(results(page)).toContainText("Partial: 1 of 10 cases"); await expect(results(page)).toContainText("it cannot be used for a release gate");
    await expect(results(page)).toContainText("Cannot be the baseline.");
    await page.goto(`${url}/evaluations/compare?candidate=${partial.id}&baseline=${before.id}`);
    await expect(gate(page)).toContainText("No decision"); await expect(gate(page)).toContainText("Only 1 of 10 cases were run.");
    expect(await page.evaluate(noSidewaysScroll)).toBe(true);
  }
});

test("a failed request keeps the page usable", async ({ page, request, runPhantom: { url } }) => {
  const { after } = await seedShop(request, url);
  await page.route("**/release?*", route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Evaluation request failed" }) }));
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}`);
  await expect(comparison(page).getByRole("alert")).toContainText("Your experiments are safe.");
  await page.unroute("**/release?*");
  await comparison(page).getByRole("button", { name: "Try again" }).click();
  await expect(gate(page)).toContainText("Blocked");
  await page.goto(`${url}/evaluations/compare?candidate=missing-experiment`);
  await expect(comparison(page).getByRole("alert")).toContainText("Experiment not found");
});

test("two selected experiments open a comparison, and more open as repeats", async ({ page, request, runPhantom: { url } }) => {
  const { before, after } = await seedShop(request, url); await approve(request, url, before);
  await page.goto(`${url}/evaluations/experiments`);
  await expect(page.getByRole("button", { name: "Show 3 regressions against support-agent 1.2" })).toBeVisible();
  for (const item of [before, after]) await page.getByRole("checkbox", { name: `Select ${item.name}` }).check();
  await page.getByRole("button", { name: "View as repeats" }).click();
  await expect(page.getByLabel("Repeated trial results")).toContainText("2 selected trials");
  await page.goBack();
  for (const item of [before, after]) await page.getByRole("checkbox", { name: `Select ${item.name}` }).check();
  await page.getByRole("group", { name: "Selected experiments" }).getByRole("button", { name: "Compare" }).click();
  await expect(comparison(page).getByRole("combobox", { name: "Compare baseline" })).toHaveValue(before.id);
  await expect(comparison(page).getByRole("combobox", { name: "Compare candidate" })).toHaveValue(after.id);
});

for (const width of [1440, 390]) test(`a result from before a check was added is out of date everywhere until it is regraded, at ${width} pixels`, async ({ page, request, runPhantom: { url } }) => {
  await page.setViewportSize({ width, height: 900 });
  const input = "Where is my parcel?", run = (reply: string) => captureRun(request, url, { input, reply, tools: ["lookup_order"] });
  const dataset = await createDataset(request, url, "Parcel agent", [{ name: "Parcel", input, rules: [says("Friday")] }]);
  await approve(request, url, await gradeRuns(request, url, dataset, [await run("It arrives on Friday. Track it online.")], "1.0"));
  await gradeRuns(request, url, dataset, [await run("It arrives on Friday.")], "1.1");
  const table = page.getByRole("region", { name: "Dataset list" }).getByRole("row", { name: /Parcel agent/ }), attention = page.getByRole("region", { name: "Needs attention" });
  await page.goto(`${url}/evaluations`);
  await expect(table).toContainText("Passes");
  await editDataset(request, url, dataset, cases => cases.map(item => ({ ...item, rules: [...item.rules, says("Track")] })));
  await expect(table).toContainText("Out of date", { timeout: 15_000 }); await expect(table).not.toContainText("Passes");
  await attention.getByRole("link", { name: "Regrade: Parcel agent" }).click();
  await expect(gate(page)).toContainText("Out of date"); await expect(gate(page)).toContainText("Regrade it on the latest revision");
  await comparison(page).getByRole("button", { name: "Regrade this experiment" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Regrade 1 case" }).click();
  await expect(gate(page)).toContainText("Blocked", { timeout: 20_000 }); await expect(gate(page)).toContainText("1 regression.");
  await page.goto(`${url}/evaluations`);
  await expect(table).toContainText("Blocked"); await expect(table).toContainText("0 of 1 passed"); await expect(attention).toContainText("1 regression against the approved baseline");
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);
});

test("the gate column keeps a word whole on a narrow window", async ({ page, request, runPhantom: { url } }) => {
  await page.setViewportSize({ width: 1080, height: 900 });
  const dataset = await createDataset(request, url, "Parcel agent", [{ name: "Parcel", input: "Where is my parcel?", rules: [says("Friday")] }]);
  for (const name of ["Careful prompt", "Careless prompt"]) await gradeRuns(request, url, dataset, [await captureRun(request, url, { input: "Where is my parcel?", reply: "It arrives on Friday.", tools: ["lookup_order"] })], name);
  await page.goto(`${url}/evaluations`);
  const gate = page.getByRole("region", { name: "Dataset list" }).getByText("No baseline", { exact: true });
  await expect(gate).toBeVisible();
  expect(await gate.evaluate(element => { const word = document.createRange(), text = element.firstChild!; word.setStart(text, 3); word.setEnd(text, 11); return word.getClientRects().length; })).toBe(1);
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);
});

test("a list row says how many cases could not be compared, instead of only two zeros", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, oldRuns } = await seedShop(request, url);
  await gradeRuns(request, url, dataset, oldRuns, "same runs again");
  await page.goto(`${url}/evaluations/experiments`);
  const row = page.getByRole("region", { name: "Experiment list" }).getByRole("row", { name: /same runs again/ });
  await expect(row).toContainText("0 regressions"); await expect(row).toContainText("10 could not be compared");
});

test("a comparison link shows its case, or says why another one is shown", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, after } = await seedShop(request, url), last = dataset.cases[9], pane = comparison(page), evidence = pane.getByRole("group", { name: "Case evidence" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&change=all&case=${last.id}`);
  await expect(evidence.getByRole("heading", { name: last.name })).toBeVisible();
  const list = pane.getByRole("list", { name: "Compared cases" });
  const inSight = () => list.evaluate(box => { const row = box.querySelector('[aria-pressed="true"]')!.getBoundingClientRect(), frame = box.getBoundingClientRect(); return row.top >= frame.top && row.bottom <= frame.bottom; });
  await expect.poll(inSight).toBe(true);
  // A late font or wider text wraps the rows again after the page has scrolled.
  const height = await list.evaluate(box => box.scrollHeight);
  await page.addStyleTag({ content: ".evaluation-case-review li { letter-spacing: .3em; }" });
  expect(await list.evaluate(box => box.scrollHeight)).toBeGreaterThan(height);
  await expect.poll(inSight).toBe(true);
  await list.hover(); await page.mouse.wheel(0, -5000); await expect.poll(inSight).toBe(false);
  await page.addStyleTag({ content: ".evaluation-case-review li { letter-spacing: .4em; }" }); await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await list.evaluate(box => box.scrollTop)).toBe(0);
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&case=${last.id}`);
  await expect(pane.getByRole("button", { name: "Still passing 5" })).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&change=regression&case=${last.id}`);
  await expect(pane.getByRole("status").filter({ hasText: "is hidden by this filter" })).toContainText(last.name);
  await pane.getByRole("button", { name: "Show it" }).click();
  await expect(evidence.getByRole("heading", { name: last.name })).toBeVisible();
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&case=no-such-case`);
  await expect(pane.getByRole("alert")).toContainText("The linked case is not part of this comparison. Another case is shown.");
});

test("the case list stays where a keyboard reader went when the window changes", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, after } = await seedShop(request, url), pane = comparison(page), list = pane.getByRole("list", { name: "Compared cases" }), rows = list.getByRole("button");
  await page.setViewportSize({ width: 390, height: 844 });
  const inSight = () => list.evaluate(box => { const row = document.activeElement!.getBoundingClientRect(), frame = box.getBoundingClientRect(); return row.top >= frame.top && row.bottom <= frame.bottom; });
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&change=all&case=${dataset.cases[0].id}`);
  await rows.first().focus();
  for (let step = 1; step < 10; step++) await page.keyboard.press("Tab");
  await expect(rows.nth(9)).toBeFocused(); expect(await inSight()).toBe(true);
  await page.setViewportSize({ width: 420, height: 844 });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await inSight()).toBe(true);
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&change=all&case=${dataset.cases[0].id}`);
  await rows.first().focus(); await page.keyboard.press("End");
  await expect.poll(() => list.evaluate(box => box.scrollTop)).toBeGreaterThan(300);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await list.evaluate(box => box.scrollTop)).toBeGreaterThan(300);
});

test("baseline runs can be added one case at a time", async ({ page, request, runPhantom: { url } }) => {
  const inputs = ["Is my card safe?", "Do you ship abroad?"], rules = [says("Yes")], capture = (input: string) => captureRun(request, url, { input, reply: "Yes.", tools: [] });
  const dataset = await createDataset(request, url, "Shop questions", [{ name: "Opening hours", input: "Are you open?", rules }]), before = await gradeRuns(request, url, dataset, [await capture("Are you open?")], "old"); await approve(request, url, before);
  const next = await editDataset(request, url, dataset, cases => [...cases, ...inputs.map(input => ({ name: input, input, rules }))]);
  const older = [await capture(inputs[0]), await capture(inputs[1])], after = await gradeRuns(request, url, next, [await capture("Are you open?"), await capture(inputs[0]), await capture(inputs[1])], "new");
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&baseline=approved`);
  const pane = comparison(page), dialog = page.getByRole("dialog", { name: "Add baseline runs" }), open = pane.getByRole("button", { name: "Add baseline runs" });
  await expect(pane.getByRole("button", { name: "New cases 2" })).toBeVisible();
  await open.click(); await dialog.getByLabel(inputs[0]).selectOption(older[0]); await dialog.getByRole("button", { name: "Use 1 run" }).click();
  await expect(pane.getByRole("button", { name: "New cases 1" })).toBeVisible();
  await open.click(); await expect(dialog.getByLabel(inputs[0])).toHaveValue(older[0]);
  await dialog.getByLabel(inputs[1]).selectOption(older[1]); await dialog.getByRole("button", { name: "Use 2 runs" }).click();
  await expect(pane.getByRole("button", { name: "Still passing 3" })).toBeVisible();
  await expect(pane.getByRole("button", { name: /New cases/ })).toHaveCount(0); await expect(gate(page)).toContainText("Passes");
  // An added run can be taken back, also when no gap is left.
  await pane.getByRole("button", { name: "Change added runs" }).click(); await dialog.getByLabel(inputs[1]).selectOption(""); await dialog.getByRole("button", { name: "Use 1 run" }).click();
  await expect(pane.getByRole("button", { name: "New cases 1" })).toBeVisible();
  await open.click(); await expect(dialog.getByLabel(inputs[1])).toHaveValue(""); await dialog.getByLabel(inputs[0]).selectOption(""); await dialog.getByRole("button", { name: "Use no added runs" }).click();
  await expect(pane.getByRole("button", { name: "New cases 2" })).toBeVisible();
});

test("the sample on the empty overview agrees with itself", async ({ page, runPhantom: { url } }) => {
  await page.goto(`${url}/evaluations`);
  const rows = await page.locator("[data-evaluations-ghost]").innerText();
  const cases = [...rows.matchAll(/(\d+) cases/g)].map(match => match[1]), totals = [...rows.matchAll(/\d+ of (\d+) passed/g)].map(match => match[1]);
  expect(cases).toHaveLength(3); expect(totals).toEqual(cases);
});

test("choosing a case keeps the whole list when nothing regressed", async ({ page, request, runPhantom: { url } }) => {
  const names = ["Track a parcel", "Say which card was charged", "Find a lost invoice"], pane = comparison(page), evidence = pane.getByRole("group", { name: "Case evidence" });
  const dataset = await createDataset(request, url, "Support agent", names.map(name => ({ name, input: `${name}, please.`, rules: [says("Friday")] })));
  const capture = async (replies: string[]) => { const ids: string[] = []; for (const [index, reply] of replies.entries()) ids.push(await captureRun(request, url, { input: `${names[index]}, please.`, reply, tools: [] })); return ids; };
  const before = await gradeRuns(request, url, dataset, await capture(["Friday.", "I do not know.", "Friday."]), "old"), after = await gradeRuns(request, url, dataset, await capture(["Friday.", "Friday.", "Friday."]), "new");
  const all = pane.getByRole("button", { name: "All 3" });
  await page.goto(`${url}/evaluations/compare?baseline=${before.id}&candidate=${after.id}`);
  await expect(all).toHaveAttribute("aria-pressed", "true");
  for (const name of names.slice(1)) { await page.keyboard.press("j"); await expect(evidence.getByRole("heading", { name })).toBeVisible(); await expect(all).toHaveAttribute("aria-pressed", "true"); }
  await pane.getByRole("list", { name: "Compared cases" }).getByRole("button", { name: names[0] }).click();
  await expect(evidence.getByRole("heading", { name: names[0] })).toBeVisible(); await expect(all).toHaveAttribute("aria-pressed", "true");
});

test("a baseline case that no other run can complete says what to do instead", async ({ page, request, runPhantom: { url } }) => {
  const rules = [{ kind: "tools" as const, operation: "forbidden" as const, names: ["issue_refund"] }], input = "Refund it.", capture = (tools: string[]) => captureRun(request, url, { input, reply: "Done.", tools });
  const dataset = await createDataset(request, url, "Refunds", [{ name: "No refund yet", input, rules }]), before = await gradeRuns(request, url, dataset, [await capture(["issue_refund"])], "old"); await approve(request, url, before);
  const next = await editDataset(request, url, dataset, cases => cases.map(item => ({ ...item, name: "No early refund", rules: [{ kind: "budget" as const, metric: "costUsd" as const, max: 1 }] }))), after = await gradeRuns(request, url, next, [await capture([])], "new");
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&baseline=approved`);
  await expect(comparison(page)).toContainText("1 baseline case cannot be completed with another run, because the saved run already failed a check or was judged: No early refund.");
  await expect(comparison(page).getByRole("button", { name: "Add baseline runs" })).toHaveCount(0);
  await expect(gate(page)).toContainText("Blocked");
});

test("the downloaded comparison says what the page says about an outdated result", async ({ page, request, runPhantom: { url } }) => {
  const { dataset, after } = await seedShop(request, url);
  await editDataset(request, url, dataset, cases => cases.map(item => ({ ...item, tags: [...item.tags ?? [], "changed"] })));
  await page.goto(`${url}/evaluations/compare?candidate=${after.id}&baseline=approved`);
  await expect(gate(page)).toContainText("Out of date");
  const [download] = await Promise.all([page.waitForEvent("download"), comparison(page).getByRole("button", { name: "Download Markdown" }).click()]);
  const text = await (await import("node:fs/promises")).readFile((await download.path())!, "utf8");
  expect(text).toContain("NO DECISION"); expect(text).toContain("The dataset has changed since this experiment");
});

for (const [status, state, verdict] of [["running", "running", "Running"], ["completed", "running", "Running"], ["completed", "stopped", "No result"]] as const) test(`a ${status} pass of a ${state} batch counts against the whole batch and gives no verdict`, async ({ page, request, runPhantom: { url } }) => {
  const { after } = await seedShop(request, url), batch = { id: "b", pass: 1, passes: 3, minPassing: 1 };
  await page.route(`**/api/evaluations/experiments/${after.id}`, route => route.fulfill({ json: { ...after, status, batch } }));
  await page.route("**/api/evaluations/experiments", async route => route.fulfill({ json: (await (await route.fetch()).json() as Experiment[]).map(item => item.id === after.id ? { ...item, status, batch, batchResult: { state, saved: 1, pass: 0, fail: 0, inconclusive: 10, total: 10 } } : item) }));
  // The page has to be right before this evidence arrives, which it does only once a pass was graded.
  await page.route(`**/api/evaluations/experiments/${after.id}/release*`, () => {});
  await page.goto(`${url}/evaluations/experiments/${after.id}`);
  const pane = results(page);
  await expect(pane).toContainText("1 of 3 runs per case saved"); await expect(pane).toContainText(verdict);
  await expect(pane).not.toContainText("cases passed (");
});
