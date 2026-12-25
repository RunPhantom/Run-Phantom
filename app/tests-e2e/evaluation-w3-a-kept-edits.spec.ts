import type { Page } from "@playwright/test";
import type { Rule } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, saveCase } from "./evaluation-fixture";
import { captureRefund, latest, markGood, refundDataset, REFUND_INPUT, REFUND_RUNS } from "./evaluation-w3-a-fixture";

const row = (page: Page, position: number) => caseEditor(page).getByRole("group", { name: `Check ${position}`, exact: true });
const name = (page: Page) => page.getByRole("textbox", { name: "Case name", exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save case", exact: true });
const open = (page: Page, position: number) => row(page, position).getByRole("button", { expanded: false }).first().click();
const JSON_CHECK: Rule = { kind: "json" };

test("edits stay through a reconnect that brings a newer revision or a failed read", async ({ page, context, request, runPhantom: { url } }) => {
  const revision = await refundDataset(request, url, [{ name: "Mine", rules: [JSON_CHECK] }, { name: "Other", rules: [JSON_CHECK] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}?version=latest`);
  await name(page).fill("Mine, renamed");
  await request.put(`${url}/api/evaluations/datasets/${revision.datasetId}`, { data: { expectedVersion: 2, cases: revision.cases.map(({ id, name, input, rules }) => ({ id, name: name === "Other" ? "Other, renamed" : name, input, rules })) } });
  const reconnect = async (status: number) => {
    // A reconnect reads again only what is older than two seconds.
    await page.waitForTimeout(2_100);
    const read = page.waitForResponse(response => response.url().endsWith("/api/evaluations/datasets") && response.status() === status);
    await context.setOffline(true); await context.setOffline(false);
    await read;
  };
  await reconnect(200);
  await expect(page.getByText("Revision 2. The latest is 3.")).toBeVisible();
  await expect(name(page)).toHaveValue("Mine, renamed");
  await page.route("**/api/evaluations/datasets", route => route.fulfill({ status: 500, json: { error: "The database is busy" } }));
  await reconnect(500);
  await expect(page.getByRole("alert").filter({ hasText: "The database is busy" })).toBeVisible({ timeout: 20_000 });
  await expect(name(page)).toHaveValue("Mine, renamed");
  await page.unrouteAll();
  await saveCase(page, "Refund cases", 4);
  expect((await latest(request, url, revision.datasetId)).cases.map(item => item.name)).toEqual(["Mine, renamed", "Other, renamed"]);
});

test("a list of expected values keeps text, numbers, line breaks and empty text apart", async ({ page, request, runPhantom: { url } }) => {
  const rule: Rule = { kind: "value", from: { in: "responseJson", path: "a" }, test: { is: "oneOf", values: ["129", "l1\nl2", "", 1.05] } };
  const revision = await refundDataset(request, url, [{ name: "Values", rules: [rule, { kind: "value", from: { in: "responseJson", path: "b" }, test: { is: "equals", value: "m1\nm2" } }] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}`);
  await open(page, 1);
  await row(page, 1).getByRole("button", { name: "Add another" }).click();
  await expect(row(page, 1).getByRole("textbox", { name: "Expected value 5" })).toBeFocused();
  await page.keyboard.type("paid");
  await row(page, 1).getByRole("button", { name: "Add another" }).click();
  await row(page, 1).getByRole("combobox", { name: "Type of expected value 6" }).selectOption("number");
  await row(page, 1).getByRole("textbox", { name: "Expected value 6" }).pressSequentially("2.05");
  await open(page, 2);
  await row(page, 2).getByRole("textbox", { name: "Expected value" }).press("End");
  await row(page, 2).getByRole("textbox", { name: "Expected value" }).press("Control+End");
  await row(page, 2).getByRole("textbox", { name: "Expected value" }).pressSequentially("!");
  await saveCase(page, "Refund cases", 3);
  expect((await latest(request, url, revision.datasetId)).cases[0].rules).toEqual([{ ...rule, test: { is: "oneOf", values: ["129", "l1\nl2", "", 1.05, "paid", 2.05] } }, { kind: "value", from: { in: "responseJson", path: "b" }, test: { is: "equals", value: "m1\nm2!" } }]);
});

test("renaming a case changes nothing else, and a tag with a comma stays whole", async ({ page, request, runPhantom: { url } }) => {
  const rules: Rule[] = [{ kind: "value", from: { in: "toolArgument", tool: "issue_refund", path: "orderId", calls: "every" }, test: { is: "equals", value: "4471" } }, { kind: "limit", measure: "toolCalls", max: 3 }];
  const revision = await refundDataset(request, url, [{ name: "Exact", rules, tags: ["a, b", "c"] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}`);
  await expect(save(page)).toBeDisabled();
  await name(page).fill("Exact, renamed");
  await saveCase(page, "Refund cases", 3);
  expect((await latest(request, url, revision.datasetId)).cases[0]).toMatchObject({ name: "Exact, renamed", rules, tags: ["a, b", "c"] });
});

test("text that is not part of a check yet stops the save and stays", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "json");
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.json}`);
  await name(page).fill("Shape");
  const shape = await addCheck(page, "Response JSON has the right shape"), alert = caseEditor(page).locator("footer").getByRole("alert");
  await shape.getByRole("textbox", { name: "New field in The value" }).fill("status");
  await shape.getByRole("button", { name: "Done" }).click();
  await save(page).click();
  await expect(alert).toHaveText("Add the field “status” or clear it.");
  await expect(shape.getByRole("textbox", { name: "New field in The value" })).toBeFocused();
  await page.keyboard.press("Enter");
  const field = shape.getByRole("textbox", { name: "Field name" });
  await shape.getByRole("textbox", { name: "New field in The value" }).fill("refund");
  await page.keyboard.press("Enter");
  await field.first().fill("refund");
  await save(page).click();
  await expect(alert).toHaveText("Another field already has this name, or the name is empty.");
  await field.first().fill("state");
  const path = await addCheck(page, "The run uses an exact tool path");
  // The check starts with the calls of the source run, and the added one goes last.
  await path.getByRole("textbox", { name: "Another call" }).fill("lookup_order");
  await save(page).click();
  await expect(alert).toHaveText("Add the call “lookup_order” or clear it.");
  await expect(path.getByRole("textbox", { name: "Another call" })).toBeFocused();
  await page.keyboard.press("Enter");
  await open(page, 1);
  await field.first().fill("status");
  await page.keyboard.press("Control+s");
  await expect(page.getByText(/^Saved in Support agent cases/)).toBeVisible();
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json();
  expect((await latest(request, url, id)).cases[0].rules).toEqual([{ kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "object", fields: { status: { type: "string" }, refund: { type: "string" } } } },
    { kind: "calls", order: "same", extra: "forbid", calls: [...["lookup_order", "check_refund_policy", "issue_refund"].map(name => ({ name, args: { match: "exact", value: expect.any(Object) } })), { name: "lookup_order" }] }]);
});

test("switching how arguments are compared keeps the edited values", async ({ page, request, runPhantom: { url } }) => {
  for (const kind of ["good", "second", "twice"] as const) await captureRefund(request, url, kind);
  await markGood(request, url, [REFUND_RUNS.good, REFUND_RUNS.second]);
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.twice}`);
  await page.getByRole("button", { name: /good run’s tool path/ }).click();
  const path = row(page, 3), json = path.getByRole("textbox", { name: "Arguments of call 3 as JSON" }), mode = path.getByRole("combobox", { name: "Arguments of call 3" });
  await path.getByText("Edit the values").nth(2).click();
  await json.fill('{"orderId":"4471","amountUsd":130,"requestId":"x"}');
  await mode.selectOption("none");
  await mode.selectOption("exact");
  await expect(path.getByRole("button", { name: /amountUsd 130/ })).toHaveAttribute("aria-pressed", "true");
  await expect(path.getByRole("button", { name: /requestId/ })).toHaveAttribute("aria-pressed", "false");
  await saveCase(page, "Reference", 3);
  const [{ id }] = await (await request.get(`${url}/api/evaluations/datasets`)).json();
  expect((await latest(request, url, id)).cases[1].rules[2]).toMatchObject({ calls: [{}, {}, { args: { match: "exact", value: { orderId: "4471", amountUsd: 130, requestId: "x" }, ignore: ["requestId"] } }] });
});

test("a typed input survives choosing a source run", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "good");
  await page.goto(`${url}/evaluations/cases/new`);
  await page.getByRole("textbox", { name: /^Input/ }).fill("My own question");
  await page.getByRole("combobox", { name: "Source run" }).selectOption(REFUND_RUNS.good);
  await expect(page.getByRole("textbox", { name: /^Input/ })).toHaveValue("My own question");
  await expect(page.getByText("This run had another input than your case.")).toBeVisible();
  await page.getByRole("checkbox", { name: /Use my own input/ }).uncheck();
  await expect(page.getByText("This run had another input than your case.")).toHaveCount(0);
});

test("a save whose answer was lost is recognised, and is not added twice", async ({ page, request, runPhantom: { url } }) => {
  const revision = await refundDataset(request, url, [{ name: "First", rules: [JSON_CHECK] }]), target = `**/api/evaluations/datasets/${revision.datasetId}`;
  const loseAnswer = () => page.route(target, async route => { if (route.request().method() !== "PUT") return route.continue(); await route.fetch(); await route.abort("connectionreset"); });
  await page.goto(`${url}/evaluations/cases/new?datasetId=${revision.datasetId}`);
  await name(page).fill("Second");
  await page.getByRole("textbox", { name: /^Input/ }).fill(REFUND_INPUT);
  await addCheck(page, "Response is valid JSON");
  await loseAnswer();
  await save(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "may or may not be saved" })).toBeVisible();
  await page.unrouteAll();
  await saveCase(page, "Refund cases", 3);
  await page.getByRole("link", { name: /^Second/ }).click();
  await name(page).fill("Second, renamed");
  await loseAnswer();
  await save(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "may or may not be saved" })).toBeVisible();
  await page.unrouteAll();
  await saveCase(page, "Refund cases", 4);
  expect((await latest(request, url, revision.datasetId)).cases.map(item => item.name)).toEqual(["First", "Second, renamed"]);
});

test("a question about losing a case goes away once the case is saved", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "failed");
  await page.goto(`${url}/runs/${REFUND_RUNS.failed}`);
  await page.locator("[data-run-header]").getByRole("button", { name: "Create regression case" }).click();
  const sheet = page.getByRole("dialog", { name: "Create regression case" });
  await expect(name(page)).toHaveValue("issue_refund works without an error");
  let release = () => {};
  await page.route("**/api/evaluations/datasets/*", async route => { if (route.request().method() === "PUT") await new Promise<void>(resolve => { release = resolve; }); await route.continue(); });
  const sent = page.waitForRequest(item => item.method() === "PUT");
  await save(page).click();
  await sent;
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toContainText("still being saved");
  release();
  await expect(sheet.getByText(/^Saved in/)).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("half a number is refused, and a failed preview leaves no check waiting", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "good");
  await page.route("**/api/evaluations/checks/preview", route => route.fulfill({ status: 500, json: { error: "No" } }));
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.good}`);
  await name(page).fill("Length");
  const check = await addCheck(page, "Response contains some text");
  await check.getByRole("textbox", { name: "Text", exact: true }).fill("$129");
  await expect(page.getByText("These checks could not be tested on the run.")).toBeVisible();
  await expect(check).not.toContainText("Waiting");
  await check.getByRole("combobox", { name: "Condition" }).selectOption("length");
  await check.getByRole("spinbutton", { name: "At most" }).fill("50");
  await check.getByRole("spinbutton", { name: "At least" }).pressSequentially("2e");
  await save(page).click();
  await expect(caseEditor(page).locator("footer").getByRole("alert")).toHaveText("“At least” is not a number.");
});

test("every control of a shape and a tool path is reachable at 320 px", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "json");
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.json}`);
  const shape = await addCheck(page, "Response JSON has the right shape");
  await shape.getByRole("button", { name: "Learn from this run" }).click();
  await addCheck(page, "A tool returns the right value");
  await open(page, 1);
  const cut = () => page.getByRole("region", { name: "Checks", exact: true }).evaluate(pane => { const edge = pane.getBoundingClientRect().right + 1; return [...pane.querySelectorAll("button, input, select, textarea")].filter(item => item.getBoundingClientRect().right > edge).length; });
  await expect(shape.getByRole("button", { name: "Remove field sku" })).toBeVisible();
  expect(await cut()).toBe(0);
  await page.getByRole("button", { name: /this run’s tool path|good run’s tool path/ }).click();
  await expect(row(page, 3).getByRole("button", { name: "Remove call 3" })).toBeVisible();
  expect(await cut()).toBe(0);
});

for (const width of [1440, 390]) test(`long values and long tool names stay inside their pane at ${width} px`, async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "good", { input: "word".repeat(200) });
  const at = (ms: number) => String((1_797_000_000_000n + BigInt(ms)) * 1_000_000n), text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: REFUND_RUNS.good, spanId: "00000000000000ff", parentSpanId: "0000a00100000001", name: "long", kind: 1, startTimeUnixNano: at(700), endTimeUnixNano: at(750), status: { code: 1 },
    attributes: [text("gen_ai.operation.name", "execute_tool"), text("gen_ai.tool.name", "t".repeat(120)), text("gen_ai.tool.call.arguments", JSON.stringify({ ["name".repeat(25)]: "v".repeat(500) }))] }] }] }] } });
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.good}`);
  if (width === 390) await page.getByRole("radio", { name: "From the run" }).or(page.getByRole("tab", { name: "From the run" })).or(page.getByRole("button", { name: "From the run" })).first().click();
  const pane = page.getByRole("region", { name: "From the run", exact: true });
  await expect(pane.getByText("t".repeat(120))).toBeVisible();
  const right = await pane.evaluate(element => element.getBoundingClientRect().right);
  expect(await pane.locator("button").evaluateAll((buttons, edge) => buttons.filter(button => button.getBoundingClientRect().right > edge + 1).length, right)).toBe(0);
});

