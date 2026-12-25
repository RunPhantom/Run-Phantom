import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, saveCase, startEvaluation } from "./evaluation-fixture";
import { captureRefund, latest, markGood, refundDataset, REFUND_INPUT, REFUND_RUNS } from "./evaluation-w3-a-fixture";

const newCase = (url: string, kind: keyof typeof REFUND_RUNS) => `${url}/evaluations/cases/new?runId=${REFUND_RUNS[kind]}`;
const row = (page: Page, position: number) => caseEditor(page).getByRole("group", { name: `Check ${position}`, exact: true });
const evidence = (page: Page) => page.getByRole("region", { name: "From the run", exact: true });
const suggested = (page: Page) => page.getByRole("region", { name: "Suggested checks", exact: true });
const datasetId = (page: Page) => page.getByRole("combobox", { name: "Dataset", exact: true }).inputValue();
const noSideways = async (page: Page, width: number) => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
async function tabTo(page: Page, target: Locator, limit = 80) {
  for (let step = 0; step < limit; step++) { if (await target.evaluate(element => element === document.activeElement)) return; await page.keyboard.press("Tab"); }
  throw new Error("The keyboard never reached this control");
}
const themes = [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const;

for (const [theme, width] of themes) test(`a double refund becomes a case from the run page in three clicks, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  for (const kind of ["good", "second", "twice"] as const) await captureRefund(request, url, kind);
  await markGood(request, url, [REFUND_RUNS.good, REFUND_RUNS.second]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/runs/${REFUND_RUNS.twice}`);
  const opener = page.locator("[data-run-header]").getByRole("button", { name: "Create regression case" });
  await opener.click();
  const sheet = page.getByRole("dialog", { name: "Create regression case" });
  await expect(sheet.getByRole("textbox", { name: "Case name", exact: true })).toHaveValue("issue_refund is called at most once with the same orderId");
  await expect(row(page, 1)).toContainText("issue_refund is called at most once with the same orderId");
  await expect(row(page, 1)).toContainText("issue_refund was called 2 times with the same orderId. The limit is 1.");
  await expect(row(page, 2)).toContainText("Calls issue_refund without an error");
  await expect(row(page, 2)).toContainText("Passed");
  await expect(sheet).toContainText("1 of 2 checks failed on this run, as expected for a regression case.");
  await page.screenshot({ path: info.outputPath(`sheet-${theme}-${width}.png`) });
  expect(await sheet.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await sheet.getByRole("button", { name: "Save case" }).click();
  const saved = sheet.getByRole("status").filter({ hasText: "Saved in Reference, revision 3." });
  await expect(saved).toBeFocused();
  await page.screenshot({ path: info.outputPath(`saved-${theme}-${width}.png`) });
  await sheet.getByRole("button", { name: "Back to the run" }).click();
  await expect(opener).toBeFocused();
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json();
  const revision = await latest(request, url, id);
  expect(revision.cases[1]).toMatchObject({ name: "issue_refund is called at most once with the same orderId", sourceRunId: REFUND_RUNS.twice, input: REFUND_INPUT, rules: [{ kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 }, { kind: "calls", calls: [{ name: "issue_refund", succeeded: true }] }] });
  expect((await startEvaluation(request, url, revision, REFUND_RUNS.twice, "Before")).results[1].status).toBe("fail");
  expect((await startEvaluation(request, url, revision, REFUND_RUNS.good, "After")).results[1].status).toBe("pass");
  expect(errors).toEqual([]);
});

