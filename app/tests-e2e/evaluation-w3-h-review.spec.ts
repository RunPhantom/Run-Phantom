import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";
import { sendRun, textMessage, type SpanInput } from "./everyday-fixture";
import { expect, test } from "./fixtures";

const MINUTE = 60_000;
const answered = (input: string, output?: string, error?: string): SpanInput[] => [
  { id: "root", name: "support-agent", kind: "agent", at: 0, ms: 400, error, messages: [textMessage("user", input)], output },
  { id: "model", parent: "root", name: "chat", kind: "model", at: 10, messages: [textMessage("user", input)], output },
];
const queueFrom = async (url: string, name: string, fields?: unknown) => {
  const response = await fetch(`${url}/api/review-queues`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, ...(fields ? { schema: { fields } } : {}) }) });
  expect(response.ok, await response.clone().text()).toBe(true);
  return (await response.json() as { id: string }).id;
};

for (const width of [1440, 390]) {
  test(`regressions fill a queue at ${width}px, and adding them twice adds nothing`, async ({ page, request, runPhantom }) => {
    const { url } = runPhantom;
    await page.setViewportSize({ width, height: 900 });
    await seedEvaluationRuns(request, url);
    const dataset = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
    await startEvaluation(request, url, dataset, EVALUATION_RUNS.baseline, "Version 1.2");
    await startEvaluation(request, url, dataset, EVALUATION_RUNS.rejected, "Version 1.3");
    const queueId = await queueFrom(url, "Checkout answers");
    await page.goto(`${url}/review-queues?queueId=${queueId}`);
    await page.getByRole("button", { name: "Add regressions and live check failures" }).click();
    const picker = page.getByRole("region", { name: "Regressions and live check failures" });
    await expect(picker.getByRole("combobox", { name: "Failures from" })).toContainText("Checkout reference: 1 regression in Version 1.3 since Version 1.2");
    await expect(picker.getByText(/status is not the expected value\. It was “.+”, not “paid”\./)).toBeVisible();
    await picker.getByRole("button", { name: "Add 1 run" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("1 run is now in this queue.")).toBeVisible();
    await expect(picker.getByRole("button", { name: "Add 1 run" })).toBeFocused();
    await expect(page.getByRole("region", { name: "Captured run" })).toContainText(EVALUATION_RUNS.rejected);
    await picker.getByRole("button", { name: "Add 1 run" }).click();
    await expect(page.getByText("1 run is now in this queue.", { exact: false })).toBeVisible();
    const queues = await (await fetch(`${url}/api/review-queues`)).json() as { counts: { total: number } }[];
    expect(queues[0]!.counts.total).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  });
}

test("live check failures are offered, and an unreadable check is not reported as clean", async ({ page, runPhantom }) => {
  const run = "e3000000000000000000000000000005", queueId = await queueFrom(runPhantom.url, "Live");
  await sendRun(runPhantom.url, run, MINUTE, answered("Refund it", "Done"));
  const check = { id: "c1", name: "Never refund twice", agent: null, rules: [], enabled: true, revision: 1, createdAt: 1, updatedAt: 1 };
  let trend: object | null = null;
  await page.route("**/api/evaluations/standing-checks", route => route.fulfill({ json: [check] }));
  await page.route("**/api/evaluations/standing-checks/c1/trend?*", route => trend ? route.fulfill({ json: trend }) : route.fulfill({ status: 500, json: { error: "broken" } }));
  await page.goto(`${runPhantom.url}/review-queues?queueId=${queueId}`);
  const toggle = page.getByRole("button", { name: "Add regressions and live check failures" });
  await toggle.click();
  await expect(page.getByText("Nothing to add.", { exact: false })).toBeVisible();
  await expect(page.getByText("No live check failed", { exact: false })).toHaveCount(0);
  await expect(page.getByText("1 live check could not be read.")).toBeVisible();

  const base = { runName: "support-agent", checkedAt: 1 };
  trend = { checkId: "c1", revision: 1, from: 0, to: 1, retained: 3, oldestRetainedAt: 0, waiting: 0, missed: 0, days: [], recent: [], recentFailures: [
    { ...base, runId: run, status: "fail", checks: [{ status: "fail", reason: "issue_refund was called 2 times." }] }, { ...base, runId: "gone", status: "fail", checks: [] }] };
  await page.getByRole("button", { name: "Look again" }).click();
  const picker = page.getByRole("region", { name: "Regressions and live check failures" });
  await expect(picker.getByText("issue_refund was called 2 times.")).toBeVisible();
  await picker.getByRole("button", { name: "Add 2 runs" }).click();
  await expect(page.getByText("1 run is now in this queue.", { exact: false })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("1 run could not be added.");
});

test("a queue can be reviewed with the keyboard", async ({ page, runPhantom }) => {
  const { url } = runPhantom, ids = ["e3000000000000000000000000000006", "e3000000000000000000000000000007"];
  for (const [index, id] of ids.entries()) await sendRun(url, id, MINUTE * (index + 1), answered(`Question ${index + 1}`, `Answer ${index + 1}`));
  const queueId = await queueFrom(url, "Verdicts", [{ key: "verdict", label: "Verdict", type: "enum", required: true, mapping: { kind: "jsonPath", path: "verdict" }, choices: ["Passed", "Failed"] }]);
  for (const runId of ids) expect((await fetch(`${url}/api/review-queues/${queueId}/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId }) })).ok).toBe(true);
  await page.goto(`${url}/review-queues?queueId=${queueId}`);
  await expect(page.getByRole("region", { name: "Queue items" }).getByRole("button", { name: /support-agent/ })).toHaveCount(2);
  const captured = page.getByRole("region", { name: "Captured run" }), review = page.getByRole("region", { name: "Review draft" });
  await page.keyboard.press("n");
  await expect(captured).toContainText("Question 1");
  await page.keyboard.press("f");
  await expect(review.getByRole("combobox", { name: "Verdict" }).locator("option:checked")).toHaveText("Failed");
  await page.keyboard.press("p");
  await expect(review.getByRole("combobox", { name: "Verdict" }).locator("option:checked")).toHaveText("Passed");
  await review.getByRole("textbox", { name: "Review note" }).fill("pf"); // Letters typed in a note stay text.
  await expect(review.getByRole("combobox", { name: "Verdict" }).locator("option:checked")).toHaveText("Passed");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Control+Enter");
  await expect(page.getByText("Approved. Select approved items below", { exact: false })).toBeVisible();
  await page.keyboard.press("n");
  await expect(captured).toContainText("Question 2");
  await page.keyboard.press("k");
  await expect(captured).toContainText("Question 1");
  await page.keyboard.press("j");
  await expect(captured).toContainText("Question 2");
  // Clicking an item leaves focus on its button.
  await page.getByRole("region", { name: "Queue items" }).locator("[data-review-item]").nth(1).click();
  await page.keyboard.press("f");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("button", { name: "Reopen review" })).toBeVisible();
  await expect(page.getByText("Approved. Select approved items below", { exact: false })).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("k");
  await expect(page.getByText("Approved. Select approved items below", { exact: false })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Queue items" })).toContainText("0 to review");
});

test("the empty page offers real failures and no invented queues", async ({ page, runPhantom }) => {
  const run = "e3000000000000000000000000000008";
  await page.goto(`${runPhantom.url}/review-queues`);
  await expect(page.getByRole("heading", { name: "Nothing to review yet" })).toBeVisible();
  await expect(page.getByText("Recent failures you could start with")).toHaveCount(0);
  await expect(page.getByText("Sample", { exact: false })).toHaveCount(0);
  await sendRun(runPhantom.url, run, MINUTE, answered("Refund order 249", undefined, "Payment timed out"));
  await page.reload();
  await page.getByRole("link", { name: "Review support-agent: Refund order 249" }).click();
  await expect(page).toHaveURL(new RegExp(`runId=${run}$`));
  const linked = page.getByRole("region", { name: "Review this run" });
  await expect(linked).toContainText("Refund order 249");
  await expect(page.getByRole("heading", { name: "Nothing to review yet" })).toHaveCount(0);
  expect(await (await fetch(`${runPhantom.url}/api/review-queues`)).json()).toEqual([]);
  await expect(linked.getByRole("link", { name: "create a regression case" })).toHaveAttribute("href", `/evaluations/cases/new?runId=${run}`);
  await linked.getByRole("button", { name: "Start review" }).click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Refund order 249");
  await expect(page.getByRole("textbox", { name: "Expected response (required)" })).toHaveAccessibleDescription(/passes only when the reply is exactly this text/);
  await expect(page.getByText("Revision 1 · Draft")).toBeFocused();
  await expect(page.getByRole("region", { name: "Captured run" })).toBeInViewport();
  await page.getByRole("textbox", { name: "Expected response (required)" }).fill("The refund is waiting for the payment provider.");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const promotion = page.getByRole("region", { name: "Dataset promotion" });
  await expect(promotion.getByRole("textbox", { name: "Dataset name" })).toHaveValue("support-agent cases");
  await promotion.getByRole("button", { name: "Add approved items to dataset" }).click();
  await expect(promotion).toContainText("1 case added");
  await promotion.getByRole("link", { name: "Open saved dataset revision" }).click();
  await expect(page.getByRole("heading", { name: "support-agent cases", level: 1 })).toBeVisible();
});

test("quick steps are not lost, drafts on other pages are counted, and adding blocks leaving", async ({ page, runPhantom }) => {
  const { url } = runPhantom, run = (index: number) => `e4${String(index).padStart(30, "0")}`, count = 53;
  for (let index = 0; index < count; index++) await sendRun(url, run(index), MINUTE, answered(`Question ${index + 1}`, "Answer"));
  const queueId = await queueFrom(url, "Many");
  await queueFrom(url, "Other");
  for (let index = 0; index < count; index++) expect((await fetch(`${url}/api/review-queues/${queueId}/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId: run(index) }) })).ok).toBe(true);
  await page.route("**/window*", async route => { await new Promise(resolve => setTimeout(resolve, 250)); await route.continue(); });
  await page.goto(`${url}/review-queues?queueId=${queueId}`);
  const items = page.getByRole("region", { name: "Queue items" }).locator("button[aria-current], li button");
  await expect(items).toHaveCount(50);
  await page.keyboard.press("n");
  for (let step = 0; step < 6; step++) await page.keyboard.press("j");
  await expect(items.nth(6)).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Question 7");

  await items.nth(49).click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Question 50");
  await page.keyboard.press("j");
  await expect(items).toHaveCount(3);
  await expect(items.first()).toHaveAttribute("aria-current", "true");
  // Back from the run returns to the same page of the list.
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Question 51");
  await page.keyboard.press("o");
  await expect(page).toHaveURL(/\/runs\//);
  await page.goBack();
  await expect(items).toHaveCount(3);
  await expect(items.first()).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Question 51");
  await page.keyboard.press("k");
  await expect(items).toHaveCount(50);
  await expect(items.nth(49)).toHaveAttribute("aria-current", "true");

  await page.route("**/api/evaluations/standing-checks", route => route.fulfill({ json: [{ id: "c1", name: "Refund once", enabled: true }] }));
  await page.route("**/api/evaluations/standing-checks/c1/trend?*", route => route.fulfill({ json: { days: [], recent: [], recentFailures: [{ runId: run(0), runName: "support-agent", status: "fail", checkedAt: 1, checks: [] }] } }));
  await page.route(`**/api/review-queues/${queueId}/items`, async route => { await new Promise(resolve => setTimeout(resolve, 1500)); await route.continue(); });
  const toggle = page.getByRole("button", { name: "Add regressions and live check failures" });
  await toggle.click();
  await page.getByRole("button", { name: "Add 1 run" }).click();
  await toggle.click();
  await expect(page.getByRole("button", { name: "Open queue Other" })).toBeDisabled();
  await page.getByRole("link", { name: /Home/ }).first().click();
  const leaving = page.getByRole("dialog", { name: "Runs are still being added" });
  await expect(leaving.getByRole("button", { name: "Leave this page" })).toBeDisabled();
  const saved = page.getByRole("dialog", { name: "Everything is saved" });
  await expect(saved.getByRole("button", { name: "Leave this page" })).toBeEnabled();
  await saved.getByRole("button", { name: "Stay on this page" }).click();
  await expect(page.getByText("1 run is now in this queue.", { exact: false })).toBeVisible();
});

