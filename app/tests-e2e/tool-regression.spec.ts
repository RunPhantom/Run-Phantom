import type { APIRequestContext } from "@playwright/test";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { addCheck, caseEditor, saveCase, startEvaluation } from "./evaluation-fixture";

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
          start_time_ms: at + 50, end_time_ms: at + 380, duration_ms: 330, input_payload: '{"order":"order-174"}',
          output_payload: failed ? '{"error":"Customer ledger unavailable"}' : '{"accepted":true}' },
      ],
      liveEvents: [],
    } });
    expect(response.ok(), await response.text()).toBe(true);
  }
}

test("a failed tool becomes a case that fails before the fix and passes after it", async ({ page, request, runPhantom: { url } }, info) => {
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
    await expect(action).toBeInViewport();
    expect(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(url + draftPath);
  const editor = caseEditor(page), name = page.getByRole("textbox", { name: "Case name", exact: true });
  await expect(name).toHaveValue("issue_refund works without an error");
  await expect(page.getByRole("textbox", { name: "Dataset name", exact: true })).toHaveValue("Refund assistant cases");
  const check = editor.getByRole("group", { name: "Check 1", exact: true });
  await expect(check).toContainText("No step fails");
  await expect(check).toContainText("Failed");
  await expect(check.getByRole("link", { name: "Open issue_refund" })).toHaveAttribute("href", sourcePath);
  await expect(editor).toContainText("1 of 1 check failed on this run, as expected for a regression case.");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: info.outputPath(`regression-${width}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await saveCase(page, "Refund assistant cases", 2);
  const datasetId = await page.getByRole("combobox", { name: "Dataset", exact: true }).inputValue();
  const saved = await (await request.get(`${url}/api/evaluations/datasets/${datasetId}`)).json() as DatasetRevision;
  expect(saved.cases).toMatchObject([{ name: "issue_refund works without an error", sourceRunId: runId, sourceSpanId: null, sourceOutput: "Request received.", rules: [{ kind: "errors", max: 0 }] }]);
  expect(JSON.stringify(saved)).not.toContain("order-174");
  expect((await startEvaluation(request, url, saved, runId, "Original")).verdict).toBe("fail");
  expect((await startEvaluation(request, url, saved, "refund-repaired", "Fixed")).verdict).toBe("pass");
  expect(errors).toEqual([]);
});

test("a link to something that is not a tool says so, and another source run brings its own suggestions", async ({ page, request, runPhantom: { url } }) => {
  await seed(request, url);
  await page.goto(url + draftPath.replace(toolSpanId, "root"));
  await expect(page.getByRole("alert").filter({ hasText: "could not verify the tool" })).toBeVisible();
  await page.goto(url + draftPath);
  const editor = caseEditor(page), source = page.getByRole("combobox", { name: "Source run", exact: true });
  await expect(editor.getByRole("group", { name: "Check 1" })).toContainText("No step fails");
  await source.selectOption("refund-repaired");
  await expect(editor.getByRole("group", { name: "Check 1" })).toHaveCount(0);
  await expect(editor).toContainText("Add at least one check.");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a check written while the run still loads is never replaced", async ({ page, request, runPhantom: { url } }) => {
  await seed(request, url, [runId]);
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/evaluations/runs/${runId}/snapshot`, async route => { await ready; await route.continue(); });
  await page.goto(url + draftPath);
  const editor = caseEditor(page), name = page.getByRole("textbox", { name: "Case name", exact: true });
  await name.fill("Keep this name");
  await addCheck(page, "Response is valid JSON");
  release();
  await expect(page.getByRole("region", { name: "From the run" })).toContainText("Refund the last order.");
  await expect(editor.getByRole("group", { name: "Check 1" })).toContainText("Response is valid JSON");
  await expect(editor.getByRole("group", { name: "Check 2" })).toHaveCount(0);
  await expect(name).toHaveValue("Keep this name");
  await expect(editor.getByRole("region", { name: "Suggested checks" })).toContainText("No step fails");
});

test("a long tool name never makes the case scroll sideways", async ({ page, request, runPhantom: { url } }, info) => {
  const toolName = "mcp__linear_server__update_pull_request_review_finding_with_every_comment_in_the_thread";
  await seed(request, url, [runId], toolName);
  const route = page.locator("[data-workspace-route]");
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url + draftPath);
    const row = caseEditor(page).getByRole("group", { name: "Check 1" });
    await expect(row).toContainText(toolName);
    if (width < 1000) await page.getByRole("radio", { name: "From the run" }).click();
    await expect(page.getByRole("region", { name: "From the run" })).toContainText(toolName);
    await page.screenshot({ path: info.outputPath(`long-${width}.png`), animations: "disabled" });
    expect(await route.evaluate(element => element.scrollWidth - element.clientWidth), `${width} px`).toBe(0);
  }
});