test("the good run's tool path names the extra refund and ignores what changes between good runs", async ({ page, request, runPhantom: { url } }) => {
  for (const kind of ["good", "second", "twice"] as const) await captureRefund(request, url, kind);
  await markGood(request, url, [REFUND_RUNS.good, REFUND_RUNS.second]);
  await page.goto(newCase(url, "twice"));
  await suggested(page).getByRole("button", { name: /good run’s tool path/ }).click();
  const path = row(page, 3);
  await expect(path).toContainText("Calls lookup_order, check_refund_policy, then issue_refund, and nothing else");
  await expect(path).toContainText("issue_refund was called 2 times. Expected 1.");
  await expect(path.getByRole("button", { name: /requestId/ })).toHaveAttribute("aria-pressed", "false");
  await expect(path.getByRole("button", { name: /amountUsd/ })).toHaveAttribute("aria-pressed", "true");
  await path.getByRole("button", { name: "Move call 1 down" }).click();
  await expect(path.getByRole("textbox", { name: "Tool of call 1" })).toHaveValue("check_refund_policy");
  await path.getByRole("button", { name: "Move call 2 up" }).click();
  await path.getByRole("combobox", { name: "Arguments of call 2" }).selectOption("none");
  await path.locator("summary").last().click();
  await path.getByRole("textbox", { name: "Arguments of call 3 as JSON" }).fill("{");
  await expect(path).toContainText("This is not valid JSON.");
  await page.getByRole("button", { name: "Save case" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Finish check 3 or remove it." })).toBeVisible();
  await path.getByRole("textbox", { name: "Arguments of call 3 as JSON" }).fill('{"orderId":"4471","amountUsd":129,"requestId":"other"}');
  await saveCase(page, "Reference", 3);
  const revision = await latest(request, url, await datasetId(page));
  expect(revision.cases[1].rules[2]).toEqual({ kind: "calls", order: "same", extra: "forbid", calls: [{ name: "lookup_order", args: { match: "exact", value: { orderId: "4471" } } }, { name: "check_refund_policy" }, { name: "issue_refund", args: { match: "exact", value: { orderId: "4471", amountUsd: 129, requestId: "other" }, ignore: ["requestId"] } }] });
  expect((await startEvaluation(request, url, revision, REFUND_RUNS.second, "Good")).results[1].status).toBe("pass");
});

for (const width of [1440, 390]) test(`every part of the run offers its own check at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await captureRefund(request, url, "twice");
  await page.setViewportSize({ width, height: 900 });
  await page.goto(newCase(url, "twice"));
  await expect(row(page, 1)).toContainText("Failed");
  if (width === 390) await page.getByRole("radio", { name: "From the run" }).click();
  const run = evidence(page);
  await expect(run).toContainText("same input as step 3");
  await run.getByRole("button", { name: "Add a check: check_refund_policy is called" }).click();
  await run.getByRole("list", { name: "Input of issue_refund" }).first().getByRole("button", { name: /amountUsd/ }).click();
  await run.getByRole("list", { name: "Result of issue_refund" }).first().getByRole("button", { name: /status/ }).click();
  await run.getByRole("button", { name: "Add a check: refund-matches-ledger passes" }).click();
  await run.locator(".evidence-response").evaluate(element => { const range = document.createRange(), text = element.firstChild!; range.setStart(text, 17); range.setEnd(text, 21); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); });
  await run.getByRole("button", { name: "Response contains “$129”" }).click();
  await page.screenshot({ path: info.outputPath(`evidence-${width}.png`) });
  if (width === 390) await page.getByRole("radio", { name: "Checks (7)" }).click();
  for (const [position, text, result] of [[2, "Calls issue_refund without an error", "Passed"], [3, "check_refund_policy is called", "Passed"], [4, "Every issue_refund call has amountUsd 129", "Passed"], [5, "Every issue_refund call: result status is \"ok\"", "Passed"], [6, "Your own check refund-matches-ledger passes", "Failed"], [7, "Response contains “$129”", "Passed"]] as const) {
    await expect(row(page, position)).toContainText(text);
    await expect(row(page, position)).toContainText(result);
  }
  await expect(row(page, 6)).toContainText("It said “The ledger shows two refunds for order 4471”.");
  await expect(caseEditor(page)).toContainText("2 of 7 checks failed on this run");
  await page.screenshot({ path: info.outputPath(`checks-${width}.png`) });
  await noSideways(page, width);
  await saveCase(page, "Support agent cases", 2);
  expect((await latest(request, url, await datasetId(page))).cases[0].rules).toEqual([
    { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 }, { kind: "calls", order: "any", extra: "allow", calls: [{ name: "issue_refund", succeeded: true }] }, { kind: "tools", operation: "required", names: ["check_refund_policy"] }, { kind: "toolArgument", name: "issue_refund", path: "amountUsd", equals: 129, match: "all" },
    { kind: "value", from: { in: "toolResult", tool: "issue_refund", path: "status", calls: "every" }, test: { is: "equals", value: "ok" } }, { kind: "reported", name: "refund-matches-ledger" }, { kind: "output", operation: "contains", value: "$129" }]);
});

test("each new check is written, tested on the run, saved and opened again unchanged", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "json");
  await page.goto(newCase(url, "json"));
  await page.getByRole("textbox", { name: "Case name", exact: true }).fill("Refund answer as JSON");
  const pattern = await addCheck(page, "Response matches a pattern");
  await pattern.getByRole("textbox", { name: /^Pattern/ }).fill('{any}"amountUsd":{number}{any}');
  await expect(pattern).toContainText("Passed");
  const field = await addCheck(page, "A field in the response JSON has a value");
  await field.getByRole("combobox", { name: /^Field/ }).fill("refund.amountUsd");
  await field.getByRole("combobox", { name: "Condition" }).selectOption("between");
  await field.getByRole("spinbutton", { name: "From" }).fill("100");
  await expect(field).not.toContainText("Passed");
  await field.getByRole("spinbutton", { name: "To" }).fill("120");
  await expect(field).toContainText("The value is above the maximum of 120. It was 129.");
  await field.getByRole("spinbutton", { name: "To" }).fill("200");
  await expect(field).toContainText("Passed");
  const shape = await addCheck(page, "Response JSON has the right shape");
  await shape.getByRole("button", { name: "Learn from this run" }).click();
  await expect(shape).toContainText("an empty list is allowed at items");
  await shape.getByRole("group", { name: "items", exact: true }).getByRole("spinbutton", { name: /^At least/ }).fill("1");
  await shape.getByRole("group", { name: "status", exact: true }).getByRole("checkbox", { name: "Required" }).first().uncheck();
  await expect(shape).not.toContainText("an empty list is allowed");
  const limit = await addCheck(page, "Makes at most a number of model calls");
  await limit.getByRole("spinbutton", { name: /^At most/ }).fill("1");
  const reported = await addCheck(page, "A check from your own code passes");
  await reported.getByRole("spinbutton", { name: /^Lowest score/ }).fill("0.5");
  await expect(caseEditor(page)).toContainText("All 5 checks pass on this run.");
  await saveCase(page, "Support agent cases", 2);
  const id = await datasetId(page), { rules } = (await latest(request, url, id)).cases[0];
  expect(rules).toEqual([
    { kind: "value", from: { in: "response" }, test: { is: "pattern", pattern: '{any}"amountUsd":{number}{any}' } },
    { kind: "value", from: { in: "responseJson", path: "refund.amountUsd" }, test: { is: "between", min: 100, max: 200 } },
    { kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "object", fields: { status: { type: "string", optional: true }, refund: { type: "object", fields: { amountUsd: { type: "number" }, orderId: { type: "string" } } }, items: { type: "array", items: { type: "object", fields: { sku: { type: "string" }, price: { type: "number" } } }, minItems: 1 } } } },
    { kind: "limit", measure: "modelCalls", max: 1 }, { kind: "reported", name: "refund-matches-ledger", minScore: .5 }]);
  await page.getByRole("link", { name: /^Refund answer as JSON/ }).click();
  for (let position = 1; position <= 5; position++) {
    await expect(row(page, position)).toContainText("Passed");
    await row(page, position).getByRole("button", { expanded: false }).first().click();
    await row(page, position).getByRole("button", { name: "Done" }).click();
  }
  await expect(page.getByRole("button", { name: "Save case" })).toBeDisabled();
});

test("a name with a space can be typed, and spaces around it are dropped", async ({ page, runPhantom: { url } }) => {
  await page.goto(`${url}/evaluations/cases/new`);
  await addCheck(page, "A check from your own code passes");
  const name = row(page, 1).getByRole("combobox", { name: "Name of your check" }).or(row(page, 1).getByRole("textbox", { name: "Name of your check" }));
  await name.pressSequentially(" ledger matches order ");
  await expect(row(page, 1)).toContainText("Your own check ledger matches order passes");
});

test("a case is named after its first check until someone names it", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "twice");
  await page.goto(newCase(url, "twice"));
  const name = page.getByRole("textbox", { name: "Case name", exact: true });
  await expect(name).toHaveValue(/^issue_refund is called at most once/);
  await row(page, 1).getByRole("button", { name: /^Remove check/ }).click();
  await row(page, 1).getByRole("button", { name: /^Remove check/ }).click();
  await expect(name).toHaveValue("");
  const check = await addCheck(page, "Response does not contain some text");
  await expect(check.getByRole("textbox", { name: "Text", exact: true })).toBeFocused();
  await page.keyboard.type("sorry");
  await expect(name).toHaveValue("Response does not contain “sorry”");
  await name.fill("Never says sorry");
  await addCheck(page, "No step fails");
  await expect(name).toHaveValue("Never says sorry");
});

test("the whole case can be written with the keyboard", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "good");
  await page.goto(newCase(url, "good"));
  await expect(evidence(page)).toContainText("lookup_order");
  await page.getByRole("heading", { level: 1 }).focus();
  await page.keyboard.press("a");
  const picker = page.getByRole("dialog", { name: "Add a check" });
  await expect(picker.getByRole("searchbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await tabTo(page, page.getByRole("textbox", { name: "Case name", exact: true }));
  await page.keyboard.type("Refund once");
  await tabTo(page, page.getByRole("button", { name: "Add check", exact: true }));
  await page.keyboard.press("Enter");
  await page.keyboard.type("twice");
  await expect(picker.getByRole("button")).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await expect(picker.getByRole("button", { name: /at most a number of times/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(row(page, 1).getByRole("combobox", { name: "Tool", exact: true })).toBeFocused();
  await page.keyboard.type("issue_refund");
  await expect(row(page, 1)).toContainText("Passed");
  await tabTo(page, row(page, 1).getByRole("button", { name: "Done" }));
  await page.keyboard.press("Enter");
  await expect(row(page, 1).getByRole("button", { expanded: false })).toBeFocused();
  await page.keyboard.press("Control+s");
  await expect(page.getByText("Saved in Support agent cases, revision 2.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Selected dataset", exact: true })).toBeFocused();
  await page.keyboard.press("j");
  await expect(page.getByRole("link", { name: /^Refund once/ })).toBeFocused();
  await page.keyboard.press("x");
  await expect(page.getByRole("checkbox", { name: "Select Refund once" })).toBeChecked();
});

test("a case that would not catch the failure says so, and missing evidence is never a pass", async ({ page, request, runPhantom: { url } }) => {
  for (const kind of ["twice", "large"] as const) await captureRefund(request, url, kind);
  await page.goto(newCase(url, "twice"));
  await expect(row(page, 1)).toContainText("Failed");
  await row(page, 1).getByRole("button", { name: /^Remove check/ }).click();
  await row(page, 1).getByRole("button", { name: /^Remove check/ }).click();
  await expect(caseEditor(page)).toContainText("Add at least one check. A case without checks cannot fail.");
  await page.getByRole("button", { name: "Save case" }).click();
  await expect(page.getByRole("alert")).toHaveText("Add at least one check. A case without checks cannot fail.");
  await evidence(page).getByRole("button", { name: "Add a check: lookup_order is called" }).click();
  await expect(caseEditor(page)).toContainText("Every check passes on this run, so this case would not have caught the failure.");
  await page.goto("about:blank");
  await page.goto(newCase(url, "large"));
  await expect(evidence(page)).toContainText("Result: the contents were withheld when the trace was captured.");
  const result = await addCheck(page, "A tool returns the right value");
  await result.getByRole("combobox", { name: "Tool", exact: true }).fill("lookup_order");
  await result.getByRole("combobox", { name: "Condition" }).selectOption("notContains");
  await expect(result.getByRole("combobox", { name: "Which calls" })).toBeDisabled();
  await result.getByRole("textbox", { name: "Text", exact: true }).fill("error");
  await expect(result).toContainText("Could not check");
  await expect(caseEditor(page)).toContainText("1 of 1 check could not decide anything on this run.");
});

test("loading, a deleted run, a failed preview and a full dataset each say what is safe", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "twice");
  await refundDataset(request, url, Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index + 1}`, rules: [{ kind: "json" as const }] })), "Full dataset");
  let release = () => {};
  await page.route("**/snapshot", async route => { await new Promise<void>(resolve => { release = resolve; }); await route.continue(); });
  await page.route("**/checks/preview", route => route.fulfill({ status: 503, json: { error: "Busy" } }));
  await page.goto(newCase(url, "twice"));
  await expect(evidence(page).getByRole("status")).toHaveText("Loading the source run…");
  release();
  await expect(page.getByRole("alert").filter({ hasText: "could not be tested on the run. You can still save." })).toBeVisible();
  await page.unroute("**/checks/preview");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(row(page, 1)).toContainText("Failed");
  await expect(page.getByText("Full dataset has 50 cases, the maximum.")).toBeVisible();
  await page.getByRole("button", { name: "Save case" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "already has 50 cases, the maximum" })).toBeVisible();
  await page.goto("about:blank");
  await page.unroute("**/snapshot");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/evaluations/cases/new?runId=gone`);
  await expect(page.getByRole("alert").filter({ hasText: "This run was deleted or never existed on this machine." })).toBeVisible();
});

test("a saved case works without its source run", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "good");
  const revision = await refundDataset(request, url, [{ name: "Kept", sourceRunId: REFUND_RUNS.good, rules: [{ kind: "output", operation: "contains", value: "$129" }] }]);
  expect((await request.delete(`${url}/api/runs/${REFUND_RUNS.good}`)).ok()).toBe(true);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}`);
  await expect(evidence(page)).toContainText("The source run is gone. This case still works from its saved copy.");
  await expect(evidence(page)).toContainText("Done. I refunded $129 to your original card.");
  await page.getByRole("textbox", { name: "Case name", exact: true }).fill("Kept and renamed");
  await saveCase(page, "Refund cases", 3);
  expect((await latest(request, url, revision.datasetId)).cases[0]).toMatchObject({ name: "Kept and renamed", sourceOutput: "Done. I refunded $129 to your original card.", input: REFUND_INPUT });
});

