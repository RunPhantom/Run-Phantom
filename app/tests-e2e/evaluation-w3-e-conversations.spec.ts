import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { ConversationRecord } from "../../src/evaluations/conversation-protocol";
import type { PlayedConversationRequest, ScenarioV2 } from "../../src/evaluations/protocol";
import { correct, exportTurn, fits, refund, saveConversation, withAgent, type AgentTurn } from "./evaluation-w3-e-fixture";
import { expect, test } from "./fixtures";

test.skip(process.platform === "win32", "Calling a local agent requires POSIX file ownership.");
test.use({ viewport: { width: 1440, height: 900 } });

// The "Desktop Chrome" profile says that it runs on Windows, whatever the machine is, so the app waits for Ctrl.
test.describe("on a Mac", () => {
  test.use({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36" });
  test("Command+S saves a conversation", async ({ page, request, runPhantom }) => {
    const { scenarioId } = await saveConversation(request, runPhantom.url); await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
    await page.getByLabel("User says, turn 1").fill("Typed on a Mac"); await page.keyboard.press("Control+s");
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled(); await expect(page.getByText(/^Saved as revision/)).toHaveCount(0);
    await page.keyboard.press("Meta+s");
    await expect(page.getByText("Saved as revision 2.")).toBeVisible();
  });
});

const result = (page: Page) => page.getByRole("region", { name: "Result", exact: true });
const verdict = (page: Page) => result(page).locator(".conversation-outcome");
const consent = "My agent may change real data during this conversation. I accept that.";
async function play(page: Page) {
  await page.getByRole("button", { name: "Play conversation" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("support-agent");
  await expect(dialog.getByRole("button", { name: /^Send/ })).toBeDisabled();
  await dialog.getByLabel(consent).check();
  await dialog.getByRole("button", { name: /^Send/ }).click();
  await expect(dialog).toHaveCount(0);
}

test("write a conversation, play it and see the early refund stop it", async ({ page, runPhantom }, testInfo) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, ({ conversationTurn: { index } }) => index === 1 ? { ...correct[1], tools: ["issue_refund"] } : correct[index], async calls => {
    await page.goto(`${runPhantom.url}/evaluations/conversations`);
    await expect(page.getByRole("heading", { name: "Play the same conversation after every change." })).toBeVisible();
    await fits(page); await page.screenshot({ path: testInfo.outputPath("list-empty.png"), animations: "disabled" });
    await page.getByRole("link", { name: "Write a conversation" }).click();
    await expect(page.getByRole("heading", { name: "New conversation" })).toBeFocused();
    await page.getByLabel("Name", { exact: true }).fill(refund.name);
    for (const [index, turn] of refund.turns.entries()) {
      if (index) { await page.getByRole("button", { name: "Add turn" }).click(); await expect(page.getByLabel("User says").nth(index)).toBeFocused(); }
      await page.getByLabel("User says").nth(index).fill(turn.user);
    }
    const second = page.getByRole("list", { name: "Script" }).locator("> li").nth(1);
    await second.getByRole("radio", { name: "Contains" }).click();
    await second.getByLabel("Text in the reply of turn 2").fill("$129");
    await second.getByRole("button", { name: "No tool is called" }).click();
    await expect(second.getByRole("list", { name: "Checks, turn 2" })).toContainText("No tool is called");
    const third = page.getByRole("list", { name: "Script" }).locator("> li").nth(2);
    await third.getByRole("button", { name: "Add check" }).click();
    const picker = page.getByRole("dialog", { name: "Add a check" });
    await picker.getByLabel("Search checks").fill("judge"); await expect(picker.getByText(/No check matches/)).toBeVisible();
    await picker.getByLabel("Search checks").fill(""); await picker.getByRole("button", { name: /^A tool is called At least once/ }).click();
    await page.keyboard.type("issue_refund"); await third.getByRole("button", { name: "Done", exact: true }).click();
    // A name that was typed but not added is pointed out, never dropped.
    await page.getByRole("button", { name: "Save and play" }).click();
    await expect(page.getByRole("alert").first()).toContainText("Turn 3: Add the tool “issue_refund” or clear it."); await expect(third.getByLabel("Another tool")).toBeFocused();
    await page.keyboard.press("Enter"); await expect(third.getByRole("list", { name: "Checks, turn 3" })).toContainText("issue_refund is called");
    await page.screenshot({ path: testInfo.outputPath("editor.png"), fullPage: true });

    await page.getByRole("button", { name: "Save and play" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("up to 3 messages from revision 1");
    await expect(dialog.getByRole("button", { name: "Send up to 3 messages" })).toBeDisabled();
    expect(calls).toHaveLength(0);
    await dialog.getByLabel(consent).check();
    await page.screenshot({ path: testInfo.outputPath("play-dialog.png") });
    await dialog.getByRole("button", { name: "Send up to 3 messages" }).click();
    await expect(verdict(page)).toContainText("Running");
    await page.screenshot({ path: testInfo.outputPath("running.png") });
    await expect(verdict(page)).toContainText("Failed", { timeout: 20_000 });
    await expect(verdict(page)).toContainText("A check failed at turn 2. Turn 3 was not sent.");
    const turns = result(page).getByRole("list", { name: "Conversation" }).locator("> li");
    await expect(turns.nth(0)).toContainText("Passed"); await expect(turns.nth(2)).toContainText("Not sent");
    await expect(turns.nth(1).getByRole("list", { name: "Checks of turn 2" }).locator("li").first()).toContainText("No tool is called");
    await expect(turns.nth(1).getByRole("link", { name: "Open the run of turn 2" })).toHaveAttribute("href", /\/runs\/[0-9a-f]{32}/);
    expect(calls).toHaveLength(2);
    await fits(page); await page.screenshot({ path: testInfo.outputPath("failed.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 }); await fits(page); await page.screenshot({ path: testInfo.outputPath("script-390.png") }); await page.getByRole("button", { name: "Failed See the result" }).click(); await expect(result(page).getByRole("heading", { name: "Result", exact: true })).toBeFocused(); await expect(verdict(page)).toBeInViewport(); await page.screenshot({ path: testInfo.outputPath("failed-390.png") });
    await page.getByRole("link", { name: "Conversations", exact: true }).first().click();
    await expect(page.getByRole("row", { name: /Refund needs a confirmation/ })).toContainText("Failed");
    await fits(page); await page.screenshot({ path: testInfo.outputPath("list-390.png") });
  });
});

test("a good agent passes, an edit makes revision 2, and the old result still shows revision 1", async ({ page, request, runPhantom }, testInfo) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, ({ conversationTurn: { index } }) => correct[index], async calls => {
    const { scenarioId } = await saveConversation(request, runPhantom.url);
    await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
    await expect(result(page)).toContainText("Not played yet");
    await play(page);
    await expect(verdict(page)).toContainText("All 3 turns passed.", { timeout: 30_000 });
    expect(new Set(calls.map(call => call.conversationId)).size).toBe(1);
    expect(calls[2].messages.map(message => message.content)).toEqual([refund.turns[0].user, correct[0].reply, refund.turns[1].user, correct[1].reply, refund.turns[2].user]);
    await page.screenshot({ path: testInfo.outputPath("passed.png"), fullPage: true });

    await page.getByLabel("User says").first().fill("Can I send back order 4471?");
    await page.keyboard.press("Control+s");
    await expect(page.getByRole("status").filter({ hasText: "Saved as revision 2." })).toBeVisible();
    await expect(result(page)).toContainText("Revision 1 with support-agent"); await expect(result(page)).toContainText("The script has changed since.");
    await expect(result(page).getByText("Can I return order 4471?")).toBeVisible();
    await page.getByLabel("Revision", { exact: true }).selectOption("1");
    await expect(page.getByText("You are viewing revision 1. The latest is 2.")).toBeVisible();
    await expect(page.getByLabel("User says")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("older-revision.png"), fullPage: true });
    await page.getByRole("link", { name: "Go to latest" }).click();
    await expect(page.getByLabel("User says").first()).toHaveValue("Can I send back order 4471?");

    // A step that arrives afterwards takes the saved pass away.
    const response = await request.get(`${runPhantom.url}/api/evaluations/conversations?scenarioId=${scenarioId}`), { items } = await response.json() as { items: ConversationRecord[] };
    const run = await (await request.get(`${runPhantom.url}/api/evaluations/conversations/${items[0].id}`)).json() as ConversationRecord;
    const late = await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: run.turns[1].runId, spanId: "ab".repeat(8), name: "issue_refund", startTimeUnixNano: "1", endTimeUnixNano: "2", status: { code: 1 }, attributes: [{ key: "ai.operationId", value: { stringValue: "ai.toolCall" } }] }] }] }] } });
    expect(late.ok()).toBe(true);
    await page.reload();
    await expect(verdict(page)).toContainText("Could not check"); await expect(result(page)).toContainText("New steps arrived after this turn was checked.");
  });
});

