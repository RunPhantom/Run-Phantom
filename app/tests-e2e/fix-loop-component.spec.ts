import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { FixCheckView } from "../../src/evaluations/fix-loop-protocol";
import { startFixLoopHost } from "./fix-loop-host";
import { answer, ASKS, code, judged, limited, listed, ONCE, overview, plan, snapshot, source, states, unpriced, view, type Answers, type Sent } from "./fix-loop-states";

let host: Awaited<ReturnType<typeof startFixLoopHost>>;
test.beforeAll(async () => { host = await startFixLoopHost(); });
test.afterAll(() => host.stop());

async function open(page: Page, answers: Answers = {}, { theme = "light", query = "" } = {}): Promise<Sent[]> {
  await page.addInitScript(value => { const set = () => document.documentElement?.setAttribute("data-theme", value); set(); document.addEventListener("DOMContentLoaded", set); }, theme);
  const sent = await answer(page, answers);
  await page.goto(host.url + query);
  return sent;
}
const ran = (view: FixCheckView): Answers => ({ overview: overview({ checks: [listed(view)], ...(view.source.kind === "rules" ? { sources: [] } : {}) }), check: view });
const starts = (sent: Sent[]) => sent.filter(item => item.method === "POST" && item.path === "/fix-checks");
const panel = (page: Page) => page.getByRole("dialog", { name: "Check my fix" });

test("says what will happen before it runs anything, and sends exactly that", async ({ page }) => {
  const sent = await open(page);
  await page.getByRole("button", { name: "Check my fix" }).click();
  await expect(panel(page).getByRole("radio", { name: /Refund needs confirmation/ })).toBeChecked();
  await expect(panel(page)).toContainText("This runs your agent 5 times. It may call paid models and change real data.");
  await panel(page).getByLabel("How many times").selectOption("3");
  await expect(panel(page)).toContainText("This runs your agent 3 times.");
  expect(starts(sent)).toEqual([]);
  await panel(page).getByRole("button", { name: "Run my agent 3 times" }).click();
  await expect(panel(page).getByRole("heading", { name: "Waiting for your agent to answer" })).toBeFocused();
  expect(starts(sent)).toEqual([{ method: "POST", path: "/fix-checks", body: { source: { kind: "experiment", experimentId: "experiment-1", caseId: "case-1" }, runs: 3, operationKey: expect.any(String), allowSideEffects: true } }]);
});

test("a list price is not called a reported cost", async ({ page }) => {
  for (const [changes, text] of [[{}, "$0.0042 reported"], [{ costEstimated: true }, "$0.0042 at list prices"], [{ costUsd: null }, "Cost not known"]] as const) {
    const [first, second] = states.fixed.repeats;
    await open(page, ran({ ...states.fixed, repeats: [first, { ...second, ...changes }] }));
    await page.getByRole("button", { name: states.fixed.result.headline }).click();
    await expect(panel(page)).toContainText(text);
  }
});

