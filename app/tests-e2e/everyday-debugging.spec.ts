import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "./fixtures";

type Step = { id: string; type: string; parent?: string; status?: string; input?: string | null; output?: string | null; inputTokens?: number | null; outputTokens?: number | null; attributes?: Record<string, unknown> };

async function importRun(request: APIRequestContext, url: string, id: string, steps: Step[], options: { ago?: number; convo?: string } = {}) {
  const at = Date.now() - (options.ago ?? 60_000);
  const spans = steps.map((step, index) => ({
    id: step.id, run_id: id, name: step.id, parent_span_id: step.parent ?? null, span_type: step.type, status: step.status ?? "OK",
    input_payload: step.input ?? null, output_payload: step.output ?? null, model: step.type === "LLM_GENERATION" ? "gpt-4o" : null, provider: step.type === "LLM_GENERATION" ? "openai" : null,
    start_time_ms: at + index * 100, end_time_ms: at + index * 100 + 90, duration_ms: 90, input_tokens: step.inputTokens ?? null, output_tokens: step.outputTokens ?? null,
    attributes: step.attributes ? JSON.stringify(step.attributes) : null,
  }));
  const response = await request.post(`${url}/api/import-run`, { data: { format: "runphantom-trace/v1", run: { id, name: id, convo_id: options.convo ?? null, started_at: at, last_updated_at: at + steps.length * 100, metadata: null }, spans, annotations: [], liveEvents: [] } });
  expect(response.ok(), await response.text()).toBe(true);
}
const prompt = (content: string) => JSON.stringify([{ role: "user", content }]);

test("the conversation shows which run failed and what the provider said", async ({ page, request, runPhantom }) => {
  const answered: Step[] = [{ id: "root-a", type: "AGENT_ROOT" }, { id: "call-a", type: "LLM_GENERATION", parent: "root-a", input: prompt("Which model is it?"), output: "The AX55." }];
  const failed: Step[] = [{ id: "root-b", type: "AGENT_ROOT", status: "ERROR" },
    { id: "call-b", type: "LLM_GENERATION", parent: "root-b", status: "ERROR", input: prompt("It still restarts"), attributes: { "otel.status.message": "429 Rate limit reached for the project" } }];
  await importRun(request, runPhantom.url, "convo-answered", answered, { ago: 120_000, convo: "router" });
  await importRun(request, runPhantom.url, "convo-failed", failed, { convo: "router" });

  await page.goto(`${runPhantom.url}/runs/convo-answered/convo`);
  await expect(page.getByText("The AX55.", { exact: true })).toBeVisible();
  await expect(page.locator("[data-convo-error]")).toHaveCount(1);
  await expect(page.locator("[data-convo-error]")).toContainText("The model call failed");
  await expect(page.locator("[data-convo-error]")).toContainText("429 Rate limit reached for the project");
  await expect(page.locator("[data-convo-run-status]")).toHaveText(["Run failed"]);
  await page.getByRole("button", { name: "open →", exact: true }).last().click();
  await expect(page).toHaveURL(/\/runs\/convo-failed/);
});

test("the run list beside a run is one Tab stop and the arrow keys move through it", async ({ page, request, runPhantom }) => {
  for (let index = 0; index < 12; index++) await importRun(request, runPhantom.url, `listed-${index}`, [{ id: `root-${index}`, type: "AGENT_ROOT" }], { ago: 60_000 + index * 1_000 });
  await page.goto(`${runPhantom.url}/runs/listed-4`);
  const list = page.getByRole("navigation", { name: "Run list" });
  await expect(list.locator("[data-run-id]")).toHaveCount(12);
  await page.getByRole("button", { name: "Hide run list" }).focus();
  await page.keyboard.press("Tab");
  await expect(list.locator('[data-run-id="listed-4"] button')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page).toHaveURL(/\/runs\/listed-5$/);
  await expect(list.locator('[data-run-id="listed-5"] button')).toBeFocused();
  await expect(page.getByRole("button", { name: "Rename listed-5" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(list.locator(":focus")).toHaveCount(0);
  await expect(page.locator("#runphantom-main :focus")).toHaveCount(1);
  await page.keyboard.press("Shift+Tab");
  await expect(list.locator('[data-run-id="listed-5"] button')).toBeFocused();
});

test("a call with a very long prompt costs the same in the run, the run list and Cost & usage", async ({ page, request, runPhantom }) => {
  const contract = "Read this contract carefully. ".repeat(8_000);
  await importRun(request, runPhantom.url, "long-prompt", [{ id: "root", type: "AGENT_ROOT" },
    { id: "call", type: "LLM_GENERATION", parent: "root", input: prompt(contract), output: "Fine.", inputTokens: 40_000, outputTokens: 1_000, attributes: { "ai.prompt": contract, "gen_ai.request.model": "gpt-4o" } }]);
  const cost = "$0.110";
  await page.goto(`${runPhantom.url}/runs/long-prompt`);
  await expect(page.getByText(`Estimated cost ${cost}`)).toBeVisible();
  const [row] = await (await request.get(`${runPhantom.url}/api/runs?ids=long-prompt`)).json() as Array<Record<string, unknown>>;
  expect(row).toMatchObject({ input_tokens: 40_000, output_tokens: 1_000, est_cost_usd: 0.11, cost_unknown_calls: 0 });
  await page.goto(`${runPhantom.url}/costs`);
  await expect(page.locator('[data-cost-panel="cost-by-model"]').getByRole("row", { name: /gpt-4o/ })).toContainText(cost);
  await expect(page.locator('[data-cost-panel="cost-top-runs"]').getByRole("row", { name: /long-prompt/ })).toContainText(cost);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("choices on Home and Cost & usage are not cut off by their frame", async ({ page, request, runPhantom }) => {
    await importRun(request, runPhantom.url, "phone", [{ id: "root", type: "AGENT_ROOT" }, { id: "call", type: "LLM_GENERATION", parent: "root", input: prompt("Hi"), output: "Hello", inputTokens: 5, outputTokens: 5 }]);
    for (const [path, name] of [["/", "Time window"], ["/costs", "Time window"], ["/costs", "Chart measure"]] as const) {
      await page.goto(`${runPhantom.url}${path}`);
      const group = page.getByRole("group", { name, exact: true });
      await expect(group).toBeVisible();
      // Measured in one step, because the page still moves while its data loads.
      const cutOff = await group.evaluate(frame => [...frame.querySelectorAll("button")].map(button => button.getBoundingClientRect().bottom - frame.getBoundingClientRect().bottom));
      expect(cutOff.length).toBeGreaterThan(1);
      expect(Math.max(...cutOff), `${path} ${name}`).toBeLessThanOrEqual(0);
    }
  });
});