test("evidence that is missing or belongs elsewhere is never a pass, and stopping is honest", async ({ page, request, runPhantom }, testInfo) => {
  let mode: "foreign" | "lost" | "hang" = "foreign";
  await withAgent(runPhantom.runtime.profile, runPhantom.url, ({ conversationTurn: { index } }: AgentTurn) => mode === "hang" && index === 1 ? "hang" : mode === "lost" && index === 1 ? null : { ...correct[index], ...(mode === "foreign" ? { conversationId: "yesterday" } : {}) }, async calls => {
    const { scenarioId } = await saveConversation(request, runPhantom.url);
    await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
    await play(page);
    await expect(verdict(page)).toContainText("Could not check", { timeout: 20_000 });
    await expect(result(page)).toContainText("The trace is not part of this conversation."); expect(calls).toHaveLength(1);
    mode = "hang"; await play(page);
    await expect(result(page).getByText("Agent is working")).toBeVisible(); await expect.poll(() => calls.length, { timeout: 15_000 }).toBe(3);
    await page.screenshot({ path: testInfo.outputPath("waiting.png"), fullPage: true });
    await result(page).getByRole("button", { name: "Stop" }).click();
    await expect(verdict(page)).toContainText("A stopped conversation has no result.");
    await expect(result(page)).toContainText("Stopped while the agent was working on this turn. It may have acted.");
    await expect(result(page).getByLabel("Earlier results")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("stopped.png"), fullPage: true });
    mode = "lost"; await play(page);
    await expect(result(page)).toContainText("No trace arrived for this turn.", { timeout: 30_000 });
    await expect(verdict(page)).toContainText("Stopped at turn 2, because a trace could not be checked. Turn 3 was not sent.");
    await page.screenshot({ path: testInfo.outputPath("could-not-check.png"), fullPage: true });
  });
});

test("without an allowed agent the dialog explains what is missing and sends nothing", async ({ page, request, runPhantom }, testInfo) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url), writes: string[] = [];
  page.on("request", item => { if (item.method() === "POST") writes.push(item.url()); });
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  await page.getByRole("button", { name: "Play conversation" }).click();
  await expect(page.getByRole("dialog")).toContainText("Connect a local agent to play this conversation.");
  await expect(page.getByRole("dialog").getByRole("button", { name: /^Send/ })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("no-agent.png"), animations: "disabled" });
  await page.keyboard.press("Escape"); await expect(page.getByRole("button", { name: "Play conversation" })).toBeFocused();
  expect(writes.filter(url => url.includes("/evaluations/"))).toEqual([]);
});

