import type { Page } from "@playwright/test";
import { sendRun, spanId, textMessage, type SpanInput } from "./everyday-fixture";
import { expect, test } from "./fixtures";

const RUN = "e3000000000000000000000000000001";
const MINUTE = 60_000;
const search = (index: number, changes: Partial<SpanInput> = {}): SpanInput =>
  ({ id: `s${index}`, parent: "root", name: "search_docs", kind: "tool", at: 100 + index * 50, args: { page: index }, ...changes });
const conversation = (searches: number[], failed: number[] = []): SpanInput[] => [
  { id: "root", name: "research-agent", kind: "agent", at: 0, ms: 4000 },
  { id: "ask", parent: "root", name: "chat", kind: "model", at: 10, ms: 40, messages: [textMessage("user", "Read the refund policy")], output: "I will search the policy." },
  ...searches.map(index => search(index, failed.includes(index) ? { error: "Search index timed out" } : failed.includes(index - 1) ? { args: { page: index - 1 } } : {})),
];
const pill = (page: Page, id: string) => page.locator(`[data-tool-span-id="${spanId(id)}"]`);

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`repeated calls fold into one line and failures stay visible at ${viewport.width}px`, async ({ page, runPhantom }) => {
    await page.setViewportSize(viewport);
    await sendRun(runPhantom.url, RUN, MINUTE, conversation(Array.from({ length: 14 }, (_, index) => index), [4, 9]));
    await page.goto(`${runPhantom.url}/runs/${RUN}`);
    const fold = page.getByRole("button", { name: "search_docs, 14 calls, 2 failed, 2 retries. Show all 14 calls" });
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("[data-tool-span-id]")).toHaveCount(4);
    for (const id of ["s4", "s5", "s9", "s10"]) await expect(pill(page, id)).toBeVisible();

    await fold.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-tool-span-id]")).toHaveCount(14);
    await page.getByRole("button", { name: /^search_docs, 14 calls.*Fold$/ }).click();
    await expect(page.locator("[data-tool-span-id]")).toHaveCount(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  });
}

test("a timeline bar opens the fold that hides its call", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, conversation([0, 1, 2, 3, 4]));
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await expect(page.locator('[data-folded-calls="search_docs"]')).toBeVisible();
  await expect(pill(page, "s3")).toHaveCount(0);
  await page.locator(`button[data-timeline-span-id="${spanId("s3")}"]`).click();
  await expect(pill(page, "s3").getByRole("button", { name: "Collapse tool call search_docs" })).toBeVisible();
});

test("E goes to each failed step, also inside a closed sub-agent, and starts again after the last", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, [
    ...conversation([0, 1, 2, 3], [2]),
    { id: "helper", parent: "root", name: "policy-helper", kind: "agent", at: 500, ms: 400 },
    { id: "hmodel", parent: "helper", name: "chat", kind: "model", at: 510, messages: [textMessage("user", "Check the clause")], output: "Checking." },
    { id: "hfail", parent: "helper", name: "read_clause", kind: "tool", at: 560, error: "Clause not found" },
  ]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await expect(page.locator('[data-folded-calls="search_docs"]')).toBeVisible();
  await expect(pill(page, "hfail")).toHaveCount(0);
  await page.keyboard.press("e");
  await expect(pill(page, "s2").getByRole("button")).toBeFocused();
  await page.keyboard.press("e");
  await expect(pill(page, "hfail").getByRole("button")).toBeFocused();
  await expect(pill(page, "hfail")).toBeInViewport();
  await page.keyboard.press("e");
  await expect(pill(page, "s2").getByRole("button")).toBeFocused();
  await page.keyboard.press("Shift+?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" }).getByText("Next failed step")).toHaveCount(1);
});

test("a call the reader has open stays open when new calls arrive and the group folds", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, 2000, conversation([0]).slice(1));
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await pill(page, "s0").getByRole("button").click();
  await expect(pill(page, "s0").getByText("Output", { exact: true })).toBeVisible();
  await sendRun(runPhantom.url, RUN, 2000, [search(1), search(2)]);
  await expect(page.locator('[data-folded-calls="search_docs"]')).toBeVisible();
  await expect(pill(page, "s0").getByText("Output", { exact: true })).toBeVisible();
});

test("a failure that only the tool's result reports is counted, shown and reached with E", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const flagged = { attributes: { "lk.function_tool.name": "search_docs", "lk.function_tool.arguments": "{\"page\":2}", "lk.function_tool.output": "Search index offline", "lk.function_tool.is_error": "true" } };
  await sendRun(runPhantom.url, RUN, MINUTE, [...conversation([0, 1]), search(2, flagged), search(3), search(4)]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await expect(page.getByRole("button", { name: "search_docs, 5 calls, 1 failed. Show all 5 calls" })).toBeVisible();
  await expect(pill(page, "s2").getByText("failed in its result")).toBeVisible();
  await expect(page.locator("[data-tool-span-id]")).toHaveCount(1);
  await page.keyboard.press("e");
  await expect(pill(page, "s2").getByRole("button")).toBeFocused();
});

test("a running call the reader opened stays when it ends well, and focus survives the fold", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, 2000, conversation([0]).slice(1));
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await pill(page, "s0").getByRole("button").focus();
  await sendRun(runPhantom.url, RUN, 2000, [search(1), search(2)]);
  const fold = page.locator('[data-folded-calls="search_docs"]');
  await expect(fold).toBeVisible();
  await expect(pill(page, "s0").getByRole("button")).toBeFocused();
  await expect(page.locator("[data-tool-span-id]")).toHaveCount(1);
  await sendRun(runPhantom.url, RUN, 2000, [search(3)]);
  await expect(fold.getByRole("button", { name: /^search_docs, 4 calls/ })).toBeVisible();
  await expect(pill(page, "s0").getByRole("button")).toBeFocused();
  await fold.getByRole("button", { name: /Show all 4 calls$/ }).click();
  await fold.getByRole("button", { name: /Fold$/ }).click();
  await expect(page.locator("[data-tool-span-id]")).toHaveCount(0);
});