for (const width of [1440, 390, 320]) test(`the dataset page finds, tags and deletes cases at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  const long = "A long case name that says in detail what went wrong when a customer asked for the same refund a second time";
  const revision = await refundDataset(request, url, [{ name: long, tags: ["refunds", "a-tag-of-considerable-length-that-goes-on-and-on"], rules: [{ kind: "json" }, { kind: "errors", max: 0 }] }, { name: "Cancel an order", rules: [{ kind: "tools", operation: "required", names: ["cancel"] }] }, { name: "Track a parcel", input: "Where is my parcel?\nIt is late.", rules: [{ kind: "json" }] }]);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}`);
  const cases = page.getByRole("region", { name: "Dataset cases", exact: true }), items = cases.getByRole("listitem").filter({ has: page.getByRole("link") });
  await expect(items).toHaveCount(3);
  await expect(items.first()).toContainText("2 checks: 1 response, 1 limit");
  await expect(items.nth(2)).toContainText("Where is my parcel?");
  await page.screenshot({ path: info.outputPath(`dataset-${width}.png`) });
  await noSideways(page, width);
  await cases.getByRole("searchbox").fill("parcel?");
  await expect(items).toHaveCount(1);
  await expect(page).toHaveURL(/q=parcel/);
  await cases.getByRole("searchbox").fill("nothing like it");
  await cases.getByRole("button", { name: "Clear filters" }).click();
  await cases.getByRole("combobox", { name: "Tag" }).selectOption("refunds");
  await expect(items).toHaveCount(1);
  await cases.getByRole("combobox", { name: "Tag" }).selectOption("");
  for (const name of ["Cancel an order", "Track a parcel"]) await cases.getByRole("checkbox", { name: `Select ${name}` }).check();
  // A hidden case is never part of a bulk edit.
  await cases.getByRole("searchbox").fill("Track");
  await cases.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete 1 case?" });
  await expect(dialog.getByRole("listitem")).toHaveText(["Track a parcel"]);
  await dialog.getByRole("button", { name: "Save as revision 3" }).click();
  await expect(page.getByText("Deleted 1 case. Saved as revision 3.")).toBeVisible();
  expect((await latest(request, url, revision.datasetId)).cases.map(item => item.name)).toEqual([long, "Cancel an order"]);
});