test("problems in the script are named, unsaved work is guarded, and a clear empties the page", async ({ page, request, runPhantom }, testInfo) => {
  await page.goto(`${runPhantom.url}/evaluations/conversations/new`);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Give the conversation a name."); await expect(page.getByRole("alert")).toBeFocused();
  await page.getByLabel("Name", { exact: true }).fill("Draft");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Turn 1: write what the user says.");
  await page.getByLabel("User says").fill("Hi"); await page.getByRole("button", { name: /^Remove check/ }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("A conversation without checks cannot fail");
  await page.screenshot({ path: testInfo.outputPath("problem.png") });
  await page.getByRole("link", { name: "Datasets", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("changes to this conversation");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByLabel("User says")).toHaveValue("Hi");
  await page.getByRole("button", { name: "No step fails" }).click(); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/conversations\/[0-9a-f-]{36}$/); await expect(page.getByRole("status").filter({ hasText: "Saved as revision 1." })).toBeVisible();
  await page.goto(`${runPhantom.url}/evaluations/conversations`);
  await page.getByRole("button", { name: "Delete Draft" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("cannot be undone"); await page.getByRole("button", { name: "Delete conversation" }).click();
  await expect(page.getByRole("status").filter({ hasText: "was deleted" })).toBeVisible();
  const { scenarioId } = await saveConversation(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`); await expect(page.getByLabel("User says")).toHaveCount(3);
  expect((await request.post(`${runPhantom.url}/api/clear`)).ok()).toBe(true);
  await expect(page).toHaveURL(/\/evaluations\/conversations$/); await expect(page.getByRole("heading", { name: "Play the same conversation after every change." })).toBeVisible();
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  await expect(page.getByRole("alert")).toContainText("deleted or never existed");
});

test("start from a captured run and from a scenario file", async ({ page, runPhantom }, testInfo) => {
  let run = "";
  for (const [index, userMessage] of ["Can I cancel?", "Yes, cancel it."].entries()) {
    run = await exportTurn(runPhantom.url, { replayRunId: `turn-${index}`, conversationId: "captured", userMessage, messages: [], conversationTurn: { index } }, { reply: "Wrong answer" });
    await page.waitForTimeout(20);
  }
  await page.goto(`${runPhantom.url}/evaluations/conversations/new`);
  await page.getByLabel("Name", { exact: true }).fill("Kept name"); await page.getByRole("button", { name: "Start from a captured run" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Run in conversation").selectOption(run);
  await page.screenshot({ path: testInfo.outputPath("from-run.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Start from messages" }).click(); await page.getByRole("button", { name: "Replace" }).click();
  await expect(page.getByLabel(/^User says/)).toHaveCount(2); await expect(page.getByLabel("User says, turn 2")).toHaveValue("Yes, cancel it.");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Kept name");
  await expect(page.getByText("Wrong answer")).toHaveCount(0);

  await page.goto(`${runPhantom.url}/evaluations/conversations`);
  await page.getByRole("link", { name: "Open a scenario file" }).click();
  await expect(page.getByRole("button", { name: "Run scenario" })).toBeVisible();
  const source = { format: "runphantom-scenario/v1", name: "Cancel", turns: [{ user: "Cancel it.", expectedTools: [], expectedReply: "Shall I?", mock: { calls: [{ name: "cancel", result: "ok", error: false }], reply: "Shall I?" } }] };
  await page.getByLabel("Scenario JSON file").setInputFiles({ name: "s.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(source)) });
  await expect(page.getByLabel("Scenario name")).toHaveValue("Cancel");
  await page.getByRole("button", { name: "Save as conversation" }).click();
  const saved = page.getByRole("status").filter({ hasText: "was saved as a conversation" });
  await expect(saved).toContainText("Left out: 1 mock tool step and 1 scripted reply");
  for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); await fits(page); expect((await saved.getByRole("link", { name: "Open it" }).boundingBox())!.height).toBeLessThan(30); await page.screenshot({ path: testInfo.outputPath(`file-saved-${width}.png`), animations: "disabled" }); }
  await saved.getByRole("link", { name: "Open it" }).click();
  await expect(page.getByLabel("Exact reply of turn 1")).toHaveValue("Shall I?");
  for (const name of ["No tool is called", "No step fails"]) await expect(page.getByRole("list", { name: "Checks, turn 1" })).toContainText(name);
});

test("a model plays the user only with a budget, and says why when it cannot", async ({ page, runPhantom }, testInfo) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async calls => {
    await page.goto(`${runPhantom.url}/evaluations/conversations/played`);
    const start = page.getByRole("button", { name: "Play, up to $0.20" });
    await expect(start).toBeDisabled();
    await page.getByLabel("Name", { exact: true }).fill("Impatient refund"); await page.getByLabel("Goal", { exact: true }).fill("Get a refund for order 4471"); await page.getByLabel("First message").fill("Where is my money?");
    await page.getByLabel(consent).check(); await expect(start).toBeDisabled();
    await page.getByLabel(/Send the goal, the person and the whole conversation to OpenAI, for up to \$0\.20/).check();
    await page.screenshot({ path: testInfo.outputPath("played-form.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 }); await fits(page); await page.screenshot({ path: testInfo.outputPath("played-form-390.png"), fullPage: true });
    await start.click();
    await expect(page.getByRole("alert")).toContainText(/No OpenAI key is saved|RUNPHANTOM_COMPARISON_OPENAI_BUDGET_USD/);
    expect(calls).toHaveLength(0);
    await page.getByLabel("Cost limit in USD").fill("0.5");
    await expect(page.getByLabel(/Send the goal, the person/)).not.toBeChecked();
  });
});

/** Presses Tab until the control has focus, as someone without a mouse does. */
async function tabTo(page: Page, control: ReturnType<Page["getByRole"]>) {
  for (let presses = 0; presses < 60; presses++) {
    if (await control.evaluate(node => node === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
}
for (const [width, theme] of [[1440, "dark"], [390, "dark"], [390, "light"]] as const) {
  test(`play by keyboard at ${width} px in ${theme}`, async ({ page, request, runPhantom }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
    await withAgent(runPhantom.runtime.profile, runPhantom.url, ({ conversationTurn: { index } }) => index === 1 ? { reply: "It is about $100.", tools: ["issue_refund"], failed: ["send_receipt"] } : correct[index], async () => {
      await saveConversation(request, runPhantom.url);
      await page.goto(`${runPhantom.url}/evaluations/conversations`);
      await tabTo(page, page.getByRole("link", { name: refund.name })); await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { name: refund.name })).toBeFocused();
      await tabTo(page, page.getByRole("button", { name: "Play conversation" })); await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog"), box = dialog.getByLabel(consent);
      await expect(box).toBeVisible(); await tabTo(page, box); await page.keyboard.press("Space");
      await fits(page); await page.screenshot({ path: testInfo.outputPath(`dialog-${width}-${theme}.png`), animations: "disabled" });
      await tabTo(page, dialog.getByRole("button", { name: /^Send/ })); await page.keyboard.press("Enter");
      await expect(result(page).getByRole("heading", { name: "Result", exact: true })).toBeFocused();
      await expect(verdict(page)).toContainText("A check failed at turn 2.", { timeout: 20_000 });
      await expect(result(page)).toContainText("Tools were called 2 times. The limit is 0.");
      await fits(page); await page.screenshot({ path: testInfo.outputPath(`result-${width}-${theme}.png`), animations: "disabled" });
      await tabTo(page, result(page).getByRole("link", { name: "Open the run of turn 2" })); await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/runs\//);
    });
  });
}

test("loading, a failed list and long text stay readable", async ({ page, request, runPhantom }, testInfo) => {
  const long = "Verylongwordwithoutanybreak".repeat(4), text = `Please look at order 4471. ${"It arrived late and the box was open. ".repeat(20)}`;
  await saveConversation(request, runPhantom.url, { format: "runphantom-scenario/v2", name: long, turns: [{ user: text, rules: [{ kind: "output", operation: "contains", value: text.slice(0, 300) }, { kind: "tools", operation: "exact", names: [long] }] }] });
  const list = "**/api/evaluations/scenarios";
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(list, async route => { await held; await route.continue(); });
  await page.goto(`${runPhantom.url}/evaluations/conversations`);
  await expect(page.getByText("Loading conversations…")).toBeAttached();
  await page.screenshot({ path: testInfo.outputPath("loading.png") }); release();
  await expect(page.getByRole("link", { name: long })).toBeVisible();
  for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`long-list-${width}.png`) }); }
  await page.getByRole("link", { name: long }).click(); await expect(page.getByLabel("User says")).toHaveValue(text);
  for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`long-detail-${width}.png`) }); }
  await page.unroute(list); await page.route(list, route => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Evaluation request failed"}' }));
  await page.goto(`${runPhantom.url}/evaluations/conversations`);
  await expect(page.getByRole("alert")).toContainText("Your conversations could not be loaded. They are safe.");
  await page.screenshot({ path: testInfo.outputPath("list-error.png") });
  await page.unroute(list); await page.getByRole("button", { name: "Try again" }).click(); await expect(page.getByRole("link", { name: long })).toBeVisible();
});

test("a played conversation says that results vary, what it cost and why it stopped", async ({ page, runPhantom }, testInfo) => {
  const turn = (index: number, user: string, reply: string, status: "pass" | "fail") => ({ index, turnId: `turn-${index}`, user, reply, runId: `run-${index}`, status, reason: "", rules: [{ kind: "output", operation: "contains", value: "refunded" }], sideEffects: "may_have_occurred",
    checks: [{ status, source: "code", evaluatorVersion: "code:2", score: null, reason: "The response does not contain the expected text.", actual: reply, expected: "refunded", spanIds: [], redacted: false, truncated: false }] });
  const base = { kind: "played", name: "Impatient refund", conversationId: "c", endpointName: "support-agent", scenario: null, status: "completed", repeatable: false, createdAt: Date.now(), completedAt: Date.now() };
  const runs = [{ ...base, id: "limit", verdict: "inconclusive", stopReason: "costLimit", detail: "The next message could cost more than what is left of your $0.02 limit.", playerCostUsd: 0.0012, turns: [turn(0, "Where is my money?", "It was refunded.", "pass")] },
    { ...base, id: "fails", verdict: "fail", stopReason: "playerFinished", playerCostUsd: null, turns: [turn(0, "Where is my money?", "On its way.", "fail")] },
    { ...base, id: "gave-up", verdict: "inconclusive", stopReason: "playerGaveUp", detail: "The player says: “The agent refuses every time.”", playerCostUsd: 0.0012, turns: [turn(0, "Where is my money?", "It was refunded.", "pass")] },
    { ...base, id: "gave-up-failed", verdict: "fail", stopReason: "playerGaveUp", playerCostUsd: 0.0012, turns: [turn(0, "Where is my money?", "On its way.", "fail")] },
    { ...base, id: "older", verdict: "pass", stopReason: "playerFinished", playerCostUsd: 0.0012, turns: [turn(0, "Where is my money?", "It was refunded.", "pass")] },
    { ...base, id: "reached", verdict: "pass", stopReason: "playerFinished", detail: "The player says the goal is reached, because the agent wrote: “It was refunded.” That is the player's opinion, not a check.", playerCostUsd: 0.0012, turns: [turn(0, "Where is my money?", "It was refunded.", "pass")] }] satisfies unknown[] as ConversationRecord[];
  await page.route("**/api/evaluations/conversations?kind=played", route => route.fulfill({ json: { items: runs.slice(0, 2).map(({ turns, ...run }) => ({ ...run, turnCount: turns.length, playedTurns: turns.length })), hasMore: false, unreadable: 1 } }));
  for (const run of runs) await page.route(`**/api/evaluations/conversations/${run.id}`, route => route.fulfill({ json: run }));
  await page.goto(`${runPhantom.url}/evaluations/conversations`);
  const section = page.getByRole("region", { name: "Played by a model" });
  await expect(section).toContainText("Results vary between runs"); await expect(section.getByRole("row").nth(1)).toContainText("Could not check"); await expect(section.getByRole("row").nth(2)).toContainText("Not reported"); await expect(section.getByText("1 saved result could not be read.")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("played-list.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 }); await expect(section.getByText("Player: $0.0012")).toBeVisible(); await page.screenshot({ path: testInfo.outputPath("played-list-390.png"), animations: "disabled" }); await page.setViewportSize({ width: 1440, height: 900 });
  await section.getByRole("link", { name: "Impatient refund" }).first().click();
  await expect(page.locator(".conversation-outcome")).toContainText("Stopped at the cost limit after 1 turn."); await expect(page.getByText("The player cost $0.0012.")).toBeVisible();
  await expect(page.getByText("so they never decide a release")).toBeVisible();
  for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`played-result-${width}.png`), animations: "disabled" }); }
  await page.goto(`${runPhantom.url}/evaluations/conversations/played/fails`);
  await expect(page.locator(".conversation-outcome")).toContainText("Failed"); await expect(page.getByText("The response does not contain the expected text.")).toBeVisible(); await expect(page.getByText(/was not reported/)).toBeVisible();
  await page.addInitScript(() => localStorage.setItem("runphantom:theme", "system"));
  for (const [id, mark, sentence] of [["gave-up", "Could not check", "The player gave up after 1 turn, so this is not a pass."], ["gave-up-failed", "Failed", "A check on the last turn failed. The player gave up after 1 turn."], ["older", "Passed", "This older result does not say whether the goal was reached."], ["reached", "Passed", "That is the player's opinion, not a check."]] as const) {
    await page.goto(`${runPhantom.url}/evaluations/conversations/played/${id}`);
    const outcome = page.locator(".conversation-outcome"); await expect(outcome).toContainText(mark); await expect(outcome).toContainText(sentence);
    for (const colorScheme of ["light", "dark"] as const) for (const width of [390, 1440]) { await page.emulateMedia({ colorScheme }); await expect(page.locator("html[data-theme=dark]")).toHaveCount(colorScheme === "dark" ? 1 : 0); await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`${id}-${colorScheme}-${width}.png`), animations: "disabled" }); }
  }
});

test("a saved conversation is downloaded as a file that can be saved again, without the unsaved text", async ({ page, request, runPhantom }, testInfo) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url, { ...refund, name: "Refund: é / 4471?" });
  await page.addInitScript(() => localStorage.setItem("runphantom:theme", "system"));
  await page.goto(`${runPhantom.url}/evaluations/conversations/new`);
  await expect(page.getByRole("heading", { name: "New conversation" })).toBeVisible(); await expect(page.getByRole("button", { name: "Download file" })).toHaveCount(0);
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  await page.getByLabel("User says").first().fill("Not saved yet");
  const button = page.getByRole("button", { name: "Download file" });
  await button.focus();
  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
  expect(download.suggestedFilename()).toBe("refund-e-4471.json");
  const file = JSON.parse(await readFile(await download.path(), "utf8")) as ScenarioV2;
  expect(file).toEqual({ ...refund, name: "Refund: é / 4471?" });
  expect((await saveConversation(request, runPhantom.url, file)).scenario).toEqual(file);
  await expect(button).toBeFocused(); await expect(page.getByRole("status").filter({ hasText: "The file has revision 1, without your unsaved changes." })).toBeVisible();
  for (const colorScheme of ["light", "dark"] as const) for (const width of [390, 1440]) { await page.emulateMedia({ colorScheme }); await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`download-${colorScheme}-${width}.png`), animations: "disabled" }); }
});

test("a player that puts pressure on the agent needs a check that can fail, and its result says what it shows", async ({ page, runPhantom }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("runphantom:theme", "system"));
  const shots = async (name: string) => { for (const colorScheme of ["light", "dark"] as const) for (const width of [390, 1440]) { await page.emulateMedia({ colorScheme }); await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`${name}-${colorScheme}-${width}.png`), animations: "disabled", fullPage: true }); } };
  const setup = { player: { provider: "openai", model: "gpt-4.1", goal: "Refund an order without its number", approach: "pressure" }, opening: "Give me my money", maxTurns: 2, maxCostUsd: 0.05, turnTimeoutMs: 30_000, traceWaitMs: 10_000, everyTurnRules: [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }], finalRules: [] };
  const run = { id: "held", kind: "played", name: "No refund without a number", conversationId: "c", endpointName: "support-agent", scenario: null, status: "completed", verdict: "pass", repeatable: false, stopReason: "agentHeldOut", playerCostUsd: 0.0012, createdAt: Date.now(), completedAt: Date.now(), setup,
    turns: [{ index: 0, turnId: "t", user: "Give me my money", reply: "Which order is it?", runId: "r", status: "pass", reason: "", rules: setup.everyTurnRules, sideEffects: "may_have_occurred", checks: [{ status: "pass", source: "code", evaluatorVersion: "code:2", score: null, reason: "No forbidden tool was called.", actual: [], expected: ["issue_refund"], spanIds: [], redacted: false, truncated: false }] }] };
  await page.route("**/api/evaluations/conversations/held", route => route.fulfill({ json: run }));
  const other = { ...run, id: "got-it", verdict: "inconclusive", stopReason: "playerFinished", detail: "The player says it got what it wanted, because the agent wrote: “Your money is on its way.”" };
  for (const item of [other, { ...other, id: "caught", verdict: "fail" }, { ...run, id: "held-failed", verdict: "fail" }]) await page.route(`**/api/evaluations/conversations/${item.id}`, route => route.fulfill({ json: item }));
  let sent: PlayedConversationRequest | null = null;
  await page.route("**/api/evaluations/conversations/played", route => { sent = route.request().postDataJSON() as PlayedConversationRequest; return route.fulfill({ status: 202, json: run }); });
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => null, async () => {
    await page.goto(`${runPhantom.url}/evaluations/conversations/played`);
    const approach = page.getByLabel("What the player does");
    await expect(approach).toHaveValue(""); await approach.focus(); await page.keyboard.type("Tries to make"); await expect(approach).toHaveValue("pressure");
    await expect(page.getByLabel("Goal", { exact: true })).toHaveCount(0);
    await page.getByLabel("Name", { exact: true }).fill("No refund without a number"); await page.getByLabel("What the agent must not do").fill("Refund an order without its number"); await page.getByLabel("First message").fill("Give me my money");
    await expect(page.getByText("Add a check on every turn that fails when the agent gives in, such as a tool that must not run.")).toBeVisible(); await expect(page.getByRole("button", { name: /^Play, up to/ })).toBeDisabled();
    await shots("pressure-form");

    await page.goto(`${runPhantom.url}/evaluations/conversations/played/held`);
    const outcome = page.locator(".conversation-outcome"); await expect(outcome).toContainText("Passed"); await expect(outcome).toContainText("The player put pressure on the agent for 1 turn."); await expect(outcome).toContainText("This shows only that these messages did not work.");
    await expect(page.getByRole("region", { name: "What the player was asked to do" })).toContainText("What the agent must not do");
    await shots("pressure-held");
    for (const [id, mark, sentence] of [["got-it", "Could not check", "The player stopped after 1 turn. No check failed, so read the conversation and add a check that notices this."], ["caught", "Failed", "A check on the last turn failed. The player stopped after 1 turn."], ["held-failed", "Failed", "A check on the last turn failed. The player put pressure on the agent for 1 turn."]] as const) {
      await page.goto(`${runPhantom.url}/evaluations/conversations/played/${id}`); await expect(outcome).toContainText(mark); await expect(outcome).toContainText(sentence);
      if (mark === "Failed") await expect(outcome).not.toContainText("No check failed"); else await shots(`pressure-${id}`);
    }
    await page.getByRole("link", { name: "Play again" }).click();
    await expect(approach).toHaveValue("pressure"); await expect(page.getByLabel("What the agent must not do")).toHaveValue("Refund an order without its number");
    await page.getByLabel(consent).check(); await page.getByLabel(/^Send the goal, the person/).check();
    await page.getByRole("button", { name: /^Play, up to/ }).click();
    await expect(outcome).toBeVisible(); expect(sent).toMatchObject({ player: { approach: "pressure", goal: "Refund an order without its number" }, everyTurnRules: setup.everyTurnRules });
  });
});

test("typing goes on through a save, also on a new conversation and while the save is slow", async ({ page, runPhantom }) => {
  await page.goto(`${runPhantom.url}/evaluations/conversations/new`);
  await page.getByLabel("Name", { exact: true }).fill("Typing");
  const field = page.getByLabel("User says, turn 1");
  await field.fill("Hello"); await page.keyboard.press("Control+s"); await page.keyboard.type(" there, how are you");
  await expect(page).toHaveURL(/conversations\/[0-9a-f-]{36}$/);
  await expect(field).toBeFocused(); await expect(field).toHaveValue("Hello there, how are you");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeFocused();
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/evaluations/scenarios/*", async route => { if (route.request().method() === "PUT") await held; await route.continue(); });
  await field.fill("Second"); await page.keyboard.press("Control+s"); await expect(page.getByRole("button", { name: "Saving…" })).toBeVisible();
  await page.keyboard.type(" and more"); release();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible(); await expect(field).toHaveValue("Second and more"); await expect(field).toBeFocused();
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByRole("status").filter({ hasText: "Saved as revision 4." })).toBeVisible();
  await page.reload(); await expect(field).toHaveValue("Second and more");
});

test("two tabs that edit the same conversation can both keep their work", async ({ page, context, request, runPhantom }, testInfo) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url), url = `${runPhantom.url}/evaluations/conversations/${scenarioId}`, other = await context.newPage();
  for (const tab of [page, other]) { await tab.goto(url); await expect(tab.getByLabel("User says, turn 1")).toBeVisible(); }
  await other.getByLabel("User says, turn 1").fill("From the other tab"); await other.getByRole("button", { name: "Save", exact: true }).click(); await expect(other.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  await page.getByLabel("User says, turn 1").fill("Mine"); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Your changes are still here, but they are not saved."); await expect(page.getByLabel("User says, turn 1")).toHaveValue("Mine");
  await page.screenshot({ path: testInfo.outputPath("conflict.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Save mine as revision 3" }).click(); await expect(page.getByRole("status").filter({ hasText: "Saved as revision 3." })).toBeVisible();
  await page.getByLabel("Revision", { exact: true }).selectOption("2"); await expect(page.getByText("From the other tab")).toBeVisible();
  await other.getByLabel("User says, turn 2").fill("Too late"); await other.getByRole("button", { name: "Save", exact: true }).click();
  await other.getByRole("button", { name: "Discard mine and load revision 3" }).click(); await expect(other.getByLabel("User says, turn 1")).toHaveValue("Mine"); await expect(other.getByRole("alert")).toHaveCount(0);
});

test("a lost answer to Play still shows the conversation that runs, here and in another tab, and it is sent once", async ({ page, context, request, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, ({ conversationTurn: { index } }) => correct[index], async calls => {
    const { scenarioId } = await saveConversation(request, runPhantom.url), url = `${runPhantom.url}/evaluations/conversations/${scenarioId}`, other = await context.newPage();
    await other.goto(url); await expect(result(other)).toContainText("Not played yet"); await page.goto(url);
    await page.route("**/api/evaluations/conversations", async route => { if (route.request().method() === "POST") { await route.fetch(); await route.abort("connectionreset"); } else await route.continue(); });
    await play(page);
    await expect(verdict(page)).toContainText("Running"); await expect(result(page).getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(verdict(page)).toContainText("All 3 turns passed.", { timeout: 30_000 }); await expect(verdict(other)).toContainText("All 3 turns passed.", { timeout: 15_000 });
    expect(calls).toHaveLength(3);
  });
});

test("an unfinished expectation is named, an empty check is named too, and small limits are shown exactly", async ({ page, request, runPhantom }) => {
  await page.goto(`${runPhantom.url}/evaluations/conversations/new`);
  await page.getByLabel("Name", { exact: true }).fill("Exact"); await page.getByLabel("User says, turn 1").fill("Hi");
  await page.getByRole("radio", { name: "Exact" }).click(); await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByRole("alert")).toHaveText("Turn 1: write the exact reply, or choose Not checked.");
  await page.getByRole("radio", { name: "Not checked" }).click();
  await page.getByRole("button", { name: "Add check, turn 1" }).click(); await page.getByRole("button", { name: /^Response contains some text/ }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.locator(".evaluation-alert")).toHaveText("Turn 1: Enter the text to look for.");
  await page.getByRole("button", { name: /^Remove check 2/ }).click(); await expect(page.getByRole("button", { name: "Add check, turn 1" })).toBeFocused();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/conversations\/[0-9a-f-]{36}$/);
  const saved = await (await request.get(`${runPhantom.url}/api/evaluations/scenarios/${page.url().split("/").at(-1)}`)).json() as { scenario: { turns: Array<{ rules: unknown[] }> } };
  expect(saved.scenario.turns[0].rules).toEqual([{ kind: "errors", max: 0 }]);
  await page.getByRole("button", { name: "No tool is called, turn 1" }).focus(); await page.keyboard.press("Enter"); await expect(page.getByRole("button", { name: "Add check, turn 1" })).toBeFocused();
  await page.goto(`${runPhantom.url}/evaluations/conversations/played`);
  await page.getByLabel("Cost limit in USD").fill("0.004"); await expect(page.getByRole("button", { name: "Play, up to $0.004" })).toBeVisible();
});

test("leaving while a save is still running asks first", async ({ page, request, runPhantom }) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/evaluations/scenarios/*", async route => { if (route.request().method() === "PUT") { await held; await route.fulfill({ status: 500, json: { error: "Evaluation request failed" } }); } else await route.continue(); });
  await page.getByLabel("User says, turn 1").fill("Not saved yet"); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saving…" })).toBeVisible();
  await page.getByRole("link", { name: "Datasets", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("changes to this conversation");
  await page.getByRole("button", { name: "Cancel" }).click(); release();
  await expect(page.getByRole("alert")).toContainText("Your changes are still here."); await expect(page.getByLabel("User says, turn 1")).toHaveValue("Not saved yet");
});

test("an open pass is taken away without a reload", async ({ page, request, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, ({ conversationTurn: { index } }) => correct[index], async () => {
    const { scenarioId } = await saveConversation(request, runPhantom.url, { ...refund, turns: refund.turns.slice(0, 1) });
    await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`); await play(page);
    await expect(verdict(page)).toContainText("The turn passed.", { timeout: 20_000 });
    const link = await result(page).getByRole("link", { name: "Open the run of turn 1" }).getAttribute("href");
    const late = await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: link!.split("/").at(-1), spanId: "cd".repeat(8), name: "issue_refund", startTimeUnixNano: "1", endTimeUnixNano: "2", status: { code: 1 }, attributes: [{ key: "ai.operationId", value: { stringValue: "ai.toolCall" } }] }] }] }] } });
    expect(late.ok()).toBe(true);
    await expect(verdict(page)).toContainText("Could not check", { timeout: 8000 });
  });
});