for (const own of [true, false]) test(`an agent that Run Phantom cannot start gets a command for the terminal, ${own ? "for the person's own command" : "without a registered agent"}`, async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const command = "runphantom eval prove --experiment experiment-1 --case case-1 -- YOUR_COMMAND", problem = own ? "Your own command (bun agent.ts) made this run, so only you can start it again. Run it from your terminal." : "Run Phantom does not know how to run support-agent. In your coding agent, open the repository of this agent and run /setup-agent-replay. Then try again. Or run your agent from your terminal.";
  const answers: Answers = { plan: plan({ agentReady: false, problem, terminal: { command, own } }) }, sent = await open(page, answers);
  await page.getByRole("button", { name: "Check my fix" }).click();
  const terminal = panel(page).getByRole("group", { name: "From your terminal" });
  await expect(terminal).toContainText(problem); await expect(terminal).toContainText(own ? "with the whole command as you used it" : "with the command that starts your agent, such as bun agent.ts");
  await expect(terminal).toContainText("It asks before it runs your agent 5 times.");
  await expect(panel(page).getByRole("button", { name: /^Run my agent/ })).toHaveCount(0);
  await panel(page).getByLabel("How many times").selectOption("3");
  await terminal.getByRole("button", { name: "Copy command" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("runphantom eval prove --experiment experiment-1 --case case-1 --runs 3 -- YOUR_COMMAND");
  for (const width of [390, 1440]) { await page.setViewportSize({ width, height: 900 }); expect(await page.evaluate("document.scrollingElement.scrollWidth <= innerWidth + 1")).toBe(true); await page.screenshot({ path: info.outputPath(`terminal-${width}.png`) }); }
  expect(starts(sent)).toEqual([]);
  // The answer of the command appears here once the person comes back to the page.
  Object.assign(answers, { overview: overview({ checks: [listed(states.fixed)] }), check: states.fixed }); await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await expect(panel(page)).toContainText("Latest check, for the case");
});

test("a model judge needs its own agreement, for the number of calls shown", async ({ page }) => {
  const sent = await open(page, { plan: judged });
  await page.getByRole("button", { name: "Check my fix" }).click();
  const run = panel(page).getByRole("button", { name: /^Run my agent/ });
  await expect(run).toBeDisabled();
  await expect(run).toHaveAccessibleDescription("Agree to the model judge first.");
  await expect(panel(page).getByText("Up to 6 judge calls")).toBeVisible();
  await expect(panel(page).getByText("Receives the case input, the messages, the response and your requirements.")).toBeVisible();
  await panel(page).getByRole("checkbox", { name: "Send this to OpenAI. It uses your saved key, and there is no cost limit." }).check();
  await run.click();
  await expect.poll(() => starts(sent)[0]?.body).toMatchObject({ allowModelJudges: true });
});

test("a judge with requirements shows the ones that were not met, with its reasons", async ({ page }) => {
  await open(page, { overview: overview({ checks: [listed(states.requirements)] }), check: states.requirements });
  await page.getByRole("button", { name: "Fails differently 1 of 2" }).click();
  const runs = panel(page).getByRole("region", { name: "Runs" });
  await expect(runs).toContainText("Another failure than the original");
  await expect(runs).toContainText("Not met: Stays polite");
  await expect(runs).toContainText("It blames the customer for the wrong size.");
  await expect(runs).not.toContainText("requirements met");
});

test("a judge with requirements needs a cost limit, and cannot start without a known price", async ({ page }) => {
  const answers: Answers = { plan: limited }, sent = await open(page, answers);
  await page.getByRole("button", { name: "Check my fix" }).click();
  await expect(panel(page).getByLabel("Cost limit (USD)")).toHaveValue("0.0615");
  await panel(page).getByRole("checkbox", { name: "Send this to OpenAI, for at most $0.0615" }).check();
  await panel(page).getByRole("button", { name: /^Run my agent/ }).click();
  await expect.poll(() => starts(sent)[0]?.body).toMatchObject({ judgeConsent: { maxCalls: 5, maxCostUsd: 0.0615 } });
  answers.plan = unpriced;
  await page.reload();
  await page.getByRole("button", { name: "Check my fix" }).click();
  await expect(panel(page).getByText("No price is known for this model, so a limit cannot be enforced. Choose another model.")).toBeVisible();
  await expect(panel(page).getByRole("button", { name: /^Run my agent/ })).toBeDisabled();
});

test("a run without checks starts with what went wrong in it", async ({ page }) => {
  const sent = await open(page, { overview: overview({ sources: [] }), plan: plan({ checks: [{ rule: ONCE, status: "fail", reason: "issue_refund was called 2 times. The limit is 1.", actual: null, expected: null, spanIds: ["a", "b"], judge: false }] }) });
  await page.getByRole("button", { name: "Check my fix" }).click();
  const check = panel(page).getByRole("group", { name: "Check 1" });
  await expect(check).toContainText("issue_refund is called at most once with the same orderId");
  await expect(check).toContainText("issue_refund was called 2 times.");
  await panel(page).getByRole("button", { name: /^Run my agent/ }).click();
  await expect.poll(() => starts(sent)[0]?.body).toMatchObject({ source: { kind: "rules", runId: "run-1", rules: [ONCE, { kind: "tools", operation: "required", names: ["issue_refund"] }] } });
});

test("a run that shows nothing wrong asks for a check first", async ({ page }) => {
  const sent = await open(page, { overview: overview({ sources: [] }), snapshot: snapshot({ tools: [], metrics: { ...snapshot().metrics, toolCalls: 0 } }), plan: plan({ checks: [{ rule: ASKS, status: "pass", reason: "The response contains the text.", actual: null, expected: null, spanIds: [], judge: false }], problem: "The original run did not fail a check, so there is no failure to compare with." }) });
  await page.getByRole("button", { name: "Check my fix" }).click();
  const run = panel(page).getByRole("button", { name: /^Run my agent/ });
  await expect(panel(page)).toContainText("Say what a good run does.");
  await expect(run).toHaveAccessibleDescription("Add at least one check.");
  await panel(page).getByRole("button", { name: "Add check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^Response contains some text/ }).click();
  await expect(run).toHaveAccessibleDescription("Enter the text to look for.");
  await panel(page).getByLabel("Text", { exact: true }).fill("Shall I");
  await expect(panel(page).getByRole("group", { name: "Check 1" })).toContainText("Response contains “Shall I”");
  await expect(run).toHaveAccessibleDescription(/did not fail a check/);
  await expect(run).toBeDisabled();
  expect(sent.filter(item => item.path === "/fix-checks/plan").at(-1)!.body).toEqual({ source: { kind: "rules", runId: "run-1", rules: [ASKS] } });
  await panel(page).getByRole("button", { name: /^Remove check 1/ }).click();
  await expect(panel(page).getByRole("button", { name: "Add check" })).toBeFocused();
  expect(starts(sent)).toEqual([]);
});

test("follows a check to its answer, also while the panel is closed", async ({ page }) => {
  const answers = ran(states.running), sent = await open(page, answers);
  await page.getByRole("button", { name: "Checking the fix" }).click();
  await expect(panel(page).getByRole("heading", { name: "Run 3 of 5" })).toBeVisible();
  await expect(panel(page).getByRole("listitem").filter({ hasText: "Waiting" })).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Checking the fix" })).toBeFocused();
  Object.assign(answers, ran(states.failing));
  const done = page.getByRole("button", { name: "Still failing 2 of 5" });
  await expect(done).toBeVisible();
  await done.click();
  await expect(panel(page).getByRole("heading", { name: "Still failing 2 of 5" })).toBeVisible();
  await expect(panel(page)).toContainText("Same as run 2");
  await expect(panel(page).getByRole("link", { name: "Open run 4" })).toHaveAttribute("href", "/runs/repeat-4");
  expect(starts(sent)).toEqual([]);
});

/** Plays the daemon's event stream, so a test decides when something arrives. */
async function events(page: Page): Promise<(event: string, data?: unknown) => void> {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(url => url.pathname === "/ws", socket => { sockets.push(socket); });
  return (event, data = {}) => { for (const socket of sockets) socket.send(JSON.stringify({ event, data })); };
}
test("an answer that late steps take back leaves the button and the panel", async ({ page }) => {
  const emit = await events(page), answers = ran(states.fixed);
  await open(page, answers);
  await page.getByRole("button", { name: "Fixed 5 of 5" }).click();
  await expect(panel(page).getByRole("heading", { name: "Fixed 5 of 5" })).toBeVisible();
  const late = view("couldNotCheck", "Could not check 1 of 5", states.fixed.repeats);
  Object.assign(answers, ran(late));
  emit("spans", { runIds: ["repeat-5"] });
  await expect(panel(page).getByRole("heading", { name: "Could not check 1 of 5" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Could not check 1 of 5" })).toBeFocused();
});

test("clearing the workspace removes the answer from the page", async ({ page }) => {
  const emit = await events(page), answers = ran(states.failing);
  await open(page, answers);
  await page.getByRole("button", { name: "Still failing 2 of 5" }).click();
  await expect(panel(page)).toContainText("I refunded $129");
  Object.assign(answers, { overview: overview({ sources: [] }), check: 410, plan: 404 });
  emit("clear");
  await expect(panel(page)).not.toContainText("I refunded $129");
  await expect(panel(page)).toContainText("This run has no checks yet.");
});

test("agreement to the judge holds only for the question that was asked", async ({ page }) => {
  const sent = await open(page, { plan: judged });
  await page.getByRole("button", { name: "Check my fix" }).click();
  const run = panel(page).getByRole("button", { name: /^Run my agent/ });
  await panel(page).getByRole("checkbox").check();
  await expect(run).toBeEnabled();
  await panel(page).getByLabel("How many times").selectOption("9");
  await expect(panel(page).getByText("Up to 10 judge calls")).toBeVisible();
  await expect(panel(page).getByRole("checkbox")).not.toBeChecked();
  await expect(run).toBeDisabled();
  expect(starts(sent)).toEqual([]);
});

test("closing the panel to look at the run keeps what was written", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Check my fix" }).click();
  await panel(page).getByRole("radio", { name: /Other checks/ }).check();
  await panel(page).getByRole("button", { name: "Add check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^A tool is never called/ }).click();
  for (let suggested = 0; suggested < 2; suggested++) await panel(page).getByRole("button", { name: /^Remove check 1/ }).click();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Check my fix" }).click();
  await expect(panel(page).getByRole("radio", { name: /Other checks/ })).toBeChecked();
  await expect(panel(page).getByRole("group", { name: /^Check/ })).toHaveCount(1);
  await expect(panel(page).getByRole("group", { name: "Check 1" })).toContainText("Which tools are called");
});

test("another run starts from the last settings, and works without a secure page", async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(crypto, "randomUUID", { value: undefined }); });
  const sent = await open(page, ran({ ...states.failing, planned: 2 }));
  await page.getByRole("button", { name: "Still failing 2 of 5" }).click();
  await panel(page).getByRole("button", { name: "Check again" }).click();
  await panel(page).getByRole("button", { name: "Run my agent 2 times" }).click();
  await expect.poll(() => (starts(sent)[0]?.body as { operationKey: string } | undefined)?.operationKey).toMatch(/^[0-9a-f]{32}$/);
});

test("opening one of the runs gets the panel out of the way", async ({ page }) => {
  await open(page, ran(states.failing));
  await page.getByRole("button", { name: "Still failing 2 of 5" }).click();
  await panel(page).getByRole("link", { name: "Open run 4" }).click();
  await expect(panel(page)).toHaveCount(0);
});

test("says which other check is running and leads to it", async ({ page }) => {
  await open(page, { plan: plan({ busy: { id: "check-1", runId: "run-1", runName: "Cancel order 18" } }), check: states.running });
  await page.getByRole("button", { name: "Check my fix" }).click();
  await expect(panel(page).getByRole("button", { name: /^Run my agent/ })).toBeDisabled();
  await expect(panel(page)).toContainText("A fix check of “Cancel order 18” is running.");
  await panel(page).getByRole("button", { name: "Open that check" }).click();
  await expect(panel(page).getByRole("heading", { name: "Run 3 of 5" })).toBeFocused();
  await expect(panel(page).getByRole("button", { name: "Stop" })).toBeEnabled();
});

test("a silent daemon is noticed, and nothing goes on counting", async ({ page }) => {
  const answers = ran(states.running);
  await open(page, answers);
  await page.getByRole("button", { name: "Checking the fix" }).click();
  await expect(panel(page)).toContainText("1 min 15 s");
  answers.check = 503;
  await expect(panel(page).getByText("Run Phantom does not answer. This is what it said last.")).toBeInViewport();
  await expect(panel(page)).not.toContainText("The check goes on");
  answers.check = states.failing;
  await expect(panel(page).getByRole("heading", { name: "Still failing 2 of 5" })).toBeVisible();
});

test("stops on request and says what may have happened", async ({ page }) => {
  await open(page, ran(states.running));
  await page.getByRole("button", { name: "Checking the fix" }).click();
  await panel(page).getByRole("button", { name: "Stop" }).click();
  await expect(panel(page)).toContainText("Stopped by you. A run that had started may still have changed data.");
  await expect(panel(page).getByRole("button", { name: "Check again" })).toBeVisible();
});

test("never shows an answer that was not given as fixed", async ({ page }) => {
  for (const [name, headline, text] of [["stopped", "Could not check 5 of 5", "a run without a trace proves nothing"], ["moved", "Could not check", "data/orders.json"], ["different", "Fails differently 1 of 5", "Another failure than the original"]] as const) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await open(page, ran(states[name]));
    await page.getByRole("button", { name: headline, exact: true }).click();
    await expect(panel(page)).toContainText(text);
    await expect(panel(page)).not.toContainText("Fixed");
    await page.keyboard.press("Escape");
  }
});

test("lists changed files, prompts first", async ({ page }) => {
  await open(page, ran(states.failing));
  const line = page.getByRole("button", { name: "4 files changed since the baseline" });
  await line.click();
  await expect(page.getByRole("list").filter({ hasText: "prompts/support.md" }).getByRole("listitem").first()).toHaveText("prompts/support.mdPrompt · Changed");
  await page.getByRole("button", { name: "Still failing 2 of 5" }).click();
  await panel(page).getByRole("button", { name: "4 files changed since the original run" }).click();
  await expect(panel(page)).toContainText("src/confirm.ts");
});

test("does not guess a code version", async ({ page }) => {
  const nothing = { ...code, status: "notRecorded" as const, files: [], count: 0, complete: false, before: null, after: null };
  await open(page, { change: nothing });
  await expect(page.getByText("Code version not recorded", { exact: true })).toBeVisible();
});

test("a fix leads to the dataset that decides the release gate, and an open failure does not", async ({ page }) => {
  const next = panel(page).getByRole("link", { name: "Run and compare the dataset" });
  await open(page, ran(states.fixed));
  await page.getByRole("button", { name: "Fixed 5 of 5" }).click();
  await expect(next).toHaveAttribute("href", "/evaluations/datasets/dataset-1?version=latest");
  await page.unrouteAll();
  await open(page, ran(states.failing));
  await page.getByRole("button", { name: "Still failing 2 of 5" }).click();
  await expect(panel(page).getByRole("button", { name: "Check again" })).toBeVisible();
  await expect(next).toHaveCount(0);
});

test("saves the input as a case with these checks", async ({ page }) => {
  const sent = await open(page, ran(states.own));
  await page.getByRole("button", { name: "Fixed 5 of 5" }).click();
  await panel(page).getByRole("button", { name: "Save as case" }).click();
  await panel(page).getByRole("button", { name: "Cancel" }).click();
  await expect(panel(page).getByRole("button", { name: "Save as case" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel(page).getByLabel("Case name")).toBeFocused();
  await expect(panel(page).getByLabel("Dataset").getByRole("option")).toHaveText(["Support agent (11 cases)", "New dataset"]);
  await panel(page).getByLabel("Case name").fill("Asks before a refund");
  await panel(page).getByRole("button", { name: "Save case" }).click();
  await expect(panel(page).getByRole("link", { name: "Refund order 4471" })).toBeFocused();
  expect(sent.find(item => item.path.endsWith("/case"))!.body).toEqual({ name: "Asks before a refund", datasetId: "dataset-1" });
});

test("copies the brief, or shows it when the browser refuses", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const answers: Answers = { brief: "# Fix brief\nThis brief does not prove a fix.\n" };
  await open(page, answers);
  await page.getByRole("button", { name: "Copy fix brief" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copied" })).toBeFocused();
  // The clipboard of Windows writes its own line endings.
  expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(answers.brief);
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("refused")); });
  await page.getByRole("button", { name: /Copied|Copy fix brief/ }).click();
  await expect(page.getByRole("dialog", { name: "Copy the fix brief" }).getByLabel("Fix brief")).toHaveValue(answers.brief as string);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Copy fix brief" })).toBeFocused();
  answers.brief = 409;
  await page.getByRole("button", { name: "Copy fix brief" }).click();
  await expect(page.getByRole("alert")).toHaveText("Run Phantom could not do this.");
});

test("errors keep a way forward", async ({ page }) => {
  const answers: Answers = { overview: 500 };
  await open(page, answers);
  await page.getByRole("button", { name: "Check my fix" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("Could not read the checks of this run.");
  answers.overview = overview();
  await panel(page).getByRole("button", { name: "Try again" }).click();
  await expect(panel(page).getByRole("button", { name: "Run my agent 5 times" })).toBeEnabled();
});

test("shows no button for a run that gives no reason for one", async ({ page }) => {
  await open(page, { overview: overview({ sources: [] }) }, { query: "?failed=0" });
  await expect(page.getByRole("button", { name: "Copy fix brief" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check my fix" })).toHaveCount(0);
});

test("the whole check works by keyboard", async ({ page }) => {
  const sent = await open(page);
  await expect(page.getByRole("button", { name: "Check my fix" })).toBeVisible();
  await page.keyboard.press("Tab"); await page.keyboard.press("Enter");
  await expect(panel(page)).toBeVisible();
  const run = panel(page).getByRole("button", { name: "Run my agent 5 times" });
  await expect(run).toBeEnabled();
  for (let count = 0; count < 12 && !await run.evaluate(element => element === document.activeElement); count++) await page.keyboard.press("Tab");
  await expect(run).toBeFocused();
  expect(starts(sent)).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(panel(page).getByRole("heading", { name: "Waiting for your agent to answer" })).toBeFocused();
  expect(starts(sent)).toHaveLength(1);
});

for (const width of [320, 390, 768, 1440]) for (const theme of ["light", "dark"]) test(`fits ${width} pixels in ${theme}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  for (const view of [states.long, states.own]) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await open(page, ran(view), { theme });
    await page.getByRole("button", { name: view.result.headline }).click();
    await expect(panel(page).getByRole("heading", { name: view.result.headline })).toBeVisible();
    const change = panel(page).getByRole("button", { name: /files changed/ });
    if (await change.count()) await change.click();
    expect(await panel(page).evaluate(element => [element.scrollWidth - element.clientWidth, document.documentElement.scrollWidth - innerWidth])).toEqual([0, 0]);
  }
});

test("a run is not called fixed while another of its failed cases is open", async ({ page }) => {
  const other = { ...source, caseId: "case-2", caseName: "Never refunds alone" }, answers: Answers = { overview: overview({ sources: [source, other], checks: [listed(states.fixed)] }), check: states.fixed };
  await open(page, answers);
  await page.getByRole("button", { name: "1 case left to check" }).click();
  await expect(panel(page).getByRole("radio", { name: /Never refunds alone/ })).toBeChecked();
  await panel(page).getByText("Earlier checks of this run (1)").click();
  await panel(page).getByRole("button", { name: /Fixed 5 of 5 Refund needs confirmation/ }).click();
  await expect(panel(page)).toContainText("For the case “Refund needs confirmation”");
  answers.overview = overview({ sources: [source, other], checks: [listed({ ...states.fixed, id: "check-2", source: { kind: "experiment", experimentId: "experiment-1", caseId: "case-2" } }), listed(states.fixed)] });
  await page.reload();
  await expect(page.getByRole("button", { name: "Fixed 5 of 5" })).toBeVisible();
});

test("an answer of other checks is found again, and one on screen stays there", async ({ page }) => {
  const own = { ...states.own, id: "check-own" }, answers: Answers = { overview: overview({ sources: [source], checks: [listed(own)] }), check: own };
  await open(page, answers);
  await page.getByRole("button", { name: "1 case left to check" }).click();
  await expect(panel(page)).toContainText("Latest check, for checks written for this run: Fixed 5 of 5.");
  await panel(page).getByRole("button", { name: "Open it" }).click();
  await expect(panel(page).getByRole("heading", { name: "Fixed 5 of 5" })).toBeFocused();
  // It is opened while it runs, and then it ends.
  const running = { ...states.running, id: "check-own", caseName: null, source: own.source };
  answers.overview = overview({ sources: [source], checks: [listed(running)] }); answers.check = running;
  await page.reload();
  await page.getByRole("button", { name: "Checking the fix" }).click();
  await expect(panel(page).getByRole("heading", { name: "Run 3 of 5" })).toBeVisible();
  answers.overview = overview({ sources: [source], checks: [listed(own)] }); answers.check = own;
  await expect(panel(page).getByRole("heading", { name: "Fixed 5 of 5" })).toBeVisible();
});

test("a check that starts elsewhere does not take the form away", async ({ page }) => {
  const other = { ...states.fixed, id: "check-1" }, mine = { ...source, caseId: "case-2", caseName: "Never refunds alone" }, answers: Answers = { overview: overview({ sources: [mine, source], checks: [listed(other)] }), check: other };
  await open(page, answers);
  await page.getByRole("button", { name: "1 case left to check" }).click();
  await panel(page).getByRole("radio", { name: /Other checks/ }).check();
  await panel(page).getByRole("button", { name: "Add check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^Response contains some text/ }).click();
  await panel(page).getByLabel("Text", { exact: true }).last().fill("paid");
  const running = { ...states.running, id: "check-2" };
  answers.overview = overview({ sources: [mine, source], checks: [listed(running), listed(other)] }); answers.check = running;
  await page.evaluate(() => { window.dispatchEvent(new Event("visibilitychange")); });
  await expect(page.getByRole("button", { name: "Checking the fix", includeHidden: true })).toHaveCount(1);
  await expect(panel(page).locator("textarea:focus")).toHaveValue("paid");
});

test("check again asks the question on screen, and what was written is put aside", async ({ page }) => {
  const own = { ...states.own, id: "check-own", planned: 3 }, answers: Answers = { overview: overview({ sources: [source], checks: [listed(own)] }), check: own };
  await open(page, answers);
  await page.getByRole("button", { name: "1 case left to check" }).click();
  await panel(page).getByRole("radio", { name: /Other checks/ }).check();
  await panel(page).getByRole("button", { name: "Add check" }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^A tool is never called/ }).click();
  await panel(page).getByRole("button", { name: "Open it" }).click();
  await panel(page).getByRole("button", { name: "Check again" }).click();
  await expect(panel(page).getByRole("radio", { name: /Other checks/ })).toBeChecked();
  await expect(panel(page).getByLabel("How many times")).toHaveValue("3");
  await expect(panel(page).getByText("Response contains “Shall I”", { exact: true })).toBeVisible();
  await expect(panel(page).getByRole("button", { name: /^Remove check/ })).toHaveCount(2);
  await panel(page).getByRole("button", { name: "Swap them back" }).click();
  await expect(panel(page).getByText("Response contains “Shall I”", { exact: true })).toHaveCount(0);
});

test("a result that was removed says so and lets the person start again", async ({ page }) => {
  const answers = ran(states.running);
  await open(page, answers);
  await page.getByRole("button", { name: "Checking the fix" }).click();
  await expect(panel(page).getByRole("heading", { name: "Run 3 of 5" })).toBeVisible();
  answers.check = 410;
  await expect(panel(page).getByRole("alert")).toBeVisible();
  await expect(panel(page)).not.toContainText("Run Phantom does not answer");
  await panel(page).getByRole("button", { name: "Start a new check" }).click();
  await expect(panel(page).getByRole("button", { name: /^Run my agent/ })).toBeEnabled();
});
