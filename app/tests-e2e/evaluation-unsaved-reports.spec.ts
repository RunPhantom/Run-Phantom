import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";
import type { DatasetRevision } from "../../src/evaluations/protocol";

const { baseline, repaired, rejected } = EVALUATION_RUNS;
const reports = (page: Page, name = "Reports") => page.getByRole("navigation", { name: "Evaluation workspaces", exact: true }).getByRole("link", { name, exact: true });
const attachment = (page: Page) => page.getByRole("combobox", { name: "Evidence attachment", exact: true });
const shard = (page: Page) => page.getByRole("textbox", { name: "Expected shard 1", exact: true });
const summary = (page: Page) => page.getByRole("textbox", { name: /^Completion summary/ });
const question = (page: Page) => page.getByRole("alertdialog");
const persisted = (page: Page) => page.getByRole("region", { name: "Persisted evidence report", exact: true });
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
const unloadBlocked = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

async function open(page: Page, url: string, query = `anchorKind=run&anchorId=${baseline}`) {
  await page.goto(`${url}/evaluations/reports?${query}`);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
}
async function openRoster(page: Page) {
  await page.locator("summary").filter({ hasText: "Declare an expected roster" }).click();
  await expect(shard(page)).toHaveValue("");
}
async function typeRoster(page: Page, text = "checkout-linux") {
  await openRoster(page);
  await shard(page).fill(text);
  await expect.poll(() => unloadBlocked(page)).toBe(true);
}
async function chooseFile(page: Page, name = "pays") {
  await expect(page.getByLabel("Report files", { exact: true })).toBeEnabled();
  await page.getByLabel("Report files", { exact: true }).setInputFiles({ name: "unit.xml", mimeType: "application/xml", buffer: Buffer.from(`<testsuite tests="1"><testcase name="${name}"/></testsuite>`) });
}
async function importReport(page: Page, retainRaw = false) {
  await chooseFile(page);
  if (retainRaw) await page.getByRole("checkbox", { name: /^Retain raw bytes/ }).check();
  await page.getByRole("button", { name: "Import reports", exact: true }).click();
  await expect(persisted(page)).toBeVisible();
  return param(page, "evidenceSet")!;
}
async function typeSummary(page: Page, text = "Checkout tests pass.") {
  await page.getByRole("checkbox", { name: "Enable completion observer on this browser" }).check();
  await summary(page).fill(text);
  await expect.poll(() => unloadBlocked(page)).toBe(true);
}
const cancel = (page: Page) => question(page).getByRole("button", { name: "Cancel", exact: true }).click();
const discard = (page: Page) => question(page).getByRole("button", { name: "Discard changes", exact: true }).click();

test.beforeEach(async ({ request, runPhantom: { url } }) => { await seedEvaluationRuns(request, url); });

test("the current Reports tab asks before it drops a roster, by mouse", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await typeRoster(page);
  await reports(page).click();
  await expect(question(page)).toContainText("Your unsaved expected roster will be lost.");
  await cancel(page);
  await expect(shard(page)).toHaveValue("checkout-linux");
  expect(param(page, "anchorId")).toBe(baseline);
  await reports(page).click();
  await discard(page);
  await expect(page).toHaveURL(`${url}/evaluations/reports`);
  await expect(question(page)).toHaveCount(0);
  // The discarded text must not come back, and the guard must still work afterwards.
  await page.goBack();
  await typeRoster(page, "second");
  await reports(page).click();
  await cancel(page);
  await expect(shard(page)).toHaveValue("second");
});