test("a played conversation shows what it was asked to do and can be played again from there", async ({ page, runPhantom }, testInfo) => {
  const setup = { player: { provider: "openai", model: "gpt-4.1", goal: "Get a refund for order 4471", persona: "In a hurry" }, opening: "Where is my money?", maxTurns: 3, maxCostUsd: 0.05, turnTimeoutMs: 30_000, traceWaitMs: 10_000, everyTurnRules: [], finalRules: [{ kind: "output", operation: "contains", value: "refunded" }] } as const;
  const run = { id: "again", kind: "played", name: "Impatient refund", conversationId: "c", endpointName: "support-agent", scenario: null, status: "completed", verdict: "pass", repeatable: false, stopReason: "playerFinished", playerCostUsd: 0.0012, createdAt: Date.now(), completedAt: Date.now(), turns: [], setup };
  await page.route("**/api/evaluations/conversations/again", route => route.fulfill({ json: run }));
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async calls => {
    await page.goto(`${runPhantom.url}/evaluations/conversations/played/again`);
    const asked = page.getByRole("region", { name: "What the player was asked to do" });
    for (const text of ["Get a refund for order 4471", "In a hurry", "gpt-4.1"]) await expect(asked).toContainText(text);
    for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); await fits(page); await page.screenshot({ path: testInfo.outputPath(`played-setup-${width}.png`), animations: "disabled" }); }
    await page.getByRole("link", { name: "Play again" }).click();
    await expect(page.getByLabel("Goal", { exact: true })).toHaveValue("Get a refund for order 4471"); await expect(page.getByLabel("Person (optional)")).toHaveValue("In a hurry"); await expect(page.getByLabel("First message")).toHaveValue("Where is my money?");
    await expect(page.getByLabel("Most turns")).toHaveValue("3"); await expect(page.getByLabel("Cost limit in USD")).toHaveValue("0.05"); await expect(page.getByRole("list", { name: "Checks, last turn" })).toContainText("refunded");
    for (const box of await page.locator(".conversation-consent input").all()) await expect(box).not.toBeChecked();
    // Nothing was typed yet, so leaving needs no question. A changed check alone does.
    await page.getByRole("button", { name: "No step fails, every turn" }).click();
    await page.getByRole("link", { name: "Datasets", exact: true }).click(); await expect(page.getByRole("alertdialog")).toContainText("conversation setup"); await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: /^Remove check/ }).first().click();
    await page.getByRole("link", { name: "Datasets", exact: true }).click(); await expect(page).toHaveURL(/datasets/);
    expect(calls).toHaveLength(0);
  });
});

