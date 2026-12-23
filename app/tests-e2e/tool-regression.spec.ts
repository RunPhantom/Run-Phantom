import type { APIRequestContext } from "@playwright/test";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { startEvaluation } from "./evaluation-fixture";

const runId = "refund-declined";
const toolSpanId = "refund-attempt";
const sourcePath = `/runs/${runId}/span/${toolSpanId}`;
const draftPath = `/evaluations/cases/new?runId=${runId}&toolSpanId=${toolSpanId}`;

async function seed(request: APIRequestContext, url: string, ids = [runId, "refund-repaired"], toolName = "issue_refund") {
  const at = 1_795_000_000_000;
  for (const id of ids) {
    const failed = id === runId;
    const response = await request.post(`${url}/api/import-run`, { data: {
      run: { id, name: "Refund assistant", started_at: at, last_updated_at: at + 500 },
      spans: [
        { id: "root", run_id: id, parent_span_id: null, name: "Refund assistant", span_type: "AGENT_ROOT", status: "OK",
          start_time_ms: at, end_time_ms: at + 500, duration_ms: 500, input_payload: "Refund the last order.", output_payload: "Request received." },
        { id: toolSpanId, run_id: id, parent_span_id: "root", name: toolName, span_type: "TOOL_CALL", status: failed ? "ERROR" : "OK",
          start_time_ms: at + 50, end_time_ms: at + 380, duration_ms: 330,
          input_payload: id === "refund-withheld" ? '{"order":"[REDACTED]"}' : '{"order":"order-174"}',
          output_payload: failed ? '{"error":"Customer ledger unavailable"}' : '{"accepted":true}' },
      ],
      liveEvents: [],
    } });
    expect(response.ok(), await response.text()).toBe(true);
  }
}

