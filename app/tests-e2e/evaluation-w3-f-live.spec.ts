import type { Page } from "@playwright/test";
import type { StandingCheck } from "../../src/evaluations/standing-protocol";
import { captureLive, createLiveCheck, liveRunId, settled } from "./evaluation-w3-f-fixture";
import { expect, test } from "./fixtures";

const live = (url: string) => `${url}/evaluations/live`;
const card = (page: Page, name: string) => page.getByRole("article", { name, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth && [...document.querySelectorAll(".evaluation-workspace, .live-dialog")].every(node => node.scrollWidth <= node.clientWidth));

test("live checks: a check made by keyboard tries old runs, then catches a new failing run on its own", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "old-1" }, { id: "old-2", failing: { tool: "issue_refund", message: "connection refused" } }, { id: "old-3", unfinished: true }]);
  await page.goto(live(url));
  await page.getByRole("button", { name: "New live check" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "New live check" });
  await dialog.getByRole("button", { name: "Start checking" }).press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText("Give this check a name.");
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.type("No step fails");
  await dialog.getByRole("button", { name: "Try it on the last 100 runs" }).press("Enter");
  await expect(dialog.getByRole("status").last()).toContainText("Of the last 3 runs: 1 pass, 1 fail, 1 did not finish.");
  await expect(dialog.getByRole("link", { name: /Open the newest failure/ })).toHaveAttribute("href", `/runs/${liveRunId("old-2")}`);
  await dialog.getByLabel("Name", { exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  const [saved] = await (await request.get(`${url}/api/evaluations/standing-checks`)).json() as StandingCheck[];
  expect(saved.rules).toEqual([{ kind: "errors", max: 0 }]);
  const check = card(page, "No step fails");
  await expect(check).toContainText("0 failed today");
  await expect(check).toContainText("0 passed");

  await captureLive(request, url, [{ id: "new-ok" }, { id: "new-bad", input: "Cancel my order", failing: { tool: "cancel_order", message: "connection refused" } }]);
  await expect(check.getByRole("link", { name: "Cancel my order", exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(check).toContainText("1 failed today");
  await expect(check.getByRole("link", { name: "Create regression case from Cancel my order" })).toHaveAttribute("href", `/evaluations/cases/new?runId=${liveRunId("new-bad")}`);
  await expect(check.getByRole("link", { name: "Send Cancel my order to review" })).toHaveAttribute("href", `/review-queues?runId=${liveRunId("new-bad")}`);
  await check.getByRole("button", { name: "Show all recent runs" }).press("Enter");
  await expect(check.getByRole("region", { name: "Latest runs" }).getByRole("listitem").filter({ hasText: "Passed" })).toHaveCount(1);
  await check.getByRole("button", { name: "View as table" }).click();
  await expect(check.getByRole("row").last()).toContainText("11");
});

test("live checks: the picker offers the names of the latest run, and an unfinished check stops the save", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "twice", refunds: 2 }]);
  await page.goto(live(url));
  await page.getByRole("button", { name: "New live check" }).click();
  const dialog = page.getByRole("dialog", { name: "New live check" });
  await dialog.getByLabel("Name", { exact: true }).fill("One refund");
  await dialog.getByRole("button", { name: "Add a check" }).press("Enter");
  const picker = page.getByRole("dialog", { name: "Add a check" });
  await page.keyboard.type("twice");
  await page.keyboard.press("Enter");
  await expect(picker).toHaveCount(0);
  const added = dialog.getByRole("group", { name: "Check 2" });
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Finish check 2 or remove it." })).toBeVisible();
  await expect(added.locator("datalist option[value='issue_refund']")).toHaveCount(1);
  await added.getByLabel("Tool", { exact: true }).fill("issue_refund");
  await dialog.getByRole("button", { name: "Try it on the last 100 runs" }).click();
  await expect(dialog.getByText("Of the last 1 run: 0 pass, 1 fail.")).toBeVisible();
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, "One refund").getByRole("list", { name: "A run passes when" })).toContainText("issue_refund is called at most once");
  await captureLive(request, url, [{ id: "again", refunds: 2 }]);
  await expect(card(page, "One refund")).toContainText("issue_refund was called 2 times. The limit is 1.", { timeout: 15_000 });
});