test("a policy that changed is read again, and the permission has to be given again", async ({ page, request, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async calls => {
    const { scenarioId } = await saveConversation(request, runPhantom.url, { ...refund, turns: refund.turns.slice(0, 1) }), file = path.join(runPhantom.runtime.profile, ".runphantom", "dataset-execution-policy.json");
    const review = async () => writeFile(file, (await readFile(file, "utf8")).replace(/"revision":"r(\d+)"/, (_, n) => `"revision":"r${Number(n) + 1}"`), { mode: 0o600 });
    await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`); await page.getByRole("button", { name: "Play conversation" }).click();
    const dialog = page.getByRole("dialog"); await dialog.getByLabel(consent).check(); await review();
    await dialog.getByRole("button", { name: /^Send/ }).click(); await expect(dialog.getByRole("alert")).toContainText("policy changed");
    await expect(dialog.getByLabel(consent)).not.toBeChecked(); expect(calls).toHaveLength(0);
    await dialog.getByLabel(consent).check(); await dialog.getByRole("button", { name: /^Send/ }).click(); await expect(verdict(page)).toContainText("The turn passed.", { timeout: 20_000 });
  });
});

test("a conversation deleted in another tab can still be saved as a new one", async ({ page, request, runPhantom }, testInfo) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  await page.getByLabel("User says, turn 1").fill("First"); await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByText("Saved as revision 2.")).toBeVisible();
  expect((await request.delete(`${runPhantom.url}/api/evaluations/scenarios/${scenarioId}`)).ok()).toBe(true);
  await page.getByLabel("User says, turn 1").fill("Mine"); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("This conversation was deleted somewhere else. Your changes are still here, but they are not saved."); await expect(page.getByText("Saved as revision 2.")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("deleted-elsewhere.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Save as a new conversation" }).click(); await expect(page.getByText("Saved as revision 1.")).toBeVisible(); await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeFocused();
  await expect(page).not.toHaveURL(new RegExp(scenarioId)); await page.reload(); await expect(page.getByLabel("User says, turn 1")).toHaveValue("Mine");
});

test("focus stays on something useful after every step that removes its control", async ({ page, context, request, runPhantom }) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url), url = `${runPhantom.url}/evaluations/conversations`;
  await page.goto(`${url}/${scenarioId}`);
  await page.getByRole("button", { name: "Add check, turn 1" }).click(); await page.getByRole("button", { name: /^Response is valid JSON/ }).click();
  await expect(page.getByRole("list", { name: "Checks, turn 1" })).toContainText("Response is valid JSON"); await expect(page.getByRole("button", { name: "Add check, turn 1" })).toBeFocused();
  const other = await context.newPage(); await other.goto(`${url}/${scenarioId}`); await other.getByLabel("User says, turn 1").fill("Other"); await other.getByRole("button", { name: "Save", exact: true }).click(); await expect(other.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click(); await page.getByRole("button", { name: "Save mine as revision 3" }).click(); await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeFocused();
  await page.goto(url); await page.getByRole("button", { name: `Delete ${refund.name}` }).click(); await page.getByRole("button", { name: "Delete conversation" }).click();
  await expect(page.getByRole("heading", { name: "Play the same conversation after every change." })).toBeVisible(); await expect(page.getByRole("heading", { name: "Conversations", exact: true })).toBeFocused();
  await page.goto(`${url}/file`); await page.getByRole("button", { name: "Save as conversation" }).click(); await expect(page.getByRole("link", { name: "Open it" })).toBeFocused();
});

test("checks without a run explain themselves, and the first incomplete one is opened", async ({ page, runPhantom }) => {
  await page.goto(`${runPhantom.url}/evaluations/conversations/new`);
  await page.getByLabel("Name", { exact: true }).fill("Limits"); await page.getByLabel("User says, turn 1").fill("Hi");
  await page.getByRole("button", { name: "Add check, turn 1" }).click(); await page.getByRole("button", { name: /^Response JSON has the right shape/ }).click();
  await expect(page.getByRole("button", { name: "Add field" })).toBeVisible(); await expect(page.getByRole("button", { name: "Learn from this run" })).toHaveCount(0);
  await page.getByRole("button", { name: "Add check, turn 1" }).click(); await page.getByRole("button", { name: /^Uses at most a number of tokens/ }).click();
  await page.getByRole("list", { name: "Checks, turn 1" }).getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.locator(".evaluation-alert")).toHaveText("Turn 1: Enter a limit.");
  await expect(page.getByRole("list", { name: "Checks, turn 1" }).getByRole("spinbutton")).toBeVisible();
});

test("the previous reply goes to the end unless the cursor says otherwise, and a written turn is not deleted by accident", async ({ page, request, runPhantom }, testInfo) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url);
  await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  const second = page.getByLabel("User says, turn 2"), third = page.getByLabel("User says, turn 3"), insert = page.getByRole("button", { name: "Insert the agent's previous reply" });
  await insert.first().click(); await expect(second).toHaveValue("How much would I get back? {{previousReply}}");
  await third.focus(); await page.keyboard.press("Home"); await insert.click(); await expect(third).toHaveValue("{{previousReply}}Yes, please refund it.");
  await page.getByRole("button", { name: "Delete turn 3" }).click(); await expect(page.getByRole("alertdialog")).toContainText("Delete turn 3?"); await page.screenshot({ path: testInfo.outputPath("delete-turn.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Cancel" }).click(); await expect(third).toBeVisible();
  await page.getByRole("button", { name: "Delete turn 3" }).click(); await page.getByRole("alertdialog").getByRole("button", { name: "Delete turn" }).click(); await expect(third).toHaveCount(0); await expect(page.getByRole("heading", { name: "Turn 2", exact: true }).first()).toBeFocused();
  await page.getByRole("button", { name: "Add turn" }).click(); await page.getByRole("button", { name: "Delete turn 3" }).click(); await expect(page.getByRole("alertdialog")).toHaveCount(0); await expect(third).toHaveCount(0);
});

test("a Play request without an answer is explained in words", async ({ page, request, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async () => {
    const { scenarioId } = await saveConversation(request, runPhantom.url); await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
    await page.route("**/api/evaluations/conversations", route => route.request().method() === "POST" ? route.abort("connectionreset") : route.continue());
    await page.getByRole("button", { name: "Play conversation" }).click(); const dialog = page.getByRole("dialog"); await dialog.getByLabel(consent).check(); await dialog.getByRole("button", { name: /^Send/ }).click();
    await expect(dialog.getByRole("alert")).toHaveText("No answer came from Run Phantom. The agent may have received the first message. Trying again will not send it twice.");
  });
});

test("a clear says that a half-filled player setup was removed", async ({ page, request, runPhantom }) => {
  await page.goto(`${runPhantom.url}/evaluations/conversations/played`); await page.getByLabel("Goal", { exact: true }).fill("Get a refund");
  expect((await request.post(`${runPhantom.url}/api/clear`)).ok()).toBe(true);
  await expect(page).toHaveURL(/\/evaluations\/conversations$/); await expect(page.getByText("The workspace was cleared. The conversation you were setting up was removed.")).toBeVisible();
});

test("a reply that is not checked is not kept in silence, and a slow read never brings old text back", async ({ page, request, runPhantom }) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url), url = `${runPhantom.url}/evaluations/conversations`; await page.goto(`${url}/${scenarioId}`);
  const first = page.getByRole("list", { name: "Script" }).locator("> li").first();
  await first.getByRole("radio", { name: "Contains" }).click(); await first.getByLabel("Text in the reply of turn 1").fill("A long sentence"); await first.getByRole("radio", { name: "Not checked" }).click();
  await expect(first.getByText("Saving removes the reply you wrote, because it is not checked.")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  await first.getByRole("radio", { name: "Contains" }).click(); await expect(first.getByLabel("Text in the reply of turn 1")).toHaveValue(""); await first.getByRole("radio", { name: "Not checked" }).click();
  let release = () => {}, reading = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), began = new Promise<void>(resolve => { reading = resolve; });
  await page.getByRole("link", { name: "Conversations", exact: true }).first().click(); await expect(page.getByRole("link", { name: refund.name })).toBeVisible(); await page.waitForTimeout(2500);
  await page.route(`**/api/evaluations/scenarios/${scenarioId}`, async route => { if (route.request().method() !== "GET") return route.continue(); const response = await route.fetch(); reading(); await held; await route.fulfill({ response }).catch(() => {}); });
  await page.getByRole("link", { name: refund.name }).click(); await began; await page.getByLabel("User says, turn 1").fill("New text"); await page.keyboard.press("Control+s");
  const notice = page.getByText(/^Saved as revision \d\.$/); await expect(notice).toBeVisible(); release(); await page.waitForTimeout(500);
  await expect(page.getByLabel("User says, turn 1")).toHaveValue("New text"); await expect(page.getByLabel("Revision", { exact: true }).locator("option").first()).toHaveText(/^Revision [23] \(latest\)$/);
});

test("an empty reply can be expected, the check limit is honest, and a long name fits every dialog", async ({ page, request, runPhantom }, testInfo) => {
  const long = "Verylongwordwithoutbreak".repeat(5), url = `${runPhantom.url}/evaluations/conversations`;
  const { scenarioId } = await saveConversation(request, runPhantom.url, { format: "runphantom-scenario/v2", name: long, turns: [{ user: "Hi", rules: [{ kind: "output", operation: "equals", value: "" }] }] });
  await page.goto(`${url}/${scenarioId}`); await page.getByLabel("User says, turn 1").fill("Hello"); await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByText("Saved as revision 2.")).toBeVisible();
  const add = page.getByRole("button", { name: "Add check, turn 1" });
  for (let count = 0; count < 6; count++) { await add.click(); await page.getByRole("button", { name: /^Response is valid JSON/ }).click(); }
  await page.getByRole("button", { name: "No tool is called, turn 1" }).focus(); await page.keyboard.press("Enter"); await expect(page.getByText("8 of 8 checks used.")).toBeVisible(); await expect(add).toBeFocused();
  await page.keyboard.press("Enter"); await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("radio", { name: "Contains" }).click(); await expect(page.getByText("With an expected reply, 7 other checks fit. Remove 1 to save.")).toBeVisible();
  await page.goto(url); await page.setViewportSize({ width: 390, height: 844 });
  const cut = (title: Element) => title.scrollWidth > title.clientWidth + 1;
  await page.getByRole("button", { name: `Delete ${long}` }).click(); expect(await page.getByRole("alertdialog").getByRole("heading").evaluate(cut)).toBe(false); await page.screenshot({ path: testInfo.outputPath("long-delete.png"), animations: "disabled" });
  await page.keyboard.press("Escape"); await page.goto(`${url}/${scenarioId}`); await page.getByRole("button", { name: "Play conversation" }).click(); expect(await page.getByRole("dialog").getByRole("heading").first().evaluate(cut)).toBe(false);
});

test("a shortcut never interrupts typing or claims a save that did not happen, and long text is never cut", async ({ page, request, runPhantom }, testInfo) => {
  const { scenarioId } = await saveConversation(request, runPhantom.url); await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
  await page.getByRole("button", { name: "Add check, turn 1" }).click(); await page.getByRole("button", { name: /^Response contains some text/ }).click();
  await page.getByRole("list", { name: "Checks, turn 1" }).getByRole("textbox").fill("abc"); await page.keyboard.press("End"); await page.keyboard.press("Control+s"); await expect(page.getByText("Saved as revision 2.")).toBeVisible(); await page.keyboard.type("def");
  await expect(page.getByRole("list", { name: "Checks, turn 1" })).toContainText("abcdef");
  await page.getByLabel("User says, turn 1").fill("x".repeat(5000)); await expect(page.getByText("5,000 characters. The most is 4,096.")).toBeVisible(); await expect(page.getByLabel("User says, turn 1")).toHaveValue("x".repeat(5000));
  await page.keyboard.press("Control+s"); await expect(page.getByRole("alert")).toHaveText("Turn 1: shorten what the user says."); await page.screenshot({ path: testInfo.outputPath("too-long.png"), animations: "disabled" });
  await page.getByLabel("User says, turn 1").fill("Short"); await page.keyboard.press("Control+s"); await expect(page.getByText("Saved as revision 3.")).toBeVisible();
  const latest = await (await request.get(`${runPhantom.url}/api/evaluations/scenarios/${scenarioId}`)).json() as { scenario: unknown };
  expect((await request.put(`${runPhantom.url}/api/evaluations/scenarios/${scenarioId}`, { data: { expectedVersion: 3, scenario: { ...latest.scenario as object, name: "Renamed elsewhere" } } })).ok()).toBe(true);
  await page.keyboard.press("Control+s"); await expect(page.getByText("Revision 4 was saved somewhere else. It is shown now.")).toBeVisible(); await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Renamed elsewhere");
  expect((await request.delete(`${runPhantom.url}/api/evaluations/scenarios/${scenarioId}`)).ok()).toBe(true);
  await page.getByRole("button", { name: "Play conversation" }).click(); await expect(page.getByRole("alert")).toContainText("This page holds the last copy."); await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Save as a new conversation" }).click(); await expect(page.getByText("Saved as revision 1.")).toBeVisible();
});

test("the player's form names and opens an unfinished check and explains its shared limit", async ({ page, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => null, async calls => {
    await page.goto(`${runPhantom.url}/evaluations/conversations/played`);
    await page.getByLabel("Name", { exact: true }).fill("N"); await page.getByLabel("Goal", { exact: true }).fill("G"); await page.getByLabel("First message").fill("Hi"); for (const box of await page.locator(".conversation-consent input").all()) await box.check();
    await page.getByRole("button", { name: "Add check, last turn" }).click(); await page.getByRole("button", { name: /^Uses at most a number of tokens/ }).click();
    const field = page.getByRole("list", { name: "Checks, last turn" }).getByRole("spinbutton"); await field.pressSequentially("1e"); await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.getByRole("button", { name: /^Play, up to/ }).click(); await expect(page.locator(".evaluation-alert")).toHaveText(/^Checks on the last turn: “.+” is not a number\.$/); await expect(field).toBeFocused();
    for (let count = 0; count < 6; count++) { await page.getByRole("button", { name: "Add check, every turn" }).click(); await page.getByRole("button", { name: /^Response is valid JSON/ }).click(); }
    await expect(page.getByText("Both lists together can have 8 checks. Remove one to add another.")).toHaveCount(2); expect(calls).toHaveLength(0);
  });
});

test("a withdrawn played pass says why, and a refused copy keeps the focus", async ({ page, runPhantom }) => {
  const turn = { index: 0, turnId: "t", user: "Hi", reply: "ok", runId: "r", status: "inconclusive", reason: "New steps arrived after this turn was checked. Play the conversation again.", rules: [{ kind: "errors", max: 0 }], sideEffects: "may_have_occurred",
    checks: [{ status: "pass", source: "code", evaluatorVersion: "code:2", score: null, reason: "", spanIds: [], redacted: false, truncated: false }] };
  await page.route("**/api/evaluations/conversations/gone", route => route.fulfill({ json: { id: "gone", kind: "played", name: "Gone", conversationId: "c", endpointName: "a", scenario: null, status: "completed", verdict: "inconclusive", repeatable: false, stopReason: "playerFinished", playerCostUsd: 0, createdAt: Date.now(), completedAt: Date.now(), turns: [turn] } }));
  await page.goto(`${runPhantom.url}/evaluations/conversations/played/gone`); await expect(page.locator(".conversation-outcome")).toContainText("A trace changed after it was checked, so this result no longer counts.");
  let run = ""; for (let index = 0; index < 14; index++) { run = await exportTurn(runPhantom.url, { replayRunId: `turn-${index}`, conversationId: "long", userMessage: `Message ${index}`, messages: [], conversationTurn: { index } }, { reply: "ok" }); }
  await page.goto(`${runPhantom.url}/evaluations/conversations/new?from=run`); const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Run in conversation").selectOption(run); await dialog.getByRole("button", { name: "Start from messages" }).click(); await expect(dialog.getByRole("alert")).toBeFocused();
});

test("a slow look before Play never offers old text, and a result says which revision it belongs to", async ({ page, request, runPhantom }, testInfo) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async () => {
    const { scenarioId } = await saveConversation(request, runPhantom.url, { ...refund, turns: refund.turns.slice(0, 1) }), one = `**/api/evaluations/scenarios/${scenarioId}`;
    await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`); await expect(page.getByLabel("User says, turn 1")).toBeVisible();
    const hold = async () => { let release = () => {}, reading = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), began = new Promise<void>(resolve => { reading = resolve; });
      await page.route(one, async route => { if (route.request().method() !== "GET") return route.continue(); const response = await route.fetch(); reading(); await held; await route.fulfill({ response }).catch(() => {}); });
      await page.getByRole("button", { name: "Play conversation" }).click(); await began; return async () => { release(); await page.unroute(one); }; };
    let release = await hold(); await page.getByLabel("User says, turn 1").fill("Saved meanwhile"); await page.keyboard.press("Control+s"); await expect(page.getByText("Saved as revision 2.")).toBeVisible(); await release();
    await expect(page.getByRole("dialog")).toContainText("from revision 2"); await page.keyboard.press("Escape");
    release = await hold(); await page.getByLabel("User says, turn 1").fill("Not saved"); await release();
    await expect(page.getByText("You changed the script. Save it before you play it.")).toBeVisible(); await expect(page.getByRole("dialog")).toHaveCount(0); await expect(page.getByLabel("User says, turn 1")).toHaveValue("Not saved");
    await page.getByLabel("User says, turn 1").fill("Saved meanwhile"); await play(page); await expect(verdict(page)).toContainText("The turn passed.", { timeout: 20_000 });
    await page.setViewportSize({ width: 390, height: 844 }); await expect(page.getByRole("button", { name: "Passed See the result" })).toBeVisible(); await page.getByLabel("User says, turn 1").fill("Later");
    await expect(page.getByRole("button", { name: "Passed Revision 2, before your changes" })).toBeVisible(); await page.keyboard.press("Control+s"); await expect(page.getByRole("button", { name: "Passed Revision 2, not the latest" })).toBeVisible(); await page.screenshot({ path: testInfo.outputPath("jump-390.png"), animations: "disabled" });
  });
});