test("regressions are found in more datasets than one request can compare, and one broken half hides nothing", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom, queueId = await queueFrom(url, "Many datasets");
  await seedEvaluationRuns(request, url);
  for (let index = 0; index < 10; index++) {
    const dataset = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
    await startEvaluation(request, url, dataset, EVALUATION_RUNS.baseline, "Version 1");
    await startEvaluation(request, url, dataset, EVALUATION_RUNS.rejected, "Version 2");
  }
  await page.goto(`${url}/review-queues?queueId=${queueId}`);
  await page.getByRole("button", { name: "Add regressions and live check failures" }).click();
  await expect(page.getByRole("combobox", { name: "Failures from" }).locator("option")).toHaveCount(10);
  await page.route("**/compare-summaries", route => route.fulfill({ status: 500, json: { error: "Comparison is broken." } }));
  await page.route("**/api/evaluations/standing-checks", route => route.fulfill({ json: [{ id: "c1", name: "Refund once", enabled: true }] }));
  await page.route("**/api/evaluations/standing-checks/c1/trend?*", route => route.fulfill({ json: { days: [], recent: [], recentFailures: [{ runId: EVALUATION_RUNS.rejected, runName: "agent", status: "fail", checkedAt: 1, checks: [] }] } }));
  await page.reload();
  await page.getByRole("button", { name: "Add regressions and live check failures" }).click();
  await expect(page.getByRole("combobox", { name: "Failures from" })).toContainText("Refund once: 1 recent run failed this live check");
  await expect(page.getByText("Regressions could not be looked up: Comparison is broken.")).toBeVisible();
});