test("an empty dataset leads to a first case, and the last dataset of an agent is remembered", async ({ page, request, runPhantom: { url } }) => {
  for (const kind of ["twice", "failed"] as const) await captureRefund(request, url, kind);
  const { datasetId: wanted } = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Chosen" } })).json();
  await page.goto(`${url}/evaluations/datasets/${wanted}`);
  await page.getByRole("link", { name: "Add a case", exact: true }).click();
  await page.getByRole("combobox", { name: "Source run", exact: true }).selectOption(REFUND_RUNS.twice);
  await expect(row(page, 1)).toContainText("Failed");
  await saveCase(page, "Chosen", 2);
  await request.post(`${url}/api/evaluations/datasets`, { data: { name: "Newer" } });
  await page.goto(newCase(url, "failed"));
  await expect(page.getByRole("combobox", { name: "Dataset", exact: true })).toHaveValue(wanted);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("Support agent");
});

test("a suggested dataset name that arrives late never mixes with a typed one", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "failed", { name: "Billing agent" });
  let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(address => address.pathname === "/api/runs", async route => { await held; await route.continue(); });
  await page.goto(newCase(url, "failed"));
  await expect(row(page, 1)).toContainText("Failed");
  const name = page.getByRole("textbox", { name: "Dataset name", exact: true });
  // The suggestion must not appear under the cursor, also before the first letter.
  await name.focus();
  release();
  await expect(page.getByRole("button", { name: "Save case", exact: true })).toBeEnabled();
  await expect(name).toHaveValue("");
  await name.blur();
  await expect(name).toHaveValue("Billing agent cases");
  await name.fill("Refund attempts");
  await saveCase(page, "Refund attempts", 2);
});