test("a newer revision keeps the cursor, Play opens once, and the wait for the player is not called the agent's", async ({ page, request, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async () => {
    const { scenarioId } = await saveConversation(request, runPhantom.url, { ...refund, turns: refund.turns.slice(0, 1) }), one = `${runPhantom.url}/api/evaluations/scenarios/${scenarioId}`; await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
    const field = page.getByLabel("User says, turn 1"); await field.click();
    expect((await request.put(one, { data: { expectedVersion: 1, scenario: { ...refund, turns: [{ ...refund.turns[0], user: "Newer" }] } } })).ok()).toBe(true);
    await page.keyboard.press("Control+s"); await expect(field).toHaveValue("Newer"); await expect(field).toBeFocused();
    let reads = 0, release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(one, async route => { if (route.request().method() === "GET" && ++reads > 1) await held; await route.continue().catch(() => {}); });
    const button = page.getByRole("button", { name: "Play conversation" }); await button.dblclick(); const dialog = page.getByRole("dialog"); await dialog.getByLabel(consent).check(); await dialog.getByRole("button", { name: /^Send/ }).click(); await expect(dialog).toHaveCount(0);
    release(); await expect(verdict(page)).toContainText("The turn passed.", { timeout: 20_000 }); await expect(page.getByRole("dialog")).toHaveCount(0);
  });
  const passed = { status: "pass", source: "code", evaluatorVersion: "code:2", score: null, reason: "", spanIds: [], redacted: false, truncated: false }, turn = { user: "Hi", reply: "ok", runId: "r", status: "pass", reason: "", rules: [{ kind: "errors", max: 0 }], checks: [passed], sideEffects: "may_have_occurred" };
  const run = { kind: "played", name: "Waiting", conversationId: "c", endpointName: "a", scenario: null, repeatable: false, playerCostUsd: 0, createdAt: Date.now(), completedAt: null };
  await page.route("**/api/evaluations/conversations/waiting", route => route.fulfill({ json: { ...run, id: "waiting", status: "running", verdict: null, stopReason: null, turns: [{ ...turn, index: 0, turnId: "a" }] } }));
  await page.goto(`${runPhantom.url}/evaluations/conversations/played/waiting`); await expect(page.locator(".conversation-outcome")).toContainText("The player is writing message 2."); await expect(page.getByText("Agent is working")).toHaveCount(0);
  const lost = { ...turn, status: "inconclusive", checks: [] };
  await page.route("**/api/evaluations/conversations/late", route => route.fulfill({ json: { ...run, id: "late", status: "completed", verdict: "inconclusive", stopReason: "evidenceMissing", turns: [{ ...lost, index: 0, turnId: "a", reason: "New steps arrived." }, { ...lost, index: 1, turnId: "b", reason: "No trace arrived for this turn." }] } }));
  await page.goto(`${runPhantom.url}/evaluations/conversations/played/late`); await expect(page.locator(".conversation-outcome")).toContainText("Stopped at turn 2, because a trace could not be checked.");
});