test("a failed tool becomes editable checks with the agent response and explicit saving", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom;
  await seed(request, url);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(url + sourcePath);
  const drawer = page.getByRole("region", { name: "Span details" });
  await expect(drawer.getByRole("heading", { name: "issue_refund" })).toBeVisible();
  const action = drawer.getByRole("button", { name: "Create regression case" });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(drawer).toBeVisible();
    await page.screenshot({ path: info.outputPath(`tool-call-${width}.png`) });
    await expect(action).toBeInViewport();
    expect(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(url + draftPath);
  await expect(page.getByRole("textbox", { name: "Dataset name", exact: true })).toHaveValue(/regression cases$/);
  await page.getByRole("button", { name: "Create dataset", exact: true }).click();
  const draft = page.getByRole("region", { name: "Tool regression draft" });
  await expect(draft).toContainText("issue_refund");
  await expect(draft.getByRole("link", { name: "Open tool span" })).toHaveAttribute("href", sourcePath);
  await expect(page.getByRole("combobox", { name: /^Response span/ })).toHaveValue("");
  const name = page.getByRole("textbox", { name: "Case name", exact: true });
  await expect(name).toHaveValue(/issue_refund/);
  await expect(page.getByRole("combobox", { name: "Tool condition" })).toHaveValue("required");
  await expect(page.getByRole("textbox", { name: /^Tool names/ })).toHaveValue("issue_refund");
  await expect(page.getByRole("spinbutton", { name: /^Maximum errors/ })).toHaveValue("0");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await draft.evaluate(element => element.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: info.outputPath(`regression-draft-${width}.png`) });
    expect(await draft.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await name.fill("Refund without an error");
  const opened = page.waitForEvent("popup");
  await draft.getByRole("link", { name: "Open tool span" }).click();
  const original = await opened;
  await expect(original).toHaveURL(url + sourcePath);
  await expect(original.getByRole("region", { name: "Span details" })).toContainText("issue_refund");
  await original.close();
  await expect(name).toHaveValue("Refund without an error");
  await page.getByRole("button", { name: "Add case", exact: true }).click();
  const datasetId = await page.getByRole("combobox", { name: "Dataset", exact: true }).inputValue();
  const read = async (): Promise<DatasetRevision> => (await request.get(`${url}/api/evaluations/datasets/${datasetId}`)).json();
  expect((await read()).cases).toHaveLength(0);
  await expect(page.getByRole("button", { name: "Save new revision", exact: true })).toBeFocused();
  expect(new URL(page.url()).searchParams.has("toolSpanId")).toBe(false);
  await page.getByRole("button", { name: "Save new revision", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Revision", exact: true })).toHaveValue("2");
  await expect(draft).toHaveCount(0);
  const saved = await read();
  expect(saved.cases).toHaveLength(1);
  expect(saved.cases[0]).toMatchObject({
    name: "Refund without an error", sourceRunId: runId, sourceSpanId: null, sourceOutput: "Request received.",
    rules: [{ kind: "tools", operation: "required", names: ["issue_refund"] }, { kind: "errors", max: 0 }],
  });
  expect(JSON.stringify(saved)).not.toContain("order-174");
  expect((await startEvaluation(request, url, saved, runId, "Original")).verdict).toBe("fail");
  expect((await startEvaluation(request, url, saved, "refund-repaired", "Fixed")).verdict).toBe("pass");
  expect(errors).toEqual([]);
});

test("invalid tool links and source changes cannot introduce a stale expectation", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seed(request, url, [runId, "refund-repaired", "refund-withheld"]);
  const created = await request.post(url + "/api/evaluations/datasets", { data: { name: "Existing checks" } });
  expect(created.status()).toBe(201);
  const name = page.getByRole("textbox", { name: "Case name", exact: true });
  for (const invalid of [draftPath.replace(toolSpanId, "root"), draftPath.replace(runId, "refund-withheld")]) {
    await page.goto(url + invalid);
    await expect(page.getByRole("alert").filter({ hasText: "could not verify" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Tool regression draft" })).toHaveCount(0);
    await expect(name).toHaveValue("");
    await expect(page.getByRole("combobox", { name: "Rule type", exact: true })).toHaveValue("output");
  }
  await page.goto(url + draftPath);
  const draft = page.getByRole("region", { name: "Tool regression draft" });
  await expect(draft).toBeVisible();
  await name.fill("My custom check");
  await page.getByRole("combobox", { name: "Source run", exact: true }).selectOption("refund-repaired");
  await expect(page.getByRole("region", { name: "Source snapshot" })).toBeVisible();
  await expect(draft).toHaveCount(0);
  await expect(name).toHaveValue("My custom check");
  await expect(page.getByRole("combobox", { name: "Rule type", exact: true })).toHaveValue("output");
});

test("loading a linked tool in an existing dataset preserves checks already in progress", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom;
  await seed(request, url, [runId]);
  const created = await request.post(url + "/api/evaluations/datasets", { data: { name: "Release gate" } });
  expect(created.status()).toBe(201);
  const dataset: DatasetRevision = await created.json();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/evaluations/runs/${runId}/snapshot`, async route => {
    await ready;
    await route.continue();
  });
  await page.goto(url + draftPath + `&datasetId=${dataset.datasetId}&version=1`);
  const name = page.getByRole("textbox", { name: "Case name", exact: true });
  const rule = page.getByRole("combobox", { name: "Rule type", exact: true });
  try {
    await expect(page.getByRole("button", { name: "Add case", exact: true })).toBeDisabled();
    await name.fill("Keep this manually written check");
    await rule.selectOption("json");
  } finally {
    release();
  }
  await expect(page.getByRole("region", { name: "Tool regression draft" })).toBeVisible();
  await expect(name).toHaveValue("Keep this manually written check");
  await expect(rule).toHaveValue("json");
  await page.getByRole("button", { name: "Add case", exact: true }).click();
  await expect(page).toHaveURL(current => !current.searchParams.has("toolSpanId") && !current.searchParams.has("runId")
    && current.searchParams.get("datasetId") === dataset.datasetId && current.pathname === "/evaluations/cases/new" && current.searchParams.get("version") === "1");
  await page.getByRole("button", { name: "Save new revision", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Revision", exact: true })).toHaveValue("2");
  const saved: DatasetRevision = await (await request.get(`${url}/api/evaluations/datasets/${dataset.datasetId}`)).json();
  expect(saved.cases[0]).toMatchObject({ name: "Keep this manually written check", rules: [{ kind: "json" }] });
});

test("a long tool name never makes the regression case scroll sideways", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom;
  const toolName = "mcp__linear_server__update_pull_request_review_finding";
  await seed(request, url, [runId], toolName);
  expect((await request.post(url + "/api/evaluations/datasets", { data: { name: "Release gate" } })).status()).toBe(201);
  const route = page.locator("[data-workspace-route]");
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url + draftPath);
    await expect(page.getByRole("region", { name: "Tool regression draft" })).toContainText(toolName);
    await page.getByRole("button", { name: "Add case", exact: true }).click();
    const added = page.getByRole("heading", { name: `Require ${toolName}`, exact: true });
    await expect(added).toBeVisible();
    await added.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`added-case-${width}.png`), animations: "disabled" });
    expect(await route.evaluate(element => element.scrollWidth - element.clientWidth), `${width} px`).toBe(0);
    expect(await added.evaluate(element => element.getBoundingClientRect().right), `${width} px`).toBeLessThanOrEqual(width);
  }
});

for (const width of [1440, 390]) {
  test(`cancelling an edit returns to the linked tool regression at ${width} px`, async ({ page, request, runPhantom }) => {
    const { url } = runPhantom;
    await seed(request, url);
    const created = await request.post(url + "/api/evaluations/datasets", { data: { name: "Release gate" } });
    const dataset: DatasetRevision = await created.json();
    const revised = await request.put(`${url}/api/evaluations/datasets/${dataset.datasetId}`, { data: {
      expectedVersion: 1, cases: [{ name: "Refund accepted", sourceRunId: "refund-repaired", rules: [{ kind: "json" }] }],
    } });
    expect(revised.status()).toBe(201);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url + draftPath);
    const draft = page.getByRole("region", { name: "Tool regression draft" });
    const name = page.getByRole("textbox", { name: "Case name", exact: true });
    const source = page.getByRole("combobox", { name: "Source run", exact: true });
    const edit = page.getByRole("button", { name: "Edit case Refund accepted" });
    const linked = async () => {
      await expect(page.getByRole("region", { name: "Run to evaluate" })).toContainText("preselected as the source run");
      await expect(source).toHaveValue(runId);
      await expect(draft).toContainText("issue_refund");
      await expect(name).toHaveValue("Require issue_refund");
    };
    await linked();
    await edit.click();
    await expect(source).toHaveValue("refund-repaired");
    await expect(draft).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await linked();
    await edit.click();
    await name.fill("Refund accepted twice");
    await page.getByRole("button", { name: "Update case draft" }).click();
    await linked();

    await page.getByRole("region", { name: "Run to evaluate" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(page).not.toHaveURL(/runId=|toolSpanId=/);
    await page.getByRole("button", { name: "Edit case Refund accepted twice" }).click();
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await expect(source).toHaveValue("");
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}
