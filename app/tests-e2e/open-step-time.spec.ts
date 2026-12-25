import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Step = { at: number; parent?: number; name: string; start: number; end?: number; kind: "invoke_agent" | "execute_tool" | "chat"; error?: string; input?: string; output?: string };
const id = (run: string, at: number) => `${run.slice(0, 4)}${String(at).padStart(12, "0")}`;

async function send(url: string, run: string, startedAt: number, steps: Step[]): Promise<void> {
  const nanos = (ms: number) => String(BigInt(startedAt + ms) * 1_000_000n);
  const spans = steps.map(({ at, parent, name, start, end, kind, error, input, output }) => ({
    traceId: run, spanId: id(run, at), ...(parent === undefined ? {} : { parentSpanId: id(run, parent) }), name: kind === "invoke_agent" ? `invoke_agent ${name}` : name,
    startTimeUnixNano: nanos(start), ...(end === undefined ? {} : { endTimeUnixNano: nanos(end) }), status: error ? { code: 2, message: error } : { code: end === undefined ? 0 : 1 },
    attributes: Object.entries({ "gen_ai.operation.name": kind, ...(kind === "invoke_agent" ? { "gen_ai.agent.name": name } : kind === "execute_tool" ? { "gen_ai.tool.name": name } : { "gen_ai.request.model": "gpt-5-nano" }),
      ...(input ? { "runphantom.input": input } : {}), ...(output ? { "runphantom.output": output } : {}) }).map(([key, stringValue]) => ({ key, value: { stringValue } })),
  }));
  const response = await fetch(`${url}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
  expect(response.ok).toBe(true);
}
const fitsWidth = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
/** Set in the page and not before it loads, because a script for the start of a page cannot be taken back. */
async function useTheme(page: Page, theme: string) {
  await page.evaluate(value => localStorage.setItem("runphantom:theme", value), theme);
}
const VIEWS = [{ width: 1440, height: 900, theme: "light" }, { width: 1440, height: 900, theme: "dark" }, { width: 390, height: 844, theme: "light" }, { width: 390, height: 844, theme: "dark" }] as const;

test("a failed step without a recorded end shows no time on any part of the run page", async ({ page, runPhantom: { url } }, info) => {
  const RUN = "ab12".repeat(8);
  await send(url, RUN, Date.now() - 3_600_000, [
    { at: 1, name: "support", kind: "invoke_agent", start: 0, error: "agent stopped", input: "Refund order 4471" },
    { at: 2, parent: 1, name: "look_up", kind: "execute_tool", start: 100, end: 1_600, output: "found" },
    { at: 3, parent: 1, name: "refunds", kind: "invoke_agent", start: 2_000, error: "refund agent stopped", input: "Refund it" },
    { at: 4, parent: 3, name: "chat", kind: "chat", start: 2_100, end: 3_000, output: "I will refund it." },
    { at: 5, parent: 3, name: "pay", kind: "execute_tool", start: 3_100, error: "connection lost" },
    { at: 6, parent: 1, name: "instant", kind: "execute_tool", start: 1_700, end: 1_700 },
  ]);
  await page.goto(url);
  for (const { theme, ...size } of VIEWS) {
    const view = `${size.width}-${theme}`, shot = async (name: string) => { await fitsWidth(page); await page.screenshot({ path: info.outputPath(`${name}-${view}.png`), animations: "disabled" }); };
    await page.setViewportSize(size);
    await useTheme(page, theme);
    await page.goto(`${url}/runs/${RUN}`);
    if (theme === "dark") await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("[data-run-duration]")).toHaveText("—");
    await expect(page.getByText(/Failed at step \d of 5 — pay: connection lost/).first()).toBeVisible();
    const card = page.locator(`[data-sub-agent="${id(RUN, 3)}"]`);
    await expect(card).toContainText("no recorded end");
    await card.getByRole("button", { name: /^agent\s*refunds/ }).click();
    await expect(page.getByRole("region", { name: "refunds sub-agent details" })).toContainText("1 LLM call · 1 tool · no recorded end");
    await expect(page.getByText("<1ms")).toHaveCount(0);
    await shot("overview");

    await page.goto(`${url}/runs/${RUN}/spans`);
    const time = (at: number) => page.locator(`[data-span-row="${id(RUN, at)}"] [data-span-duration]`);
    await expect(time(5)).toHaveText("—");
    for (const [at, text] of [[1, "—"], [2, "1.5s"], [3, "—"], [4, "900ms"], [6, "<1ms"]] as const) await expect(time(at)).toHaveText(text);
    if (size.width === 1440) await expect(page.locator("[data-trace-slowest]")).toContainText("look_up1.5s");
    await shot("steps");
    await page.locator(`[data-span-row="${id(RUN, 5)}"]`).click();
    await expect(page.getByText("no recorded end").first()).toBeVisible();
    await shot("step");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/runs/${RUN}`);
  // The error of the agent around the run is not counted again.
  await page.getByLabel("2 run errors. Focus for details.").focus();
  const errors = page.getByRole("region", { name: "Error details" });
  await expect(errors).toContainText("pay");
  await expect(errors.getByText("no recorded end")).toHaveCount(2);
  await page.goto(`${url}/runs`);
  await expect(page.getByRole("gridcell", { name: /Duration unknown/ })).toBeVisible();
});

test("Home counts errors together that differ only in how long something took", async ({ page, runPhantom: { url } }, info) => {
  const failed = (run: string, minutes: number, error: string) => send(url, run.repeat(8), Date.now() - minutes * 60_000, [{ at: 1, name: "support", kind: "invoke_agent", start: 0, end: 40_000 }, { at: 2, parent: 1, name: "issue_refund", kind: "execute_tool", start: 10, end: 39_000, error }]);
  await failed("aa01", 40, "Payment timed out after 31 s");
  await failed("aa02", 30, "Payment timed out after 32 s");
  await failed("aa03", 20, "Payment failed with status code 503");
  await failed("aa04", 10, "Payment failed with status code 504");
  await page.goto(url);
  for (const { theme, ...size } of VIEWS) {
    await page.setViewportSize(size);
    await useTheme(page, theme);
    await page.goto(url);
    const groups = page.getByRole("region", { name: "Needs a look" }).locator("[data-failure-group]");
    await expect(groups).toHaveCount(3);
    await expect(groups.first()).toContainText("Payment timed out after 32 s (times differ)");
    await expect(groups.filter({ hasText: "status code 503" })).toHaveCount(1);
    await expect(groups.filter({ hasText: "status code 504" })).toHaveCount(1);
    await expect(groups.first()).toContainText("2 runs");
    await expect(groups.first()).toHaveAttribute("href", new RegExp("aa02".repeat(8)));
    await fitsWidth(page);
    await groups.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`home-${size.width}-${theme}.png`), animations: "disabled" });
  }
  await page.goto(`${url}/evaluations/live/patterns`);
  await expect(page.getByRole("list", { name: "Error patterns" }).getByRole("listitem").filter({ hasText: "Payment timed out after 32 s" })).toContainText("Time: differs between runs");
  await page.screenshot({ path: info.outputPath("patterns.png"), animations: "disabled" });
});