test("a case of a second agent does not go into the dataset of the first one", async ({ page, request, runPhantom: { url } }) => {
  const picked = page.getByRole("combobox", { name: "Dataset", exact: true }).getByRole("option", { selected: true });
  await captureRefund(request, url, "twice");
  await captureRefund(request, url, "failed", { name: "Billing agent" });
  await page.goto(newCase(url, "twice"));
  await expect(row(page, 1)).toContainText("Failed");
  await saveCase(page, "Support agent cases", 2);
  await page.goto(newCase(url, "failed"));
  await expect(row(page, 1)).toContainText("Failed");
  await expect(picked).toHaveText("New dataset…");
  await expect(page.getByRole("textbox", { name: "Dataset name", exact: true })).toHaveValue("Billing agent cases");
  await saveCase(page, "Billing agent cases", 2);
  await page.goto(newCase(url, "twice"));
  await expect(picked).toHaveText(/^Support agent cases/);
});

test("a case cannot be saved before the agent of its run is known", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "twice");
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/runs(\?|$)/, async route => { await held; await route.continue(); });
  await page.goto(newCase(url, "twice"));
  await expect(evidence(page)).toContainText("issue_refund");
  const button = page.getByRole("button", { name: "Save case" });
  await expect(button).toBeDisabled();
  release();
  await expect(button).toBeEnabled();
  await saveCase(page, "Support agent cases", 2);
});