test("live checks: a check can be paused, changed and deleted, and each says what happens to its numbers", async ({ page, request, runPhantom: { url } }) => {
  const { id } = await createLiveCheck(request, url, { rules: [{ kind: "errors", max: 0 }] });
  await captureLive(request, url, [{ id: "one" }]);
  await settled(request, url, id);
  await page.goto(live(url));
  const check = card(page, "No step fails"), power = check.getByRole("switch", { name: "Check new runs with No step fails" });
  await expect(check).toContainText("1 passed");
  await power.press("Space");
  await expect(power).toHaveAttribute("aria-checked", "false");
  await expect(check).toContainText("Runs since then are not checked.");
  await power.press("Space");
  await expect(power).toHaveAttribute("aria-checked", "true");
  await expect(check).toContainText("1 run from before is not included.");

  await check.getByRole("button", { name: "Edit No step fails" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit live check" });
  await dialog.getByLabel("Name", { exact: true }).fill("Clean run");
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Clean run");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(card(page, "Clean run")).toBeVisible();

  // Someone else changed it in the meantime.
  await card(page, "Clean run").getByRole("button", { name: "Edit Clean run" }).click();
  const [current] = await (await request.get(`${url}/api/evaluations/standing-checks`)).json() as StandingCheck[];
  expect((await request.put(`${url}/api/evaluations/standing-checks/${id}`, { data: { name: "Clean run", agent: "support-agent", rules: current.rules, enabled: true, expectedRevision: current.revision } })).ok()).toBe(true);
  await dialog.getByLabel("Name", { exact: true }).fill("Mine");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByRole("alert")).toContainText("changed in another window");
  await page.reload();
  await card(page, "Clean run").getByRole("button", { name: "Delete Clean run" }).click();
  await page.getByRole("alertdialog", { name: "Delete “Clean run”?" }).getByRole("button", { name: "Delete check" }).click();
  await expect(page.getByRole("heading", { name: "Find out when a run goes wrong, without looking" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New live check" })).toBeFocused();
});

test("repeated errors: a pattern marked as fixed comes back with the next run that fails the same way", async ({ page, request, runPhantom: { url } }) => {
  const refused = { tool: "issue_refund", message: "connection refused", type: "ConnectError" }, now = Date.now();
  await captureLive(request, url, [{ id: "a", at: now - 60_000, failing: refused }, { id: "b", at: now - 50_000, failing: refused }, { id: "c", at: now - 40_000, agent: "code-agent", failing: { tool: "deploy", message: "disk full" } }, { id: "d", failing: { tool: "login", message: "password hunter2 rejected" } }]);
  await page.goto(`${live(url)}/patterns`);
  const list = page.getByRole("list", { name: "Error patterns" }), row = list.getByRole("listitem").filter({ hasText: "connection refused" });
  await expect(row).toContainText("2 runs");
  await expect(page.getByText("1 run was not grouped.")).toBeVisible();
  expect(await page.locator("body").innerText()).not.toContain("hunter2");
  await row.getByRole("button", { name: "Mark as fixed: connection refused" }).press("Enter");
  await expect(row.getByText("Fixed", { exact: true })).toBeVisible();
  // A captured run takes 0.9 seconds, and only one that started after the mark counts as a return.
  const marked = Date.now();
  await expect.poll(() => Date.now() - marked).toBeGreaterThan(1_000);
  await captureLive(request, url, [{ id: "e", at: Date.now() - 900, failing: refused }]);
  await expect(row.getByText("Came back", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(row).toContainText("3 runs");

  await page.getByRole("radio", { name: "Came back 1" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await page.reload();
  await expect(page.getByRole("radio", { name: "Came back 1" })).toHaveAttribute("aria-checked", "true");
  await row.getByRole("link", { name: "connection refused" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "connection refused" })).toBeFocused();
  await expect(page.getByText("Same error pattern in 3 runs in the last 7 days")).toBeVisible();
  await page.getByRole("region", { name: "Runs", exact: true }).getByRole("link", { name: "Refund order 4471, please.", exact: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`/runs/${liveRunId("e")}`));
  await page.goto(`${live(url)}/patterns/${"0".repeat(64)}`);
  await expect(page.getByRole("heading", { name: "This error is not in this period" })).toBeVisible();
});

test("live checks: a failed load keeps the page usable, and a clear empties it", async ({ page, request, runPhantom: { url } }) => {
  const { id } = await createLiveCheck(request, url, { rules: [{ kind: "errors", max: 0 }] });
  await captureLive(request, url, [{ id: "bad", failing: { tool: "issue_refund", message: "connection refused" } }]);
  await settled(request, url, id);
  await page.route("**/trend?*", route => route.fulfill({ status: 500, json: { error: "Evaluation request failed" } }));
  await page.goto(live(url));
  const check = card(page, "No step fails");
  await expect(check.getByRole("alert")).toContainText("Could not load the results.", { timeout: 20_000 });
  await page.unroute("**/trend?*");
  await check.getByRole("button", { name: "Try again" }).click();
  await expect(check).toContainText("1 failed today");
  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  await expect(page.getByRole("heading", { name: "Find out when a run goes wrong, without looking" })).toBeVisible();
  await expect(check).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) test(`live checks: long names fit at 1440 and 390 pixels in ${theme}`, async ({ page, request, runPhantom: { url } }, info) => {
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  const name = `Never${"VeryLongUnbrokenWord".repeat(5)}`;
  const { id } = await createLiveCheck(request, url, { name, rules: [{ kind: "errors", max: 0 }, { kind: "output", operation: "contains", value: "x".repeat(300) }] });
  await captureLive(request, url, [{ id: "long", input: "y".repeat(400), agent: "z".repeat(100), failing: { tool: "q".repeat(100), message: "connection refused" } }]);
  await settled(request, url, id);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(live(url));
    await expect(card(page, name)).toContainText("1 failed today");
    expect(await fits(page)).toBe(true);
    await page.screenshot({ path: info.outputPath(`live-${width}-${theme}.png`), fullPage: true });
    await card(page, name).getByRole("button", { name: `Edit ${name}` }).click();
    await expect(page.getByRole("dialog", { name: "Edit live check" })).toBeVisible();
    expect(await fits(page)).toBe(true);
    await page.goto(`${live(url)}/patterns`);
    const link = page.getByRole("link", { name: "connection refused" });
    await expect(link).toBeVisible();
    expect(await fits(page)).toBe(true);
    await link.click();
    await expect(page.getByRole("heading", { level: 1, name: "connection refused" })).toBeVisible();
    expect(await fits(page)).toBe(true);
  }
});

test("live checks: a check that asks a model needs a share, a limit and a yes, and keeps them", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "old" }]);
  await page.goto(live(url));
  await page.getByRole("button", { name: "New live check" }).click();
  const dialog = page.getByRole("dialog", { name: "New live check" });
  await dialog.getByLabel("Name", { exact: true }).fill("Polite answers");
  await expect(dialog.getByRole("group", { name: "What the model judge may do" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add a check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /A model judges the response/ }).click();
  const limits = dialog.getByRole("group", { name: "What the model judge may do" });
  await dialog.getByRole("textbox", { name: /Requirement 1/ }).fill("The reply is polite");
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Tick the box" })).toBeVisible();
  await limits.getByLabel("Runs to check").selectOption("10");
  await limits.getByLabel("Most it may cost per day (USD)").fill("0.25");
  await limits.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Try it on the last 100 runs" }).click();
  await expect(dialog.getByText("The model was not asked, so only the other checks are counted.")).toBeVisible();
  for (const width of [1440, 390]) { await page.setViewportSize({ width, height: 900 }); expect(await fits(page)).toBe(true); }
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog).toHaveCount(0);
  const read = async () => (await (await request.get(`${url}/api/evaluations/standing-checks`)).json() as StandingCheck[])[0];
  expect((await read()).judging).toEqual({ samplePercent: 10, maxCallsPerDay: 200, maxCostUsdPerDay: 0.25 });
  const check = card(page, "Polite answers");
  await expect(check).toContainText("A model judges 10% of the runs");
  await expect(check).toContainText("Model judge today: $0.00 of $0.2500 and 0 of 200 calls.");
  await check.getByRole("switch").click();
  await expect(check.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  expect(await read()).toMatchObject({ enabled: false, judging: { samplePercent: 10 } });
  await check.getByRole("button", { name: "Edit Polite answers" }).click();
  await expect(page.getByRole("dialog", { name: "Edit live check" }).getByRole("checkbox", { name: /Send .* to OpenAI/ })).toBeChecked();
});

test("live checks: a check on declared tool input is added without filling anything in", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "plain" }]);
  await page.goto(live(url));
  await page.getByRole("button", { name: "New live check" }).click();
  const dialog = page.getByRole("dialog", { name: "New live check" });
  await dialog.getByLabel("Name", { exact: true }).fill("Tool calls are valid");
  await dialog.getByRole("button", { name: "Remove" }).or(dialog.getByRole("button", { name: /^Remove/ })).first().click();
  await dialog.getByRole("button", { name: "Add a check" }).click();
  const picker = page.getByRole("dialog", { name: "Add a check" });
  await page.keyboard.type("schema tool");
  await picker.getByRole("button", { name: /Tool calls fit what the tool declares/ }).click();
  await dialog.getByRole("button", { name: "Try it on the last 100 runs" }).click();
  await expect(dialog.getByRole("status").last()).toContainText("Of the last 1 run: 0 pass, 0 fail");
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, "Tool calls are valid")).toContainText("Every tool call fits what the tool declares");
  const [saved] = await (await request.get(`${url}/api/evaluations/standing-checks`)).json() as StandingCheck[];
  expect(saved.rules).toEqual([{ kind: "toolInput" }]);
});

