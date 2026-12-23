import { sendRun, spanId, textMessage, toolCallMessage, toolMessage, type SpanInput } from "./everyday-fixture";
import { expect, test } from "./fixtures";

const RUN = "e3000000000000000000000000000002", MINUTE = 60_000;
const orders = { orders: Array.from({ length: 20 }, (_, index) => ({ id: `ord_${index}`, item: "Brass table lamp" })) };
const start = [textMessage("system", "You help customers of a small shop."), textMessage("user", "List my orders")];
const history = [...start, toolCallMessage("c1", "list_orders"), toolMessage("c1", orders)];
const call = (id: string, at: number, messages: unknown, attributes: SpanInput["attributes"] = {}): SpanInput => ({ id, parent: "root", name: "chat", kind: "model", at, ms: 50, messages, output: "ok", attributes });
const root: SpanInput = { id: "root", name: "support-agent", kind: "agent", at: 0, ms: 2000 };

for (const width of [1440, 390]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width < 768, isMobile: width < 768 });
    test("shows what was sent again, what one call held and where it first appeared", async ({ page, runPhantom }) => {
      await sendRun(runPhantom.url, RUN, MINUTE, [root, call("m1", 10, start), call("m2", 200, history, { "gen_ai.usage.cache_read.input_tokens": 64 }), call("m3", 400, [...history, textMessage("user", "Thanks")])]);
      await page.goto(`${runPhantom.url}/runs/${RUN}`);
      const panel = page.getByRole("region", { name: "What filled the prompt" });
      const toggle = panel.getByRole("button", { name: /^What filled the prompt/ });
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect(panel.getByText("The result of list_orders was sent 2 times. It first appeared in model call 2.")).toBeVisible();
      await expect(panel.getByText("Sizes are estimates from text length", { exact: false })).toBeVisible();

      const chart = panel.getByRole("group", { name: /^Estimated tokens in each of 3 model calls\. The largest is call 3/ });
      const box = (await chart.boundingBox())!;
      const at = { x: box.width - 12, y: 60 };
      if (width < 768) await chart.tap({ position: at }); else await chart.click({ position: at });
      await expect(panel.getByRole("heading", { name: "Model call 3 of 3" })).toBeVisible();
      if (width < 768) await expect(chart.getByText("Model call 3", { exact: true })).toHaveCount(0);
      await expect(panel.getByText("cached tokens", { exact: false })).toHaveCount(0);
      await panel.getByRole("button", { name: "Previous" }).click();
      await expect(panel.getByText("64 cached tokens, reported by the provider", { exact: false })).toBeVisible();
      await expect(panel.getByText("Tool definitions were not captured. If this call had any, the sizes are too small.")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);

      await panel.getByRole("button", { name: "Open model call 2, where Result of list_orders was first seen" }).click();
      await expect(page).toHaveURL(new RegExp(`/runs/${RUN}/span/${spanId("m2")}$`));
    });
  });
}

test("works by keyboard and as a table, and tells a missing prompt from an empty one", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, [root, call("m1", 10, start), { ...call("m2", 200, undefined), output: "ok" }, call("m3", 400, start)]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  await panel.getByRole("button", { name: /^What filled the prompt/ }).focus();
  await page.keyboard.press("Enter");
  await panel.getByRole("group", { name: /^Estimated tokens/ }).focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(panel.locator("[data-chart-readout]")).toHaveText(/^Model call 2\. The prompt of this call was not captured\. /);
  await expect(panel.getByRole("heading", { name: "Model call 2 of 3" })).toBeVisible();
  await expect(panel.locator("p", { hasText: "The prompt of this call was not captured." }).last()).toBeVisible();
  await panel.getByRole("button", { name: "All calls" }).click();
  await expect(panel.getByText("was sent at least 2 times", { exact: false }).first()).toBeVisible();
  await panel.getByRole("button", { name: "View as table" }).click();
  await expect(panel.getByRole("row", { name: /^Call 2/ })).toContainText("Not captured");
});

