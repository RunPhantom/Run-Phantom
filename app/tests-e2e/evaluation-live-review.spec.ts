import type { Page } from "@playwright/test";
import type { StandingCheck } from "../../src/evaluations/standing-protocol";
import { captureLive, createLiveCheck, liveRunId, settled } from "./evaluation-w3-f-fixture";
import { expect, test } from "./fixtures";

const live = (url: string) => `${url}/evaluations/live`, REVIEW = "Review every new run";
const card = (page: Page) => page.getByRole("article", { name: REVIEW, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth && [...document.querySelectorAll(".evaluation-workspace, .live-dialog")].every(node => node.scrollWidth <= node.clientWidth));
const problem = { tool: "issue_refund", message: "connection refused" };

test("review every new run: made by keyboard from the empty page, it names the problem of a new run and leads to its review", async ({ page, request, runPhantom: { url } }) => {
  await captureLive(request, url, [{ id: "old", refunds: 0, failing: problem }]);
  await page.goto(live(url));
  const open = page.getByRole("button", { name: REVIEW, exact: true });
  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "New live check" });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("radio", { name: /Review every new run/ })).toBeChecked();
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(REVIEW);
  await expect(dialog.getByRole("group", { name: "What the model judge may do" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Try it on the last 100 runs" }).press("Enter");
  await expect(dialog.getByText("Of the last 1 run: 0 pass, 1 fail.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: /Open the newest failure/ })).toHaveAttribute("href", `/runs/${liveRunId("old")}?review=open`);
  await dialog.getByRole("button", { name: "Start checking" }).press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await (await request.get(`${url}/api/evaluations/standing-checks`)).json()).toMatchObject([{ name: REVIEW, agent: null, rules: [{ kind: "review", askModel: false }] }]);

  await captureLive(request, url, [{ id: "new", input: "Cancel my order", refunds: 0, failing: problem }]);
  const row = card(page).getByRole("listitem").filter({ has: page.getByRole("link", { name: "Cancel my order", exact: true }) });
  await expect(row).toContainText("issue_refund failed", { timeout: 15_000 });
  const reason = (await row.locator(".live-reasons").innerText()).split(". ")[0];
  await row.getByRole("link", { name: "Cancel my order", exact: true }).press("Enter");
  await expect(page).toHaveURL(`${url}/runs/${liveRunId("new")}?review=open`);
  await expect(page.getByRole("dialog", { name: "Review of this run" }).getByRole("region", { name: "Problems" })).toContainText(reason);
});

test("review every new run: a model is asked only after limits and a yes, and both stay editable", async ({ page, request, runPhantom: { url } }) => {
  await page.goto(live(url));
  await page.getByRole("button", { name: REVIEW, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New live check" }), limits = dialog.getByRole("group", { name: "What the model judge may do" });
  await dialog.getByRole("checkbox", { name: /Ask a model as well/ }).press("Space");
  await expect(limits).toContainText("One run takes one call, or two when the model reports a problem.");
  await expect(limits.getByRole("checkbox")).not.toBeChecked();
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(limits.getByRole("status")).toHaveText("No OpenAI key is saved, so the model cannot answer yet. Add one in Settings.");
  await expect(dialog.getByRole("alert")).toHaveText("Tick the box that says what the model gets to read.");
  await limits.getByRole("checkbox", { name: /Send the user’s messages, .* to OpenAI.* sent once more/ }).check();
  await limits.getByLabel("Most calls per day").fill("1");
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The calls for each day must be a whole number from 2 to 400.");
  await limits.getByLabel("Most calls per day").fill("20");
  for (const width of [1440, 390]) { await page.setViewportSize({ width, height: 900 }); expect(await fits(page)).toBe(true); }
  await dialog.getByRole("button", { name: "Start checking" }).click();
  await expect(dialog).toHaveCount(0);
  const read = async () => (await (await request.get(`${url}/api/evaluations/standing-checks`)).json() as StandingCheck[])[0];
  expect(await read()).toMatchObject({ rules: [{ kind: "review", askModel: true }], judging: { samplePercent: 100, maxCallsPerDay: 20, maxCostUsdPerDay: 0.5 } });
  await expect(card(page)).toContainText("A model judges every run");
  await expect(card(page).getByRole("list", { name: "A run passes when" })).toHaveText("The review finds no problem, and neither does the model");

  await card(page).getByRole("button", { name: `Edit ${REVIEW}` }).click();
  const edit = page.getByRole("dialog", { name: "Edit live check" });
  await expect(edit.getByRole("radio")).toHaveCount(0);
  await expect(edit.getByRole("checkbox", { name: /Send the user/ })).toBeChecked();
  await edit.getByRole("checkbox", { name: /Ask a model as well/ }).uncheck();
  await edit.getByRole("button", { name: "Save changes" }).click();
  await expect(edit).toHaveCount(0);
  const saved = await read();
  expect(saved.rules).toEqual([{ kind: "review", askModel: false }]);
  expect(saved).not.toHaveProperty("judging");
});

test("review every new run: the choice in New live check keeps your own checks and your own name", async ({ page, request, runPhantom: { url } }) => {
  await createLiveCheck(request, url, { rules: [{ kind: "errors", max: 0 }] });
  await page.goto(live(url));
  await page.getByRole("button", { name: "New live check" }).click();
  const dialog = page.getByRole("dialog", { name: "New live check" }), name = dialog.getByLabel("Name", { exact: true }), own = dialog.getByRole("radio", { name: /My own checks/ });
  await expect(own).toBeChecked();
  await dialog.getByRole("button", { name: "Add a check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /valid JSON/ }).click();
  await expect(dialog.getByRole("group", { name: "Check 2" })).toBeVisible();
  await own.focus();
  await page.keyboard.press("ArrowUp");
  await expect(dialog.getByRole("radio", { name: /Review every new run/ })).toBeChecked();
  await expect(name).toHaveValue(REVIEW);
  await expect(dialog.getByRole("button", { name: "Add a check" })).toHaveCount(0);
  await page.keyboard.press("ArrowDown");
  await expect(name).toHaveValue("");
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  await name.fill("Mine");
  await dialog.getByRole("radio", { name: /Review every new run/ }).check();
  await expect(name).toHaveValue("Mine");
});

for (const theme of ["light", "dark"] as const) test(`review every new run: a result of the model reads well at 1440 and 390 pixels in ${theme}`, async ({ page, request, runPhantom: { url } }, info) => {
  await page.addInitScript(value => { localStorage.setItem("runphantom:theme", value); }, theme);
  await page.goto(live(url));
  for (const width of [1440, 390]) { await page.setViewportSize({ width, height: 900 }); await expect(page.getByRole("button", { name: REVIEW, exact: true })).toBeVisible(); expect(await fits(page)).toBe(true); await page.screenshot({ path: info.outputPath(`empty-${width}.png`) }); }
  await page.getByRole("button", { name: REVIEW, exact: true }).click();
  await page.getByRole("checkbox", { name: /Ask a model as well/ }).check();
  for (const width of [1440, 390]) { await page.setViewportSize({ width, height: 900 }); expect(await fits(page)).toBe(true); await page.screenshot({ path: info.outputPath(`dialog-${width}.png`) }); }
  const { id } = await createLiveCheck(request, url, { name: REVIEW, rules: [{ kind: "review", askModel: true }], judging: { samplePercent: 1, maxCallsPerDay: 5, maxCostUsdPerDay: 0.1 } });
  await captureLive(request, url, [{ id: "left-out", input: "Cancel my order and send me the invoice" }]);
  await settled(request, url, id);
  // No model is asked in this test, so its answer is put into the response.
  await page.route(`**/api/evaluations/standing-checks/${id}/trend?*`, async route => {
    const response = await route.fetch(), trend = await response.json() as Record<string, unknown>;
    const result = { source: "llm", evaluatorVersion: "review:1", score: null, expected: null, spanIds: [], redacted: false, truncated: false };
    const run = { runId: liveRunId("left-out"), runName: "Support agent", checkedAt: Date.now(), startedAt: Date.now(), notFinished: false };
    const failed = { ...run, status: "fail", checks: [{ ...result, status: "fail", actual: "Part of the request was left out", reason: "Part of the request was left out. The invoice is not mentioned. And 1 more problem." }] };
    await route.fulfill({ response, json: { ...trend, recent: [failed], recentFailures: [failed] } });
  });
  await page.goto(live(url));
  await expect(card(page).getByRole("listitem").filter({ hasText: "Support agent" })).toContainText("Part of the request was left out. The invoice is not mentioned. And 1 more problem.");
  for (const width of [1440, 390]) { await page.setViewportSize({ width, height: 900 }); await expect.poll(() => fits(page)).toBe(true); await page.screenshot({ path: info.outputPath(`result-${width}.png`), fullPage: true }); }
});