test("live checks: similar text is compared in percent, and an empty text cannot be saved", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "plain" }]);
  await page.goto(live(url));
  await page.getByRole("button", { name: "New live check" }).click();
  const dialog = page.getByRole("dialog", { name: "New live check" });
  await dialog.getByLabel("Name", { exact: true }).fill("Close to the reference");
  await dialog.getByRole("button", { name: "Add a check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /similar to some text/ }).click();
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog).toContainText("Enter the text to look for.");
  await dialog.getByLabel("Text", { exact: true }).fill("Your refund is on its way.");
  await dialog.getByLabel("Lowest similarity in percent").fill("70");
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog).toHaveCount(0);
  const [saved] = await (await request.get(`${url}/api/evaluations/standing-checks`)).json() as StandingCheck[];
  expect(saved.rules).toContainEqual({ kind: "value", from: { in: "response" }, test: { is: "similar", text: "Your refund is on its way.", min: 70 } });
});

test("live checks: a failure shows the question of the run, the requirement and what the judge said", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "rude", input: "Cancel my order" }]);
  await expect.poll(async () => (await request.patch(`${url}/api/runs/${liveRunId("rude")}`, { data: { name: "Support agent" } })).status()).toBe(200);
  const { id } = await createLiveCheck(request, url, { name: "Polite", judging: { samplePercent: 100, maxCallsPerDay: 5, maxCostUsdPerDay: 0.1 },
    rules: [{ kind: "rubric", provider: "openai", model: "gpt-5.4-nano", rubric: "Requirements", threshold: 1, requirements: [{ id: "r1", text: "The reply is polite." }, { id: "r2", text: "The reply is short." }] }] });
  // No model is asked in this test, so its answer is put into the response.
  await page.route(`**/api/evaluations/standing-checks/${id}/trend?*`, async route => {
    const response = await route.fetch(), trend = await response.json() as Record<string, unknown>;
    const run = { runId: liveRunId("rude"), runName: "Support agent", status: "fail", checkedAt: Date.now(), startedAt: Date.now(), notFinished: false, checks: [{ status: "fail", source: "llm", evaluatorVersion: "rubric:3", score: 0.5,
      reason: "1 of 2 requirements met. Not met: r1.", actual: null, expected: null, spanIds: [], redacted: false, truncated: false,
      requirements: [{ id: "r1", met: "no", note: "It calls the customer lazy.", spanId: null }, { id: "r2", met: "yes", note: "One sentence.", spanId: null }] }] };
    await route.fulfill({ response, json: { ...trend, recent: [run], recentFailures: [run] } });
  });
  await page.goto(live(url));
  const row = card(page, "Polite").getByRole("listitem").filter({ has: page.getByRole("link", { name: "Support agent", exact: true }) });
  await expect(row).toContainText("Cancel my order");
  await expect(row).toContainText("Not met: The reply is polite. The judge said: It calls the customer lazy.");
  await expect(row).not.toContainText("The reply is short");
  for (const width of [1440, 390]) { await page.setViewportSize({ width, height: 900 }); await expect.poll(() => fits(page)).toBe(true); }
});