test("says so when no prompt was captured", async ({ page, runPhantom }) => {
  await sendRun(runPhantom.url, RUN, MINUTE, [root, { ...call("m1", 10, undefined), output: "ok" }]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  await panel.getByRole("button", { name: /^What filled the prompt/ }).click();
  await expect(panel.getByText("The prompt of the model call was not captured, so there is nothing to measure.", { exact: false })).toBeVisible();
});

test("measures a long prompt whole and keeps the chosen call and focus", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const long = "The refund policy has many clauses. ".repeat(400);
  await sendRun(runPhantom.url, RUN, MINUTE, [root, call("m1", 10, [textMessage("system", long), textMessage("user", "Hello")]), call("m2", 200, [textMessage("system", long), textMessage("user", "Bye")])]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  await panel.getByRole("button", { name: /^What filled the prompt/ }).click();
  await expect(panel.getByRole("group", { name: new RegExp(`with about 3,[56]\\d\\d tokens`) })).toBeVisible();
  await panel.getByRole("group", { name: /^Estimated tokens/ }).focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await panel.getByRole("button", { name: "Previous" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("heading", { name: "Model call 1 of 2" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Previous" })).toBeFocused();
  // An earlier call that arrives late moves the chosen call to position 2.
  await sendRun(runPhantom.url, RUN, MINUTE + 5000, [call("m0", 10, start)]);
  await expect(panel.getByRole("heading", { name: "Model call 2 of 3" })).toBeVisible();
  await panel.getByRole("button", { name: "All calls" }).click();
  await expect(panel.getByRole("group", { name: /^Estimated tokens/ })).toBeFocused();
});

test("says that sizes are too small when the whole prompt cannot be read", async ({ page, runPhantom }) => {
  await sendRun(runPhantom.url, RUN, MINUTE, [root, call("m1", 10, [textMessage("system", "Clause. ".repeat(1000)), textMessage("user", "Hello")])]);
  await page.route("**/api/spans/**", route => route.fulfill({ status: 500, json: { error: "x" } }));
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  await panel.getByRole("button", { name: /^What filled the prompt/ }).click();
  await panel.getByRole("group", { name: /^Estimated tokens/ }).focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await expect(panel.getByText(/too small|not captured/).first()).toBeVisible();
});

test("arrow keys bring the bars of a long run into view", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await sendRun(runPhantom.url, RUN, MINUTE, [root, ...Array.from({ length: 80 }, (_, index) => call(`c${index}`, 10 + index * 10, start))]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  await panel.getByRole("button", { name: /^What filled the prompt/ }).click();
  const chart = panel.getByRole("group", { name: /^Estimated tokens/ });
  await chart.focus();
  await page.keyboard.press("End");
  const tooltip = page.locator("[data-chart-tooltip]");
  await expect(tooltip).toContainText("Model call 80");
  await expect(tooltip).toBeInViewport({ ratio: 1 });
  await expect(chart.locator(".sticky text").last()).toBeInViewport();
});

test("long prompts of a busy live run are shown while it goes on, and a table keeps the focus", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const long = "The refund policy has many clauses. ".repeat(200);
  await sendRun(runPhantom.url, RUN, 3000, Array.from({ length: 30 }, (_, index) => call(`l${index}`, 10 + index * 5, [textMessage("system", long), textMessage("user", `Hello ${index}`)])));
  await page.route("**/api/spans/**", async route => { await new Promise(resolve => setTimeout(resolve, 400)); await route.continue().catch(() => undefined); });
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  let busy = true;
  const stream = (async () => { for (let index = 0; busy; index++) { await sendRun(runPhantom.url, RUN, 1000, [{ id: `t${index}`, name: "tick", kind: "tool", at: index }]); await new Promise(resolve => setTimeout(resolve, 150)); } })();
  await panel.getByRole("button", { name: /^What filled the prompt/ }).click();
  await expect(panel.getByRole("group", { name: /^Estimated tokens in each of 30 model calls/ })).toBeVisible({ timeout: 8000 });
  busy = false;
  await stream;
  await panel.getByRole("group", { name: /^Estimated tokens/ }).focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await panel.getByRole("button", { name: "View as table" }).click();
  await panel.getByRole("button", { name: "All calls" }).click();
  await expect(panel.getByRole("button", { name: "View as chart" })).toBeFocused();
});

test("the overview says when prompts were cut short, and reads what is left of them", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const cut = (index: number) => JSON.stringify([textMessage("system", "Rule. ".repeat(100)), ...Array.from({ length: 40 }, (_, at) => textMessage("user", `Question ${index} ${at} ${"x".repeat(60)}`))]).slice(0, 1900);
  await sendRun(runPhantom.url, RUN, MINUTE, [root, ...[1, 2, 3].map(index => call(`c${index}`, index * 10, cut(index)))]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const panel = page.getByRole("region", { name: "What filled the prompt" });
  await panel.getByRole("button", { name: /^What filled the prompt/ }).click();
  await expect(panel.locator("p", { hasText: "3 prompts were only partly captured, so their sizes are too small." }).last()).toBeVisible();
  await expect(panel.getByText("This instruction text was sent at least 3 times", { exact: false })).toBeVisible();
  await panel.getByRole("group", { name: /^Estimated tokens/ }).focus();
  await page.keyboard.press("Home");
  await expect(panel.getByText("Part of this prompt is missing, so the sizes are too small.").first()).toBeVisible();
  await panel.getByRole("button", { name: "View as table" }).click();
  await expect(panel.getByRole("row", { name: /^Call 1/ })).toContainText("or more");
});