test("half-typed text in a saved case asks before it is lost, and the words of a check outlive its condition", async ({ page, request, runPhantom: { url } }) => {
  const revision = await refundDataset(request, url, [{ name: "Tools", rules: [{ kind: "tools", operation: "required", names: ["lookup_order"] }, { kind: "output", operation: "contains", value: "$129 {a}" }] }]);
  page.on("dialog", dialog => void dialog.accept());
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}`);
  await open(page, 2);
  const condition = row(page, 2).getByRole("combobox", { name: "Condition" });
  for (const next of ["containsAny", "oneOf", "pattern", "equals", "contains"]) await condition.selectOption(next);
  await expect(row(page, 2).getByRole("textbox", { name: "Text", exact: true })).toHaveValue("$129 {a}");
  await page.reload();
  await expect(save(page)).toBeDisabled();
  await open(page, 1);
  await row(page, 1).getByRole("textbox", { name: "Another tool" }).fill("issue_refund");
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("unsaved changes to this case");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await save(page).click();
  await expect(caseEditor(page).locator("footer").getByRole("alert")).toHaveText("Add the tool “issue_refund” or clear it.");
});

test("a lost answer while the dataset is made does not make a second one", async ({ page, request, runPhantom: { url } }) => {
  await page.goto(`${url}/evaluations/cases/new`);
  await name(page).fill("Only");
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Lost");
  await page.getByRole("textbox", { name: /^Input/ }).fill(REFUND_INPUT);
  await addCheck(page, "Response is valid JSON");
  await page.route("**/api/evaluations/datasets", async route => { if (route.request().method() !== "POST") return route.continue(); await route.fetch(); await route.abort("connectionreset"); });
  await save(page).click();
  await expect(page.getByRole("alert").filter({ hasText: "may or may not exist" })).toBeVisible();
  await page.unrouteAll();
  await saveCase(page, "Lost", 2);
  expect(await (await request.get(`${url}/api/evaluations/datasets`)).json()).toHaveLength(1);
});

test("a filter that is changed right after another keeps both changes", async ({ page, request, runPhantom: { url } }) => {
  const revision = await refundDataset(request, url, [{ name: "Refund", tags: ["money"], rules: [JSON_CHECK] }, { name: "Parcel", rules: [JSON_CHECK] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}?version=latest&q=nothing`);
  await expect(page.getByText("No cases match these filters.")).toBeVisible();
  const browser = await page.context().newCDPSession(page);
  await browser.send("Emulation.setCPUThrottlingRate", { rate: 20 });
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("combobox", { name: "Tag", exact: true }).selectOption("money");
  await page.getByRole("searchbox", { name: "Search cases" }).pressSequentially("refund");
  await browser.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await expect(page.getByRole("link", { name: /^Refund/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Parcel/ })).toHaveCount(0);
  await expect(page).toHaveURL(/version=latest&q=refund&tag=money|version=latest&tag=money&q=refund/);
  await page.reload();
  await expect(page.getByRole("searchbox", { name: "Search cases" })).toHaveValue("refund");
});