test("the current Reports tab asks before it drops a summary, by keyboard", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await importReport(page);
  await typeSummary(page);
  await reports(page).focus();
  await page.keyboard.press("Enter");
  await expect(question(page)).toContainText("Your unsaved completion summary will be lost.");
  await expect(question(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(question(page)).toHaveCount(0);
  await expect(reports(page)).toBeFocused();
  await expect(summary(page)).toHaveValue("Checkout tests pass.");
  await page.keyboard.press("Enter");
  await expect(question(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${url}/evaluations/reports`);
});

test("changing what a roster belongs to asks first", async ({ page, request, runPhantom: { url } }) => {
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }], "Checkout quality");
  const experiment = await startEvaluation(request, url, dataset, baseline, "Approved");
  await open(page, url);
  await typeRoster(page);
  await attachment(page).focus();
  await attachment(page).selectOption(rejected);
  await cancel(page);
  await expect(attachment(page)).toHaveValue(baseline);
  await expect(attachment(page)).toBeFocused();
  await expect(shard(page)).toHaveValue("checkout-linux");
  const type = page.getByRole("combobox", { name: "Context type", exact: true });
  await type.selectOption("experiment");
  await cancel(page);
  await expect(type).toHaveValue("run");
  await expect(shard(page)).toHaveValue("checkout-linux");
  await attachment(page).selectOption(rejected);
  await discard(page);
  await expect(attachment(page)).toHaveValue(rejected);
  await openRoster(page);
  await expect.poll(() => unloadBlocked(page)).toBe(false);
  await attachment(page).selectOption(repaired);
  await expect(attachment(page)).toHaveValue(repaired);
  await expect(question(page)).toHaveCount(0);

  await open(page, url, `anchorKind=experiment&anchorId=${experiment.id}`);
  await typeRoster(page);
  const source = page.getByRole("combobox", { name: "Inventory source", exact: true });
  await source.selectOption("dataset");
  await cancel(page);
  await expect(source).toHaveValue("attachment");
  await expect(shard(page)).toHaveValue("checkout-linux");
  await source.selectOption("dataset");
  await discard(page);
  await expect(source).toHaveValue("dataset");
  await openRoster(page);
});

test("leaving straight after typing still asks", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await openRoster(page);
  // One task in the page, so nothing scheduled for later can run between the typing and the click.
  const asked = await shard(page).evaluate((input: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "checkout-linux");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const warned = !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    [...document.querySelectorAll<HTMLElement>(".evaluation-navigation a")].find(link => link.textContent === "Reports")!.click();
    return warned;
  });
  expect(asked).toBe(true);
  await cancel(page);
  await expect(shard(page)).toHaveValue("checkout-linux");
});

test("Back within Reports asks before it drops a roster", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await reports(page).click();
  await expect(page).toHaveURL(`${url}/evaluations/reports`);
  await attachment(page).selectOption(rejected);
  await typeRoster(page);
  await page.goBack();
  await cancel(page);
  await expect(attachment(page)).toHaveValue(rejected);
  await expect(shard(page)).toHaveValue("checkout-linux");
  await page.goBack();
  await discard(page);
  await expect(attachment(page)).toHaveValue(baseline);
  await openRoster(page);
});

test("an import keeps typed work without asking, and choosing another report asks about the summary", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  const first = await importReport(page);
  await typeRoster(page);
  await typeSummary(page);

  await chooseFile(page, "refunds");
  await page.getByRole("button", { name: "Import reports", exact: true }).click();
  await expect.poll(() => [null, first].includes(param(page, "evidenceSet"))).toBe(false);
  await expect(persisted(page)).toBeVisible();
  await expect(question(page)).toHaveCount(0);
  await expect(shard(page)).toHaveValue("checkout-linux");
  await expect(summary(page)).toHaveValue("Checkout tests pass.");

  const saved = page.getByRole("combobox", { name: "Saved external report", exact: true });
  const second = param(page, "evidenceSet")!;
  await saved.selectOption(first);
  await expect(question(page)).toContainText("Your unsaved completion summary will be lost.");
  await cancel(page);
  await expect(saved).toHaveValue(second);
  await expect(summary(page)).toHaveValue("Checkout tests pass.");
  await saved.selectOption(first);
  await discard(page);
  await expect(saved).toHaveValue(first);
  await expect(summary(page)).toHaveValue("");
  await expect(shard(page)).toHaveValue("checkout-linux");

  // Saving the roster lets go of it.
  await page.getByRole("button", { name: "Save expected roster" }).click();
  await expect(page.getByText(/^Revision 1 · /)).toBeVisible();
  await expect(question(page)).toHaveCount(0);
  await reports(page).click();
  await expect(page).toHaveURL(`${url}/evaluations/reports`);
});

test("a failed import keeps the summary for the report chosen next", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  const first = await importReport(page);
  await typeSummary(page);
  await chooseFile(page, "refunds");
  await page.route(address => address.pathname === "/api/evaluations/evidence/imports", route => route.fulfill({ status: 503, json: { error: "Run Phantom is restarting" } }));
  await page.getByRole("button", { name: "Import reports", exact: true }).click();
  await expect(page.getByTestId("evidence-workspace").getByRole("alert")).toContainText("Run Phantom is restarting");
  expect(param(page, "evidenceSet")).toBeNull();
  expect(await unloadBlocked(page)).toBe(true);
  await page.getByRole("combobox", { name: "Saved external report", exact: true }).selectOption(first);
  await expect(summary(page)).toHaveValue("Checkout tests pass.");
  await expect(question(page)).toHaveCount(0);
});

test("a reparse keeps the summary, and choosing another revision asks first", async ({ page, request, runPhantom: { url } }) => {
  await open(page, url);
  const set = await importReport(page, true);
  await typeSummary(page);
  const statement = page.getByRole("textbox", { name: /^Linked statement/ });
  await statement.fill("All tests pass.");
  const reparse = page.getByRole("button", { name: "Reparse retained bytes", exact: true });
  const revision = page.getByRole("spinbutton", { name: "Evidence revision", exact: true });
  await reparse.click();
  await expect(revision).toHaveValue("2");
  await expect(question(page)).toHaveCount(0);
  await expect(summary(page)).toHaveValue("Checkout tests pass.");
  await expect(statement).toHaveValue("All tests pass.");

  await revision.focus();
  await page.keyboard.press("ArrowDown");
  await expect(question(page)).toContainText("Your unsaved completion summary will be lost.");
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  await expect(revision).toHaveValue("2");
  await expect(revision).toBeFocused();
  await expect(summary(page)).toHaveValue("Checkout tests pass.");
  await revision.fill("1");
  await discard(page);
  await expect(revision).toHaveValue("1");
  await expect(summary(page)).toHaveValue("");
  await expect(statement).toHaveValue("");
  await expect.poll(() => unloadBlocked(page)).toBe(false);

  // Reparsing drops the chosen revision from the address, which is part of the action and not a question.
  await revision.fill("2");
  await expect(revision).toHaveValue("2");
  expect(param(page, "evidenceRevision")).toBe("2");
  await summary(page).fill("Second summary.");
  await reparse.click();
  await expect.poll(() => param(page, "evidenceRevision")).toBeNull();
  await expect(revision).toHaveValue("3");
  await expect(question(page)).toHaveCount(0);
  await expect(summary(page)).toHaveValue("Second summary.");

  // Another client can remove content while the reader types. Reports are read again every five seconds.
  expect((await request.delete(`${url}/api/evaluations/evidence/sets/${set}/retention/normalized?revision=3`, { data: {} })).ok()).toBe(true);
  await expect(page.getByText(/^Normalized source content was removed\./)).toBeVisible({ timeout: 15_000 });
  await expect(summary(page)).toHaveValue("Second summary.");
});

for (const input of ["mouse", "keyboard"] as const) test(`Back and Forward keep a summary until the reader discards it, by ${input}`, async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await importReport(page);
  await reports(page).click();
  await expect(page).toHaveURL(`${url}/evaluations/reports`);
  await page.goBack();
  await typeSummary(page);
  const agree = async (name: string) => {
    const button = question(page).getByRole("button", { name, exact: true });
    if (input === "mouse") return button.click();
    if (name === "Discard changes") await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await page.keyboard.press("Enter");
  };
  await page.goForward();
  await agree("Cancel");
  await expect(question(page)).toHaveCount(0);
  await expect(summary(page)).toHaveValue("Checkout tests pass.");
  await page.goForward();
  await agree("Discard changes");
  await expect(page).toHaveURL(`${url}/evaluations/reports`);
  await page.goBack();
  await expect(summary(page)).toHaveValue("");
});

test("every control that moves a draft asks by keyboard", async ({ page, request, runPhantom: { url } }) => {
  const dataset = await createEvaluationDataset(request, url, [{ kind: "json" }], "Checkout quality");
  const experiment = await startEvaluation(request, url, dataset, baseline, "Approved");
  await open(page, url, `anchorKind=experiment&anchorId=${experiment.id}`);
  const first = await importReport(page);
  await chooseFile(page, "refunds");
  await page.getByRole("button", { name: "Import reports", exact: true }).click();
  await expect.poll(() => [null, first].includes(param(page, "evidenceSet"))).toBe(false);
  await expect(persisted(page)).toBeVisible();
  await typeRoster(page);
  await typeSummary(page);
  // Typing a letter selects the matching option without opening the native menu, which differs by platform.
  for (const [name, choose, lost] of [
    ["Context type", "Run", "expected roster and unsaved completion summary"],
    ["Evidence attachment", "Choose", "expected roster and unsaved completion summary"],
    ["Inventory source", "Frozen", "expected roster"],
    ["Saved external report", "Choose", "completion summary"],
  ]) {
    const select = page.getByRole("combobox", { name, exact: true }), before = await select.inputValue();
    await select.focus();
    await page.keyboard.type(choose);
    await expect(question(page)).toContainText(`Your unsaved ${lost} will be lost.`);
    await page.keyboard.press("Escape");
    await expect(question(page)).toHaveCount(0);
    await expect(select).toHaveValue(before);
    await expect(select).toBeFocused();
    await expect(shard(page)).toHaveValue("checkout-linux");
    await expect(summary(page)).toHaveValue("Checkout tests pass.");
  }
});

test("typed work survives a failed read, and goes when its run is deleted", async ({ page, request, runPhantom: { url } }) => {
  await open(page, url);
  await importReport(page);
  await typeRoster(page);
  await typeSummary(page);
  const inventories = (address: URL) => address.pathname === "/api/evaluations/evidence/inventories";
  await page.route(inventories, route => route.fulfill({ status: 503, json: { error: "Run Phantom is restarting" } }));
  const alert = page.getByTestId("evidence-workspace").getByRole("alert");
  await expect(alert).toContainText("Run Phantom is restarting");
  await expect(alert).toContainText("Your unsaved work is kept.");
  await expect(persisted(page)).toHaveCount(0);
  expect(await unloadBlocked(page)).toBe(true);
  await page.unroute(inventories);
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await expect(shard(page)).toHaveValue("checkout-linux");
  await expect(shard(page)).toBeVisible();
  await expect(summary(page)).toHaveValue("Checkout tests pass.");

  expect((await request.delete(`${url}/api/runs/${baseline}`)).ok()).toBe(true);
  await expect(alert).toContainText("not found");
  await expect(alert).not.toContainText("Your unsaved work is kept.");
  await expect.poll(() => unloadBlocked(page)).toBe(false);
});

test("a missing saved observation does not cost the reader an unfinished roster", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await importReport(page);
  await typeSummary(page);
  await page.getByRole("button", { name: "Inspect and retain observation" }).click();
  await expect(page.getByRole("region", { name: "Retained completion observation" })).toBeVisible();
  await typeRoster(page);
  const saved = (address: URL) => /^\/api\/evaluations\/claims\/reports\/./.test(address.pathname);
  await page.route(saved, route => route.fulfill({ status: 404, json: { error: "Completion report not found" } }));
  await expect(page.getByTestId("evidence-workspace").getByRole("alert")).toContainText("Your unsaved work is kept.");
  await page.unroute(saved);
  await page.getByRole("button", { name: "Refresh evidence", exact: true }).click();
  await expect(shard(page)).toHaveValue("checkout-linux");
});

test("a privacy clear drops unsaved report work without asking, even with the question open", async ({ page, request, runPhantom: { url } }) => {
  for (const asking of [false, true]) {
    if (asking) await seedEvaluationRuns(request, url);
    await open(page, url);
    await typeRoster(page);
    if (asking) {
      await reports(page).click();
      await expect(question(page)).toBeVisible();
    }
    expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
    await expect(page).toHaveURL(`${url}/evaluations/reports`);
    await expect(question(page)).toHaveCount(0);
    expect(await unloadBlocked(page)).toBe(false);
  }
});

test("chosen report files ask before they are dropped, and not once imported", async ({ page, runPhantom: { url } }) => {
  await open(page, url);
  await chooseFile(page);
  await page.getByRole("textbox", { name: "Shard claim 1" }).fill("linux");
  await attachment(page).selectOption(rejected);
  await expect(question(page)).toContainText("Your chosen report files will be lost.");
  await cancel(page);
  await expect(page.getByRole("textbox", { name: "Shard claim 1" })).toHaveValue("linux");
  await page.getByRole("button", { name: "Import reports", exact: true }).click();
  await expect(persisted(page)).toBeVisible();
  await attachment(page).selectOption(rejected);
  await expect(attachment(page)).toHaveValue(rejected);
  await expect(question(page)).toHaveCount(0);
});

test("an unfinished finding review asks before it is left, and survives a failed read", async ({ page, runPhantom: { url } }) => {
  await page.goto(`${url}/evaluations/reports/findings?anchorKind=run&anchorId=${baseline}`);
  await page.locator("summary").filter({ hasText: "Review an exact rename" }).click();
  const reason = page.getByRole("textbox", { name: "Mapping review reason", exact: true });
  await reason.fill("Moved in the refund change.");
  await expect.poll(() => unloadBlocked(page)).toBe(true);
  for (const leave of [
    () => page.getByRole("combobox", { name: "Finding attachment", exact: true }).selectOption(rejected),
    () => reports(page).click(),
    () => page.getByRole("navigation", { name: "Reports", exact: true }).getByRole("link", { name: "External reports" }).click(),
  ]) {
    await leave();
    await expect(question(page)).toContainText("Your unsaved mapping review will be lost.");
    await cancel(page);
    await expect(reason).toHaveValue("Moved in the refund change.");
  }
  const batches = (address: URL) => address.pathname === "/api/evaluations/findings/batches";
  await page.route(batches, route => route.fulfill({ status: 503, json: { error: "Run Phantom is restarting" } }));
  await expect(page.getByTestId("finding-workspace").getByRole("alert")).toContainText("Run Phantom is restarting");
  await page.unroute(batches);
  await page.getByRole("button", { name: "Reload authorized findings", exact: true }).click();
  await expect(reason).toBeEnabled();
  await expect(reason).toHaveValue("Moved in the refund change.");
  await page.getByRole("combobox", { name: "Finding attachment", exact: true }).selectOption(rejected);
  await discard(page);
  await expect(page.getByRole("combobox", { name: "Finding attachment", exact: true })).toHaveValue(rejected);
  await expect(reason).toHaveValue("");
});

for (const width of [1440, 390]) test(`a refused save says to copy the edits before reloading at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const revision = await createEvaluationDataset(request, url, [{ kind: "json" }], "Checkout quality");
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}`);
  const name = page.getByRole("textbox", { name: "Case name", exact: true });
  await name.fill("My long rewrite");
  const other = await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: { expectedVersion: revision.version,
    cases: [{ id: revision.cases[0].id, name: "Saved elsewhere", sourceRunId: baseline, rules: [{ kind: "json" }] }] } });
  expect(other.ok()).toBe(true);
  const newer = await other.json() as DatasetRevision;
  await page.getByRole("button", { name: "Save new revision", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Dataset changed; reload before saving");
  const advice = page.getByText("Your edits are still here but not saved. Copy what you need first, because reloading or refreshing discards them.");
  await expect(advice).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(page.getByText(`Revision ${newer.version} was saved elsewhere.`, { exact: false })).toBeVisible();
  await expect(name).toHaveValue("My long rewrite");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(question(page)).toContainText("You have unsaved changes to this dataset.");
  await cancel(page);
  await expect(name).toHaveValue("My long rewrite");
  await page.screenshot({ path: info.outputPath(`conflict-${width}.png`) });
});
