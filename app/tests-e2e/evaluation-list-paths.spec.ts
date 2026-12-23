import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "./fixtures";
import { caseEditor, startEvaluation } from "./evaluation-fixture";
import { latest } from "./evaluation-w3-a-fixture";

const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });
/** An agent that orders two items. Every run makes new line IDs. */
async function captureOrder(request: APIRequestContext, url: string, id: string, quantity: number): Promise<void> {
  const base = 1_797_000_000_000 + Number(id.slice(-1)) * 60_000, at = (ms: number) => String(BigInt(base + ms) * 1_000_000n);
  const span = (slot: number, name: string, start: number, end: number, attributes: object[]) => ({ traceId: id, spanId: `${id.slice(-8)}0000000${slot}`, ...(slot === 1 ? {} : { parentSpanId: `${id.slice(-8)}00000001` }), name, kind: 1, startTimeUnixNano: at(start), endTimeUnixNano: at(end), status: { code: 1 }, attributes });
  const items = [{ sku: "LAMP-2", quantity, lineId: `line-${id.slice(-1)}-1` }, { sku: "BULB-9", quantity: 1, lineId: `line-${id.slice(-1)}-2` }];
  const spans = [span(1, "Order agent", 0, 1000, [attribute("runphantom.span.kind", "agent_root"), attribute("runphantom.input", "Order two lamps and a bulb."), attribute("runphantom.output", "Ordered.")]),
    span(2, "create_order", 100, 200, [attribute("gen_ai.operation.name", "execute_tool"), attribute("gen_ai.tool.name", "create_order"), attribute("gen_ai.tool.call.arguments", JSON.stringify({ items })), attribute("gen_ai.tool.call.result", '{"ok":true}')]),
    span(3, "chat", 900, 980, [attribute("gen_ai.operation.name", "chat"), attribute("gen_ai.provider.name", "openai"), attribute("gen_ai.request.model", "gpt-4.1-mini"), attribute("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Ordered." }] }]))])];
  const response = await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
  expect(response.ok(), await response.text()).toBe(true);
}
const [FIRST, SECOND, WRONG] = [1, 2, 3].map(number => `0000000000000000000000000000b00${number}`);

for (const [theme, width] of [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const) test(`one choice ignores an ID in every entry of a list, ${theme} at ${width} px`, async ({ page, request, runPhantom: { url } }, info) => {
  await captureOrder(request, url, FIRST, 2); await captureOrder(request, url, SECOND, 2); await captureOrder(request, url, WRONG, 20);
  await page.addInitScript(value => localStorage.setItem("runphantom:theme", value), theme);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${url}/evaluations/cases/new?runId=${FIRST}`);
  await page.getByRole("button", { name: /Use this run’s tool path/ }).click();
  const check = caseEditor(page).getByRole("group", { name: "Check 1", exact: true }), chips = check.getByRole("list", { name: "Compared arguments of call 1" });
  await expect(chips.getByRole("button")).toHaveText([/items\.\*\.sku/, /items\.\*\.quantity/, /items\.\*\.lineId/]);
  await expect(check).toContainText("A star stands for every entry of a list.");
  const id = chips.getByRole("button", { name: /items\.\*\.lineId/ });
  await id.focus();
  await page.keyboard.press("Space");
  await expect(id).toHaveAttribute("aria-pressed", "false");
  await expect(id).toContainText("ignored");
  await expect(check).toContainText("Passed");
  await id.evaluate(element => element.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: info.outputPath(`ignored-${theme}-${width}.png`) });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  await caseEditor(page).getByRole("textbox", { name: "Case name", exact: true }).fill("The order has the right items");
  await caseEditor(page).getByRole("button", { name: "Save case", exact: true }).click();
  await expect(page.getByText(/^Saved in .+, revision \d+\.$/)).toBeVisible();
  const [{ id: dataset }] = await (await request.get(`${url}/api/evaluations/datasets`)).json(), revision = await latest(request, url, dataset);
  expect(revision.cases[0].rules[0]).toMatchObject({ kind: "calls", calls: [{ name: "create_order", args: { ignore: ["items.*.lineId"] } }] });
  expect((await startEvaluation(request, url, revision, SECOND, "Second")).results[0].status).toBe("pass");
  expect((await startEvaluation(request, url, revision, WRONG, "Wrong")).results[0].checks[0]).toMatchObject({ status: "fail", reason: "create_order call 1: argument items.0.quantity is different.", evaluatorVersion: "calls:3" });
});