test("a filter that is undone at once still lets Back restore the earlier one", async ({ page, request, runPhantom: { url } }) => {
  const revision = await refundDataset(request, url, [{ name: "Refund", rules: [JSON_CHECK] }, { name: "Invoice", rules: [JSON_CHECK] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}?version=latest&q=invoice`);
  const search = page.getByRole("searchbox", { name: "Search cases" });
  await expect(page.getByRole("link", { name: /^Invoice/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Refund/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Revision", exact: true }).selectOption("2");
  await expect(search).toHaveValue("");
  await search.focus();
  await Promise.all([page.keyboard.press("a"), page.keyboard.press("Backspace")]);
  await expect(search).toHaveValue("");
  await page.goBack();
  await expect(search).toHaveValue("invoice");
  await expect(page.getByRole("link", { name: /^Refund/ })).toHaveCount(0);
});

test("a link to a revision that does not exist leads to the latest case", async ({ page, request, runPhantom: { url } }) => {
  const revision = await refundDataset(request, url, [{ name: "Refund", rules: [JSON_CHECK] }]);
  for (const version of ["99", "none"]) {
    await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}?version=${version}`);
    await page.getByRole("button", { name: "Go to latest" }).click();
    await expect(name(page)).toHaveValue("Refund");
    await expect(page).toHaveURL(/version=latest$/);
  }
});