test("Ctrl+Enter approves from the verdict field, never another item than the open one, and a broken check list is named", async ({ page, runPhantom }) => {
  const { url } = runPhantom, ids = ["e3000000000000000000000000000016", "e3000000000000000000000000000017"];
  for (const [index, id] of ids.entries()) await sendRun(url, id, MINUTE * (index + 1), answered(`Question ${index + 1}`, "Answer"));
  const queueId = await queueFrom(url, "Verdicts", [{ key: "verdict", label: "Verdict", type: "enum", required: true, mapping: { kind: "jsonPath", path: "verdict" }, choices: ["Passed", "Failed"] }]);
  for (const runId of ids) expect((await fetch(`${url}/api/review-queues/${queueId}/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId }) })).ok).toBe(true);
  await page.route("**/api/evaluations/standing-checks", route => route.fulfill({ status: 500, json: { error: "Checks are broken." } }));
  await page.goto(`${url}/review-queues?queueId=${queueId}`);
  await page.getByRole("button", { name: "Add regressions and live check failures" }).click();
  await expect(page.getByText("Live check failures could not be looked up: Checks are broken.")).toBeVisible();
  const items = page.locator("[data-review-item]"), verdict = page.getByRole("combobox", { name: "Verdict" });
  await items.first().click();
  await verdict.selectOption("Passed");
  await expect(page.getByText("All changes saved")).toBeVisible();
  await items.nth(1).focus();
  await page.keyboard.press("Control+Enter");
  await expect(items.first()).toContainText("Draft");
  await verdict.focus();
  await page.keyboard.press("Control+Enter");
  await expect(items.first()).toContainText("Approved");
  await expect(items.nth(1)).toContainText("Draft");
  // A button that was used before keeps the focus, as "Add 5 runs" does.
  await page.getByRole("button", { name: "Next item" }).click();
  await expect(items.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(verdict).toBeEnabled();
  await expect(verdict.locator("option:checked")).not.toHaveText("Passed");
  await page.keyboard.press("p");
  await expect(verdict.locator("option:checked")).toHaveText("Passed");
  await expect(page.getByText("All changes saved")).toBeVisible();
  await page.getByRole("button", { name: "Add regressions and live check failures" }).focus();
  await page.keyboard.press("Control+Enter");
  await expect(items.nth(1)).toContainText("Approved");
});

test("leaving after a failed addition says so, and Back returns to the open item", async ({ page, runPhantom }) => {
  const { url } = runPhantom, run = "e3000000000000000000000000000026", queueId = await queueFrom(url, "Leaving");
  await sendRun(url, run, MINUTE, answered("Question 1", "Answer"));
  expect((await fetch(`${url}/api/review-queues/${queueId}/items`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId: run }) })).ok).toBe(true);
  await page.route("**/api/evaluations/standing-checks", route => route.fulfill({ json: [{ id: "c1", name: "Refund once", enabled: true }] }));
  await page.route("**/api/evaluations/standing-checks/c1/trend?*", route => route.fulfill({ json: { days: [], recent: [], recentFailures: ["gone1", "gone2"].map(runId => ({ runId, runName: "agent", status: "fail", checkedAt: 1, checks: [] })) } }));
  await page.route(`**/api/review-queues/${queueId}/items`, async route => { await new Promise(resolve => setTimeout(resolve, 700)); await route.continue(); });
  await page.goto(`${url}/review-queues`);
  await page.getByRole("button", { name: "Open queue Leaving" }).click();
  await page.locator("[data-review-item]").click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Question 1");
  await page.keyboard.press("o");
  await expect(page).toHaveURL(new RegExp(`/runs/${run}`));
  await page.goBack();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Question 1");
  await page.getByRole("button", { name: "Add regressions and live check failures" }).click();
  await page.getByRole("button", { name: "Add 2 runs" }).click();
  await expect(page.getByText("Adding runs… 1 of 2")).toBeVisible();
  await page.getByRole("link", { name: /Home/ }).first().click();
  const failed = page.getByRole("dialog", { name: "2 runs could not be added" });
  await expect(failed).toContainText("Stay on this page to see which ones and why.");
  await failed.getByRole("button", { name: "Stay on this page" }).click();
  await expect(page.getByRole("alert")).toContainText("2 runs could not be added.");
  for (const id of ["gone1", "gone2"]) await expect(page.getByRole("alert")).toContainText(`agent ${id}: `);
  // Once the message is gone, a later dialog must not refer to it.
  await page.getByRole("textbox", { name: "Review note" }).fill("Checked");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("link", { name: /Home/ }).first().click();
  await expect(page.getByRole("dialog", { name: "Everything is saved" })).toBeVisible();
});

test("a case that fails twice in a row is still offered, and a broken list does not hide the result", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom, queueId = await queueFrom(url, "Still failing");
  await seedEvaluationRuns(request, url);
  const dataset = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }]);
  await startEvaluation(request, url, dataset, EVALUATION_RUNS.baseline, "Version 1");
  await startEvaluation(request, url, dataset, EVALUATION_RUNS.rejected, "Version 2");
  await startEvaluation(request, url, dataset, EVALUATION_RUNS.rejected, "Version 3");
  await page.goto(`${url}/review-queues?queueId=${queueId}`);
  await page.getByRole("button", { name: "Add regressions and live check failures" }).click();
  await expect(page.getByRole("combobox", { name: "Failures from" })).toContainText("1 case that fails in Version 3 and did not pass in Version 2");
  await page.route("**/api/review-queues", route => route.fulfill({ status: 500, json: { error: "Queue list is broken." } }));
  await page.getByRole("button", { name: "Add 1 run" }).click();
  await expect(page.getByText("1 run is now in this queue.", { exact: false })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("The list could not be read again.");
});

test("another queue opens without the started item, and a dataset is made once and offered after a failed load", async ({ page, runPhantom }) => {
  const { url } = runPhantom, run = "e3000000000000000000000000000009", datasets = "**/api/evaluations/datasets";
  await sendRun(url, run, MINUTE, answered("Refund order 250", "Done."));
  await queueFrom(url, "Other");
  await page.route(datasets, route => route.fulfill({ status: 500, json: { error: "Busy" } }));
  await page.goto(`${url}/review-queues?runId=${run}`);
  const linked = page.getByRole("region", { name: "Review this run" }), promotion = page.getByRole("region", { name: "Dataset promotion" });
  await linked.getByRole("combobox", { name: "Review queue" }).selectOption({ label: "New queue: Runs to review" });
  await linked.getByRole("button", { name: "Start review" }).click();
  await expect(page.getByRole("region", { name: "Captured run" })).toContainText("Refund order 250");
  await page.getByRole("button", { name: "Open queue Other" }).click();
  await expect(page.getByRole("region", { name: "Queue items" })).toContainText("No items here yet.");
  await expect(page.getByText("Review item not found")).toHaveCount(0);
  await page.getByRole("button", { name: "Open queue Runs to review" }).click();
  await page.getByRole("textbox", { name: "Expected response (required)" }).fill("Refunded.");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByText("Revision 2 · Approved").or(page.getByText("Revision 3 · Approved"))).toBeVisible();
  await page.unroute(datasets);
  await promotion.getByRole("button", { name: "Refresh datasets" }).click();
  await promotion.getByRole("combobox", { name: "Destination dataset" }).selectOption("new");
  await promotion.getByRole("textbox", { name: "Dataset name" }).fill("Once");
  await page.route("**/promot*", route => route.fulfill({ status: 409, json: { error: { message: "Try again", code: "conflict" } } }), { times: 1 });
  await promotion.getByRole("button", { name: "Add approved items to dataset" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Try again" })).toBeVisible();
  await promotion.getByRole("button", { name: "Add approved items to dataset" }).click();
  await expect(promotion).toContainText("1 case added");
  const saved = await (await fetch(`${url}/api/evaluations/datasets`)).json() as Array<{ name: string }>;
  expect(saved.map(item => item.name)).toEqual(["Once"]);
});