test("a run that does not show its question asks for it, so no case is saved that can never be checked", async ({ page, request, runPhantom: { url } }) => {
  const traceId = "0000000000000000000000000000a0ff", at = (ms: number) => String(BigInt(1_797_000_000_000 + ms) * 1_000_000n), text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const agent = (id: string, name: string, start: number, reply: string) => ({ traceId, spanId: id.padStart(16, "0"), parentSpanId: "1".padStart(16, "0"), name, kind: 1, status: { code: 1 }, startTimeUnixNano: at(start), endTimeUnixNano: at(start + 90),
    attributes: [text("openinference.span.kind", "AGENT"), text("input.value", `Task of the ${name}`), text("output.value", reply)] });
  const workflow = { traceId, spanId: "1".padStart(16, "0"), name: "workflow", kind: 1, status: { code: 1 }, startTimeUnixNano: at(0), endTimeUnixNano: at(300), attributes: [text("openinference.span.kind", "CHAIN")] };
  expect((await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans: [workflow, agent("2", "triage", 10, "Refund"), agent("3", "refunds", 150, "Done.")] }] }] } })).ok()).toBe(true);
  await page.goto(`${url}/evaluations/cases/new?runId=${traceId}`);
  await expect(evidence(page)).toContainText("It is not clear what this run was asked.");
  await addCheck(page, "No step fails");
  await caseEditor(page).getByRole("textbox", { name: "Case name", exact: true }).fill("Refund goes through");
  const save = page.getByRole("button", { name: "Save case" }), input = caseEditor(page).getByRole("textbox", { name: /^Input/ });
  // The section can be closed when the save is refused.
  await caseEditor(page).locator("summary").filter({ hasText: /^Input$/ }).click();
  await expect(input).toBeHidden();
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "Write what the agent was asked." })).toBeVisible();
  await expect(input).toBeFocused();
  await input.fill(REFUND_INPUT);
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "Write what the agent was asked." })).toHaveCount(0);
  await expect.poll(async () => { const [first] = await (await request.get(`${url}/api/evaluations/datasets`)).json() as { id: string }[]; return first && (await latest(request, url, first.id)).cases[0]?.input; }).toBe(REFUND_INPUT);
});