test("Enter creates the dataset that was just named", async ({ page, request, runPhantom: { url } }) => {
  await page.goto(`${url}/evaluations/datasets`);
  await page.getByRole("button", { name: /^(New dataset|Create a dataset)$/ }).first().click();
  const field = page.getByRole("dialog", { name: "New dataset" }).getByRole("textbox", { name: "Dataset name", exact: true });
  await field.press("Enter");
  await expect(page.getByRole("dialog", { name: "New dataset" })).toBeVisible();
  await field.fill("Checkout");
  await field.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Checkout", exact: true })).toBeVisible();
  expect(await (await request.get(`${url}/api/evaluations/datasets`)).json()).toHaveLength(1);
});

test("a run that went wrong never offers its own path, and leaving a saved case speaks of changes", async ({ page, request, runPhantom: { url } }) => {
  await captureRefund(request, url, "twice");
  await page.goto(`${url}/evaluations/cases/new?runId=${REFUND_RUNS.twice}`);
  await expect(row(page, 1)).toContainText("issue_refund was called 2 times with the same orderId.");
  await expect(page.getByRole("button", { name: /tool path/ })).toHaveCount(0);
  const revision = await refundDataset(request, url, [{ name: "Saved", rules: [JSON_CHECK] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}/cases/${revision.cases[0].id}`);
  await name(page).fill("Changed");
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page.getByRole("alertdialog", { name: "Discard your changes?" })).toContainText("Your unsaved changes to this case will be lost.");
});