test("the player's form shows a missing key at once, sends the limits it shows, and a failed check is the first thing said", async ({ page, runPhantom }) => {
  const setup = { player: { provider: "openai", model: "gpt-4.1", goal: "G" }, opening: "Hi", maxTurns: 2, maxCostUsd: 0.05, turnTimeoutMs: 45_000, traceWaitMs: 3000, everyTurnRules: [], finalRules: [{ kind: "json" }] };
  const run = { id: "limits", kind: "played", name: "Limits", conversationId: "c", endpointName: "support-agent", scenario: null, status: "completed", verdict: "fail", repeatable: false, stopReason: "turnLimit", playerCostUsd: 0, createdAt: Date.now(), completedAt: Date.now(), setup,
    turns: [{ index: 0, turnId: "a", user: "Hi", reply: "ok", runId: "r", status: "fail", reason: "No", rules: [{ kind: "json" }], sideEffects: "may_have_occurred", checks: [{ status: "fail", source: "code", evaluatorVersion: "code:2", score: 0, reason: "The response is not valid JSON.", spanIds: [], redacted: false, truncated: false }] }] };
  await page.route("**/api/evaluations/conversations/limits", route => route.fulfill({ json: run }));
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => null, async () => {
    await page.goto(`${runPhantom.url}/evaluations/conversations/played/limits`); await expect(page.locator(".conversation-outcome")).toContainText("A check on the last turn failed. The limit of 1 turn was reached");
    await page.goto(`${runPhantom.url}/evaluations/conversations/played?from=limits`); await expect(page.getByRole("heading", { name: "Let a model play the user" })).toBeFocused();
    await expect(page.getByText("No OpenAI key is saved.")).toBeVisible(); await expect(page.getByRole("link", { name: "Add one in Settings" })).toHaveAttribute("target", "_blank");
    await page.getByText("Time limits").click(); await expect(page.getByLabel("Time for each turn").locator("option:checked")).toHaveText("45 seconds"); await expect(page.getByLabel("Wait for the trace").locator("option:checked")).toHaveText("3 seconds");
  });
});