test("E focuses the failed step itself, also a failed first answer and a failed retrieval", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, [
    { id: "root", name: "research-agent", kind: "agent", at: 0, ms: 4000 },
    { id: "ask", parent: "root", name: "chat", kind: "model", at: 10, ms: 40, messages: [textMessage("user", "Read it")], output: "Partial", error: "Rate limited" },
    { id: "find", parent: "root", name: "retrieve docs", kind: "tool", at: 100, error: "Vector store offline", attributes: { "gen_ai.operation.name": "retrieval", "openinference.span.kind": "RETRIEVER" } },
  ]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await expect(page.locator("[data-failed-step]").first()).toBeVisible();
  await page.keyboard.press("e");
  await expect(page.locator(`[data-failed-step="${spanId("ask")}"]`)).toBeFocused();
  await page.keyboard.press("e");
  await expect(page.locator(`[data-failed-step="${spanId("find")}"], [data-tool-span-id="${spanId("find")}"] > button`)).toBeFocused();
});

test("E moves on from a failed streamed answer, and an open fold stays open when a slow call arrives late", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, [
    { id: "root", name: "research-agent", kind: "agent", at: 0, ms: 4000 },
    { id: "ask", parent: "root", name: "chat", kind: "model", at: 10, ms: 40, messages: [textMessage("user", "Read it")], output: "Partial", error: "Rate limited", attributes: { "gen_ai.request.stream": "true" } },
    ...[1, 2, 3, 4].map(index => search(index, index === 4 ? { error: "Offline" } : {})),
  ]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const fold = page.locator('[data-folded-calls="search_docs"]');
  await expect(fold).toBeVisible();
  await page.keyboard.press("e");
  await page.keyboard.press("e");
  await expect(pill(page, "s4").getByRole("button")).toBeFocused();
  await fold.getByRole("button", { name: /Show all 4 calls$/ }).click();
  await sendRun(runPhantom.url, RUN, MINUTE, [search(0, { at: 60, ms: 3000 })]);
  await expect(page.locator("[data-tool-span-id]")).toHaveCount(5);
  await expect(fold.getByRole("button", { name: /Fold$/ })).toBeFocused();
});

test("E goes on from a retry that worked, and after a header button was used", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, [...conversation([0, 1, 2], [0]), { id: "ok", parent: "root", name: "read_file", kind: "tool", at: 300 }, { id: "bad1", parent: "root", name: "write_file", kind: "tool", at: 350, error: "Denied" },
    { id: "ok2", parent: "root", name: "read_file", kind: "tool", at: 400 }, { id: "bad2", parent: "root", name: "send_mail", kind: "tool", at: 450, error: "Offline" }]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  await pill(page, "ok2").getByRole("button").click();
  await page.keyboard.press("e");
  await expect(pill(page, "bad2").getByRole("button")).toBeFocused();
  await pill(page, "ok").getByRole("button").click();
  await page.keyboard.press("e");
  await expect(pill(page, "bad1").getByRole("button")).toBeFocused();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeFocused();
  await page.keyboard.press("e");
  await expect(pill(page, "bad2").getByRole("button")).toBeFocused();
});

test("E goes into the sub-agent card that has focus, open or closed", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await sendRun(runPhantom.url, RUN, MINUTE, [
    ...conversation([0], [0]),
    { id: "helper", parent: "root", name: "policy-helper", kind: "agent", at: 500, ms: 400 },
    { id: "hmodel", parent: "helper", name: "chat", kind: "model", at: 510, messages: [textMessage("user", "Check the clause")], output: "Checking." },
    { id: "hfail", parent: "helper", name: "read_clause", kind: "tool", at: 560, error: "Clause not found" },
    { id: "mail", parent: "root", name: "send_mail", kind: "tool", at: 1000, error: "Offline" },
  ]);
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const card = page.locator(`[data-sub-agent="${spanId("helper")}"]`).getByRole("button").first();
  await card.focus();
  await page.keyboard.press("e");
  await expect(pill(page, "hfail").getByRole("button")).toBeFocused();
  await card.focus();
  await page.keyboard.press("e");
  await expect(pill(page, "hfail").getByRole("button")).toBeFocused();
  await page.keyboard.press("e");
  await expect(pill(page, "mail").getByRole("button")).toBeFocused();
});

test("an open fold stays open and focused when the items above it change", async ({ page, runPhantom }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sentAt = Date.now();
  await sendRun(runPhantom.url, RUN, 3000, [1, 2, 3, 4].map(index => search(index)));
  await page.goto(`${runPhantom.url}/runs/${RUN}`);
  const fold = page.locator('[data-folded-calls="search_docs"]');
  await fold.getByRole("button", { name: /Show all 4 calls$/ }).click();
  // The run began at one moment. Counted from now again, the new message would land between the searches.
  await sendRun(runPhantom.url, RUN, 3000 + Date.now() - sentAt, conversation([]));
  await expect(page.getByText("I will search the policy.")).toBeVisible();
  await expect(page.locator("[data-tool-span-id]")).toHaveCount(4);
  await expect(fold.getByRole("button", { name: /Fold$/ })).toBeFocused();
});