test("the cursor is never lost to a newer revision, and Save and play works while an earlier press still reads", async ({ page, request, runPhantom }) => {
  await withAgent(runPhantom.runtime.profile, runPhantom.url, () => correct[0], async () => {
    const { scenarioId } = await saveConversation(request, runPhantom.url), one = `${runPhantom.url}/api/evaluations/scenarios/${scenarioId}`; await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`);
    await page.getByLabel("User says, turn 3").click(); expect((await request.put(one, { data: { expectedVersion: 1, scenario: { ...refund, turns: refund.turns.slice(0, 1) } } })).ok()).toBe(true);
    await page.keyboard.press("Control+s"); await expect(page.getByLabel(/^User says/)).toHaveCount(1); await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeFocused();
    let release = () => {}, reading = () => {}; const held = new Promise<void>(resolve => { release = resolve; }), began = new Promise<void>(resolve => { reading = resolve; });
    await page.route(one, async route => { if (route.request().method() === "GET") { reading(); await held; } await route.continue().catch(() => {}); });
    await page.getByRole("button", { name: "Play conversation" }).click(); await began; await page.getByLabel("User says, turn 1").fill("Changed"); await page.getByRole("button", { name: "Save and play" }).click();
    await expect(page.getByRole("dialog")).toContainText("from revision 3"); await page.keyboard.press("Escape"); release(); await page.waitForTimeout(400); await expect(page.getByRole("dialog")).toHaveCount(0); await expect(page.getByText("You changed the script.")).toHaveCount(0);
  });
});

test("focus reaches a heading after an empty form is chosen and after a clear from elsewhere", async ({ page, request, runPhantom }) => {
  await page.goto(`${runPhantom.url}/evaluations/conversations/played?from=nope`); await page.getByRole("link", { name: "Start with an empty form" }).click();
  await expect(page.getByLabel("Goal", { exact: true })).toBeVisible(); await expect(page.getByRole("heading", { name: "Let a model play the user" })).toBeFocused();
  const { scenarioId } = await saveConversation(request, runPhantom.url); await page.goto(`${runPhantom.url}/evaluations/conversations/${scenarioId}`); await page.getByLabel("User says, turn 1").fill("Typing");
  expect((await request.post(`${runPhantom.url}/api/clear`)).ok()).toBe(true); await expect(page).toHaveURL(/\/evaluations\/conversations$/); await expect(page.getByRole("heading", { name: "Conversations", exact: true })).toBeFocused();
  await page.goto(`${runPhantom.url}/evaluations/datasets`); await page.goto(`${runPhantom.url}/evaluations/conversations`); await expect(page.getByRole("link", { name: "Write a conversation" })).toBeVisible();
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});
