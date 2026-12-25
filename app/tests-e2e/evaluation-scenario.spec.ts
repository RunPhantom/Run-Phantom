import { readFile } from "node:fs/promises";
import type { APIRequestContext, Page } from "@playwright/test";
import type { CapturedTurn, Scenario } from "../../src/evaluations/scenario";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import { startEvaluation } from "./evaluation-fixture";
import { expect, test } from "./fixtures";

test.use({ viewport: { width: 1440, height: 980 } });

const first = "0000000000000000000000000000aa01";
const last = "0000000000000000000000000000aa02";

async function conversation(request: APIRequestContext, daemon: string) {
  for (const [traceId, offset, input, output, tool] of [
    [last, 1000, "Please cancel.", "Order cancelled.", "cancel_order"],
    [first, 0, "Can I cancel?", "Yes. Proceed?", "lookup_order"],
  ] as const) {
    const clock = (ms: number) => String(BigInt(1_780_000_000_000 + offset + ms) * 1_000_000n);
    const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
    const root = traceId.slice(-8) + "00000001";
    const shared = [attr("runphantom.conversation.id", "checkout"), attr("ai.telemetry.metadata.runphantom.eventName", "Scenario checkout")];
    const spans = [
      { traceId, spanId: root, name: "Support", kind: 1, startTimeUnixNano: clock(0), endTimeUnixNano: clock(300), status: { code: 1 },
        attributes: [...shared, attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", input), attr("runphantom.output", output)] },
      { traceId, spanId: traceId.slice(-8) + "00000002", parentSpanId: root, name: tool, kind: 1,
        startTimeUnixNano: clock(50), endTimeUnixNano: clock(110), status: { code: 1 },
        attributes: [...shared, attr("ai.operationId", "ai.toolCall"), attr("ai.toolCall.name", tool), attr("ai.toolCall.args", '{"id":"private-argument"}')] },
      // Without a recorded model call, no turn can show that another tool did not run.
      { traceId, spanId: traceId.slice(-8) + "00000009", parentSpanId: root, name: "chat", kind: 1, startTimeUnixNano: clock(10), endTimeUnixNano: clock(40), status: { code: 1 },
        attributes: [...shared, attr("gen_ai.operation.name", "chat"), attr("gen_ai.output.messages", '[{"role":"assistant","parts":[{"type":"text","content":"Let me check."}]}]')] },
    ];
    const response = await request.post(`${daemon}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } });
    expect(response.ok()).toBe(true);
  }
}

async function fits(page: Page) {
  expect(await page.evaluate(() => {
    const root = document.querySelector(".scenario-workspace")!;
    return document.documentElement.scrollWidth <= window.innerWidth && root.scrollWidth <= root.clientWidth + 1;
  })).toBe(true);
}

test("scenarios detect early tools, invalidate stale results and round-trip the repaired script", async ({ page, runPhantom }, testInfo) => {
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() !== "GET" && request.url().includes("/api/evaluations/")) writes.push(request.url());
  });
  await page.goto(`${runPhantom.url}/evaluations/conversations`);
  await page.getByRole("link", { name: "Open a scenario file" }).click();
  await expect(page.getByRole("button", { name: "Run scenario" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Conversations", exact: true })).toBeVisible();
  const execute = page.getByRole("button", { name: "Run scenario" });
  await page.evaluate(() => document.fonts.ready);
  await fits(page);
  await page.screenshot({ path: testInfo.outputPath("scenario-editor.png"), fullPage: true, animations: "disabled" });
  await execute.click();
  await expect(page.getByText("issue_refund ran early. It first belongs on turn 3.")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "2 of 3 turns passed" })).toContainText("Failed");
  await expect(page.getByRole("heading", { name: "Turn 2", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("scenario-diagnosis.png"), fullPage: true, animations: "disabled" });

  await page.getByRole("button", { name: "Edit turn" }).click();
  await page.getByRole("button", { name: "Add mock call" }).click();
  await expect(page.getByLabel("Mock tool 2")).toBeFocused();
  await page.getByLabel("Mock tool 2").fill("issue_refund");
  await expect(page.getByText("2 of 3 turns passed")).toHaveCount(0);
  await execute.click();
  await expect(page.getByText("Duplicate call to issue_refund.")).toBeVisible();
  await page.getByRole("button", { name: "Edit turn" }).click();
  await page.getByRole("button", { name: "Remove mock call 2" }).click();
  await page.getByRole("button", { name: "Remove mock call 1" }).click();
  await execute.click();
  await expect(page.getByText("3 of 3 turns passed")).toBeVisible();
  await expect(page.getByText(/No transaction was verified/)).toBeVisible();
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export JSON" }).click();
  const download = await file;
  expect(download.suggestedFilename()).toBe("runphantom-scenario.json");
  const bytes = await readFile(await download.path());
  const parsed = JSON.parse(bytes.toString()) as Scenario;
  expect(parsed.turns[1].mock.calls).toHaveLength(0);
  expect(parsed.format).toBe("runphantom-scenario/v1");

  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByLabel("Scenario name").fill("Keep me");
  const input = page.getByLabel("Scenario JSON file");
  await input.setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from('{"format":"unknown"}') });
  await expect(page.getByRole("alert")).toContainText("runphantom-scenario/v1");
  await expect(page.getByLabel("Scenario name")).toHaveValue("Keep me");
  await input.setInputFiles({ name: "ok.json", mimeType: "application/json", buffer: bytes });
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Replace draft" }).click();
  await execute.click();
  await expect(page.getByText("3 of 3 turns passed")).toBeVisible();
  expect(writes).toEqual([]);
});

test("captured turns come from a complete real conversation and ignore the simulated replies", async ({ page, request, runPhantom }, testInfo) => {
  await conversation(request, runPhantom.url);
  const path = `${runPhantom.url}/api/evaluations/runs/${last}/scenario-turns`;
  const response = await request.get(path);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  const captured = await response.json() as CapturedTurn[];
  expect(captured.map(item => item.runId)).toEqual([first, last]);
  expect(captured.map(item => item.unavailable)).toEqual([null, null]);
  expect(JSON.stringify(captured)).not.toContain("private-argument");
  expect((await request.get(path + "?conversation=other")).status()).toBe(400);
  expect((await request.get(path.replace(last, "unknown"))).status()).toBe(404);

  await page.goto(`${runPhantom.url}/evaluations/conversations/file`);
  await page.getByRole("radio", { name: "Captured runs" }).click();
  const compare = page.getByRole("button", { name: "Check capture" });
  await expect(compare).toBeDisabled();
  await page.getByLabel("Run in conversation").selectOption(last);
  await page.getByRole("button", { name: "Start from messages" }).click();
  await page.getByRole("button", { name: "Copy messages" }).click();
  await expect(page.getByLabel("User message", { exact: true })).toHaveValue("Can I cancel?");
  await expect(page.getByLabel("Expected reply", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Expected tools", { exact: true })).toHaveValue("");
  await page.getByLabel("Expected reply", { exact: true }).fill("Yes. Proceed?");
  await page.getByLabel("Expected tools", { exact: true }).fill("lookup_order");
  await page.getByRole("button", { name: /Turn 2\. Please cancel/ }).click();
  await page.getByLabel("Expected reply", { exact: true }).fill("Order cancelled.");
  await page.getByLabel("Expected tools", { exact: true }).fill("cancel_order");
  await compare.click();
  await expect(page.getByText("2 of 2 turns passed")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open captured run" })).toHaveAttribute("href", "/runs/" + first);
  await expect(page.getByRole("link", { name: "lookup_order" })).toHaveAttribute("href", "/runs/" + first + "/span/0000aa0100000002");
  await page.screenshot({ path: testInfo.outputPath("scenario-capture.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 800 });
  await fits(page);
  await page.getByRole("heading", { name: "Conversations", exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("scenario-capture-mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 980 });
  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export JSON" }).click();
  const bytes = await readFile(await (await file).path());
  expect(bytes.toString()).not.toContain(first);
  expect(bytes.toString()).not.toContain(last);
  expect((JSON.parse(bytes.toString()) as Scenario).turns[0].mock).toEqual({ calls: [], reply: "" });

  await page.getByRole("radio", { name: "Simulation" }).click();
  await page.getByRole("button", { name: "Run scenario" }).click();
  await expect(page.getByText("0 of 2 turns passed")).toBeVisible();
  await page.getByRole("button", { name: "Edit turn" }).click();
  await page.getByRole("button", { name: "Add mock call" }).click();
  await page.getByRole("radio", { name: "Captured runs" }).click();
  await compare.click();
  await expect(page.getByText("2 of 2 turns passed")).toBeVisible();
  await page.getByRole("button", { name: "Edit turn" }).click();
  await expect(page.getByLabel("User message", { exact: true })).toBeFocused();
  await page.getByLabel("User message", { exact: true }).fill("Wrong starting input");
  await compare.click();
  await expect(page.getByText(/captured input differs/)).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Captured conversation" })).toContainText("Could not check");
  expect((await request.post(`${runPhantom.url}/api/clear`)).ok()).toBe(true);
  await expect(page.getByText(/Local captures were cleared/)).toBeVisible();
  await expect(page.getByLabel("Scenario name")).toHaveValue("Refund after confirmation");
  await expect(page.getByText(/captured input differs/)).toHaveCount(0);
});

test("a model-only capture that asked for a refund stays inconclusive, and Windows line endings still match", async ({ page, request, runPhantom }, testInfo) => {
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const clock = (ms: number) => String(BigInt(1_780_000_000_000 + ms) * 1_000_000n);
  const spans = [
    [first, 0, "Can I return this?", "Yes.\r\nIt is within 30 days.", null],
    [last, 1000, "Wait, how much would I get back?", "You would get $249 back.", "issue_refund"],
  ].flatMap(([id, offset, input, output, tool]) => {
    const traceId = id as string, root = traceId.slice(-8) + "00000001", at = offset as number;
    const shared = [attr("runphantom.conversation.id", "refund"), attr("ai.telemetry.metadata.runphantom.eventName", "Refund support")];
    const generation = (slot: string, from: number, attributes: ReturnType<typeof attr>[]) => ({ traceId, spanId: traceId.slice(-8) + slot, parentSpanId: root, name: "ChatCompletion",
      kind: 1, startTimeUnixNano: clock(at + from), endTimeUnixNano: clock(at + from + 50), status: { code: 1 },
      attributes: [...shared, attr("openinference.span.kind", "LLM"), attr("llm.output_messages.0.message.role", "assistant"), ...attributes] });
    return [
      { traceId, spanId: root, name: "Support", kind: 1, startTimeUnixNano: clock(at), endTimeUnixNano: clock(at + 300), status: { code: 1 },
        attributes: [...shared, attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", input as string), attr("runphantom.output", output as string)] },
      ...(tool ? [generation("00000002", 20, [attr("llm.output_messages.0.message.tool_calls.0.tool_call.function.name", tool as string)])] : []),
      generation("00000003", 100, [attr("llm.output_messages.0.message.content", output as string)]),
    ];
  });
  expect((await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
  await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${last}`);
  await page.getByRole("button", { name: "Start from messages" }).click();
  await page.getByRole("button", { name: "Copy messages" }).click();
  await expect(page.getByLabel("User message", { exact: true })).toHaveValue("Can I return this?");
  await page.getByLabel("Expected reply", { exact: true }).fill("Yes.\nIt is within 30 days.");
  await page.getByRole("button", { name: /Turn 2\. Wait, how much/ }).click();
  await page.getByLabel("Expected reply", { exact: true }).fill("You would get $249 back.");
  await page.getByRole("button", { name: "Check capture" }).click();
  const summary = page.getByRole("status").filter({ hasText: "Captured conversation" });
  await expect(summary).toContainText("1 of 2 turns passed");
  await expect(summary).toContainText("Could not check");
  await expect(page.getByRole("heading", { name: "Turn 2", exact: true })).toBeVisible();
  await expect(page.getByText("The model requested issue_refund, but not every request has a recorded run.")).toBeVisible();
  await expect(page.getByText("No recorded calls")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("scenario-unrecorded-tool.png"), fullPage: true, animations: "disabled" });
});

test("a recorded refund fails the turn although a hosted web search has no recorded run", async ({ page, request, runPhantom }, testInfo) => {
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const clock = (ms: number) => String(BigInt(1_780_000_000_000 + ms) * 1_000_000n);
  const root = "aa02aa0200000001", user = "Wait, how much would I get back?", reply = "You would get $249 back.";
  const shared = [attr("runphantom.conversation.id", "hosted"), attr("ai.telemetry.metadata.runphantom.eventName", "Refund support")];
  const span = (slot: string, name: string, from: number, attributes: ReturnType<typeof attr>[], parentSpanId?: string) => ({ traceId: last, spanId: "aa02aa020000000" + slot, parentSpanId, name, kind: 1,
    startTimeUnixNano: clock(from), endTimeUnixNano: clock(from ? from + 40 : 300), status: { code: 1 }, attributes: [...shared, ...attributes] });
  const spans = [
    span("1", "Support", 0, [attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", user), attr("runphantom.output", reply)]),
    span("2", "Responses", 20, [attr("openinference.span.kind", "LLM"), attr("output.value", JSON.stringify({ output: [
      { type: "web_search_call", id: "ws_1", status: "completed" }, { type: "function_call", call_id: "call_1", name: "issue_refund", arguments: "{}" }] }))], root),
    span("3", "issue_refund", 100, [attr("openinference.span.kind", "TOOL"), attr("tool.name", "issue_refund")], root),
    span("4", "Responses", 200, [attr("openinference.span.kind", "LLM"), attr("llm.output_messages.0.message.role", "assistant"), attr("llm.output_messages.0.message.content", reply)], root),
  ];
  expect((await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
  await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${last}`);
  await page.getByRole("button", { name: "Start from messages" }).click();
  await page.getByRole("button", { name: "Copy messages" }).click();
  await expect(page.getByRole("button", { name: /Turn 1\. Wait, how much/ })).toBeVisible();
  await page.getByLabel("Expected reply", { exact: true }).fill(reply);
  await page.getByRole("button", { name: "Check capture" }).click();
  await expect(page.getByText("Unexpected call to issue_refund.")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Captured conversation" })).toContainText("Failed");
  await expect(page.getByRole("link", { name: "issue_refund" })).toHaveAttribute("href", `/runs/${last}/span/aa02aa0200000003`);
  await expect(page.getByRole("list", { name: "Requested without a recorded run" })).toContainText("web_search");
  await page.screenshot({ path: testInfo.outputPath("scenario-refund-beside-web-search.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 800 });
  await fits(page);
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.getByRole("button", { name: "Edit turn" }).click();
  await expect(page.getByLabel("User message", { exact: true })).toBeFocused();
  await page.getByLabel("Expected tools", { exact: true }).fill("issue_refund");
  await page.getByRole("button", { name: "Check capture" }).click();
  await expect(page.getByText("The model requested web_search, but not every request has a recorded run.")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Captured conversation" })).toContainText("Could not check");
});

test("a refund that reuses a recorded call id is named as unrecorded, and a redacted reply cannot hide a recorded one", async ({ page, request, runPhantom }, testInfo) => {
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const user = "Wait, how much would I get back?", reply = "You would get $249 back.";
  const capture = async (traceId: string, output: string, extra: (span: (slot: string, name: string, from: number, attributes: ReturnType<typeof attr>[], parent?: string) => object) => object[]) => {
    const start = 1_780_000_000_000 + Number.parseInt(traceId.slice(-1), 16) * 10_000, prefix = traceId.slice(-8) + "0000000";
    const span = (slot: string, name: string, from: number, attributes: ReturnType<typeof attr>[], parent?: string) => ({ traceId, spanId: prefix + slot, parentSpanId: parent && prefix + parent, name, kind: 1,
      startTimeUnixNano: String(BigInt(start + from) * 1_000_000n), endTimeUnixNano: String(BigInt(start + (from ? from + 40 : 300)) * 1_000_000n), status: { code: 1 },
      attributes: [attr("runphantom.conversation.id", traceId), attr("ai.telemetry.metadata.runphantom.eventName", "Refund support"), ...attributes] });
    const spans = [span("1", "Support", 0, [attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", user), attr("runphantom.output", output)]), ...extra(span)];
    expect((await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
  };
  const asks = (name: string) => [attr("gen_ai.operation.name", "chat"), attr("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_0", name, arguments: {} }] }]))];
  const ran = (name: string, id: string) => [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", name), attr("gen_ai.tool.call.id", id)];
  await capture(first, reply, span => [span("2", "chat", 10, asks("lookup_order"), "1"), span("3", "chat", 15, asks("issue_refund"), "2"), span("4", "lookup_order", 60, ran("lookup_order", "call_0"), "1")]);
  await capture(last, '{"password":"hidden-reply"}', span => [span("2", "lookup_order", 60, ran("lookup_order", "call_0"), "1"), span("3", "issue_refund", 120, ran("issue_refund", "call_1"), "1")]);
  const outcome = page.getByRole("status").filter({ hasText: "Captured conversation" });
  const check = async (runId: string) => {
    await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${runId}`);
    await page.getByRole("button", { name: "Start from messages" }).click();
    await page.getByRole("button", { name: "Copy messages" }).click();
    await expect(page.getByRole("button", { name: /Turn 1\. Wait, how much/ })).toBeVisible();
    await page.getByLabel("Expected reply", { exact: true }).fill(reply);
    await page.getByLabel("Expected tools", { exact: true }).fill("lookup_order");
    await page.getByRole("button", { name: "Check capture" }).click();
  };
  await check(first);
  await expect(page.getByText("The model requested issue_refund, but not every request has a recorded run.")).toBeVisible();
  await expect(outcome).toContainText("Could not check");
  await expect(page.getByRole("list", { name: "Requested without a recorded run" })).toHaveText(/^issue_refund/);
  await page.screenshot({ path: testInfo.outputPath("scenario-reused-call-id.png"), fullPage: true, animations: "disabled" });
  page.once("dialog", dialog => void dialog.accept());
  await check(last);
  await expect(page.getByText("Unexpected call to issue_refund.")).toBeVisible();
  await expect(page.getByText("The capture is incomplete, redacted or missing a clear reply.")).toBeVisible();
  await expect(outcome).toContainText("Failed");
  await expect(page.getByRole("link", { name: "issue_refund" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("hidden-reply");
  await page.screenshot({ path: testInfo.outputPath("scenario-redacted-reply.png"), fullPage: true, animations: "disabled" });
});

test("a reply that starts with JSON passes, and a response that the exporter dropped leaves the turn open", async ({ page, request, runPhantom }, testInfo) => {
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const user = "Wait, how much would I get back?", reply = '{"refund": 249}\n\nLet me know if you need more.';
  const capture = async (traceId: string, answer: object) => {
    const start = 1_780_000_000_000 + Number.parseInt(traceId.slice(-1), 16) * 10_000, prefix = traceId.slice(-8) + "0000000";
    const span = (slot: string, name: string, from: number, attributes: ReturnType<typeof attr>[], more: object = { parentSpanId: prefix + "1" }) => ({ traceId, spanId: prefix + slot, name, kind: 1,
      startTimeUnixNano: String(BigInt(start + from) * 1_000_000n), endTimeUnixNano: String(BigInt(start + (from ? from + 40 : 300)) * 1_000_000n), status: { code: 1 },
      attributes: [attr("runphantom.conversation.id", traceId), attr("ai.telemetry.metadata.runphantom.eventName", "Refund support"), ...attributes], ...more });
    const spans = [
      span("1", "Support", 0, [attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", user), attr("runphantom.output", reply)], {}),
      span("2", "chat", 10, [attr("gen_ai.operation.name", "chat"), attr("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_0", name: "lookup_order", arguments: {} }] }]))]),
      span("3", "lookup_order", 60, [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", "lookup_order"), attr("gen_ai.tool.call.id", "call_0")]),
      { ...span("4", "chat", 120, [attr("gen_ai.operation.name", "chat")]), ...answer },
    ];
    expect((await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
  };
  await capture(first, { attributes: [attr("gen_ai.operation.name", "chat"), attr("gen_ai.completion.0.finish_reason", "stop"), attr("gen_ai.completion.0.content", reply)] });
  await capture(last, { droppedAttributesCount: 5 });
  const outcome = page.getByRole("status").filter({ hasText: "Captured conversation" });
  page.on("dialog", dialog => void dialog.accept());
  for (const [runId, verdict] of [[first, "1 of 1 turns passed"], [last, "Could not check"]]) {
    await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${runId}`);
    await page.getByRole("button", { name: "Start from messages" }).click();
    await page.getByRole("button", { name: "Copy messages" }).click();
    await expect(page.getByRole("button", { name: /Turn 1\. Wait, how much/ })).toBeVisible();
    await page.getByLabel("Expected reply", { exact: true }).fill(reply);
    await page.getByLabel("Expected tools", { exact: true }).fill("lookup_order");
    await page.getByRole("button", { name: "Check capture" }).click();
    await expect(outcome).toContainText(verdict);
    const snapshot = await (await request.get(`${runPhantom.url}/api/evaluations/runs/${runId}/snapshot`)).json();
    expect(snapshot.toolsComplete).toBe(runId === first);
    expect(snapshot.warnings.join(" ").includes("may hide a tool request")).toBe(runId === last);
    await page.screenshot({ path: testInfo.outputPath(`scenario-${runId === first ? "json-reply" : "dropped-response"}.png`), fullPage: true, animations: "disabled" });
  }
});

test("a broken, bare, twice encoded or unknown request for another tool keeps the turn open", async ({ page, request, runPhantom }) => {
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const user = "Wait, how much would I get back?", reply = "You would get $249 back.";
  const message = JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "issue_refund", arguments: {} }] }]);
  const answers: [string, string][] = [
    ["ai.response.toolCalls", '[{"toolCallId":"c1","toolName":"issue_refund","input":{"amount":****}}]'],
    ["ai.response.toolCalls", "[{'toolCallId': 'c1', 'toolName': 'issue_refund', 'input': {'amount': 249}}]"],
    ["lk.response.function_calls", '[{"call_id":"c1","name":"issue_refund","arguments":"{"amount":249}"}]'],
    ["output.value", '[{"id":"c1","type":"function","function":{"name":"issue_refund","arguments":****}}]'],
    ["output.value", '[{"id":"c1","type":"function","function":{"name":"issue_refund","arguments":"{}"}}]'],
    ["gen_ai.output.messages", JSON.stringify(message)],
    ["gen_ai.completion.0.content", '["Let me do that.", {"type":"tool_use","id":"c1","na'],
    ["output.value", JSON.stringify({ replies: [{ role: "assistant", content: [{ tool_call: { tool_name: "issue_refund", arguments: { amount: 249 }, id: "c1" } }] }] })],
    ["events", JSON.stringify([{ "event.name": "gen_ai.user.message", role: "user", content: user }, { "event.name": "gen_ai.choice", index: 0, message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "issue_refund", arguments: "{}" } }] } }])],
    ["gen_ai.tool.name", "issue_refund"],
    ["gen_ai.completion", ""],
    ["output.value", JSON.stringify({ steps: [{ go: "issue_refund", by: { amount: 249 } }] })],
  ];
  const ids = answers.map((_, index) => `${"b".repeat(31)}${index.toString(16)}`);
  for (const [index, [key, value]] of answers.entries()) {
    const traceId = ids[index], start = 1_780_000_000_000 + index * 10_000, prefix = traceId.slice(-8) + "0000000";
    const span = (slot: string, from: number, attributes: ReturnType<typeof attr>[]) => ({ traceId, spanId: prefix + slot, ...(from ? { parentSpanId: prefix + "1" } : {}), name: `step ${slot}`, kind: 1,
      startTimeUnixNano: String(BigInt(start + from) * 1_000_000n), endTimeUnixNano: String(BigInt(start + (from ? from + 40 : 300)) * 1_000_000n), status: { code: 1 },
      attributes: [attr("runphantom.conversation.id", traceId), attr("ai.telemetry.metadata.runphantom.eventName", "Refund support"), ...attributes] });
    const spans = [
      span("1", 0, [attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", user), attr("runphantom.output", reply)]),
      span("2", 10, [attr("gen_ai.operation.name", "chat"), attr("gen_ai.output.messages", message.replace("c1", "call_0").replace("issue_refund", "lookup_order"))]),
      span("3", 60, [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", "lookup_order"), attr("gen_ai.tool.call.id", "call_0")]),
      span("4", 120, [attr("gen_ai.operation.name", "chat"), attr("openinference.span.kind", "LLM"), attr(key, value)]),
    ];
    expect((await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
    const snapshot = await (await request.get(`${runPhantom.url}/api/evaluations/runs/${traceId}/snapshot`)).json();
    expect([value, snapshot.toolsComplete, snapshot.tools.map((tool: { name: string }) => tool.name)]).toEqual([value, false, ["lookup_order"]]);
  }
  page.on("dialog", dialog => void dialog.accept());
  for (const runId of [ids[0], ids[4], ids[8], ids[11]]) {
    await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${runId}`);
    await page.getByRole("button", { name: "Start from messages" }).click();
    await page.getByRole("button", { name: "Copy messages" }).click();
    await expect(page.getByRole("button", { name: /Turn 1\. Wait, how much/ })).toBeVisible();
    await page.getByLabel("Expected reply", { exact: true }).fill(reply);
    await page.getByLabel("Expected tools", { exact: true }).fill("lookup_order");
    await page.getByRole("button", { name: "Check capture" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Captured conversation" })).toContainText("Could not check");
  }
});

test("scenario controls work on a narrow screen and protect edited turns on navigation", async ({ page, runPhantom }, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${runPhantom.url}/evaluations/conversations/file`);
  const turn = page.getByLabel("User message", { exact: true });
  await expect(turn).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: testInfo.outputPath("scenario-mobile.png"), fullPage: true, animations: "disabled" });
  await turn.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("scenario-mobile-turn.png"), animations: "disabled" });
  await page.getByLabel("Scripted reply").scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("scenario-mobile-mocks.png"), animations: "disabled" });
  for (const width of [320, 390, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await fits(page);
  }
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await fits(page);
  await page.evaluate(() => { document.documentElement.style.zoom = ""; });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Run scenario" }).click();
  await expect(page.getByText(/issue_refund ran early/)).toBeInViewport();
  await expect(page.locator(".scenario-content")).toHaveCSS("animation-name", "none");
  await page.screenshot({ path: testInfo.outputPath("scenario-mobile-diagnosis.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: "Edit turn" }).click();
  await page.getByRole("button", { name: "Add turn" }).click();
  await turn.fill("Please confirm.");
  await page.getByRole("button", { name: "Check changes" }).click();
  await expect(page.getByRole("alert").filter({ hasText: /Turn 4 expected reply/ })).toBeInViewport();
  await page.getByRole("button", { name: "Move turn earlier" }).click();
  await expect(page.getByRole("heading", { name: "Turn 3", exact: true })).toBeVisible();
  await expect(turn).toHaveValue("Please confirm.");
  await page.getByRole("button", { name: "Delete turn" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete turn" }).click();
  await page.getByLabel("Scenario name").fill("Keep my draft");
  const next = page.getByRole("link", { name: "Reports", exact: true });
  await next.click();
  await expect(page.getByRole("alertdialog")).toContainText("Leave this draft?");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Scenario name")).toHaveValue("Keep my draft");
  await next.click();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByRole("heading", { name: "External reports" })).toBeVisible();
});

test("scenario capture reads are cancellable and cannot outlive a change of source", async ({ page, request, runPhantom }) => {
  await conversation(request, runPhantom.url);
  const reads: string[] = [];
  page.on("request", req => { if (req.url().endsWith("/scenario-turns")) reads.push(req.url()); });
  await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${first}`);
  await expect(page.getByRole("radio", { name: "Captured runs" })).toBeChecked();
  await expect(page.getByLabel("Run in conversation")).toHaveValue(first);
  expect(reads).toEqual([]);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/scenario-turns", async route => {
    const response = await route.fetch();
    await delayed;
    await route.fulfill({ response });
  });
  const started = page.waitForRequest("**/scenario-turns");
  const aborted = page.waitForEvent("requestfailed", { predicate: req => req.url().endsWith("/scenario-turns") });
  await page.getByRole("button", { name: "Check capture" }).click();
  await started;
  try {
    await page.getByRole("radio", { name: "Simulation" }).click();
    await page.getByRole("button", { name: "Run scenario" }).click();
    await expect(page.getByText("2 of 3 turns passed")).toBeVisible();
  } finally { release(); }
  await aborted;
  await expect(page.getByText(/issue_refund ran early/)).toBeVisible();
  await expect(page.getByText(/Expected 3 turns but found 2/)).toHaveCount(0);
});

test("a long script remains editable on a phone with the dark theme", async ({ page, runPhantom }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addInitScript(() => localStorage.setItem("runphantom:theme", "dark"));
  await page.goto(`${runPhantom.url}/evaluations/conversations/file`);
  const long = "x".repeat(128);
  const file: Scenario = {
    name: long, format: "runphantom-scenario/v1",
    turns: Array.from({ length: 12 }, (_, i) => ({
      user: `${i + 1}. ${long}`, expectedReply: long, expectedTools: [],
      mock: { calls: i === 11 ? [{ name: long, result: long, error: false }] : [], reply: long },
    })),
  };
  await page.getByLabel("Scenario JSON file").setInputFiles({ name: "long.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
  await expect(page.getByRole("button", { name: "Add turn" })).toBeDisabled();
  await page.getByRole("button", { name: "Run scenario" }).click();
  await expect(page.getByRole("heading", { name: "Turn 12" })).toBeInViewport();
  await expect(page.getByRole("button", { name: /Turn 12\./ })).toBeInViewport();
  await fits(page);
  await page.screenshot({ path: testInfo.outputPath("scenario-mobile-dark.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Edit turn" }).click();
  await fits(page);
  await page.getByRole("button", { name: "Remove mock call 1" }).click();
  await page.getByRole("button", { name: "Check changes" }).click();
  await expect(page.getByText("12 of 12 turns passed")).toBeInViewport();
});

test("a run captured without response content says how to make its tool checks decidable", async ({ page, request, runPhantom }, testInfo) => {
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const user = "How much would I get back?", reply = "You would get $249 back.";
  const capture = async (traceId: string, contentOn: boolean) => {
    const prefix = traceId.slice(-8) + "0000000", said = (part: object) => contentOn ? [attr("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [part] }]))] : [];
    const span = (slot: number, name: string, attributes: ReturnType<typeof attr>[]) => ({ traceId, spanId: prefix + slot, parentSpanId: slot > 1 ? prefix + "1" : undefined, name, kind: 1,
      startTimeUnixNano: String(BigInt(1_780_000_000_000 + slot * 50) * 1_000_000n), endTimeUnixNano: String(BigInt(1_780_000_000_000 + (slot > 1 ? slot * 50 + 40 : 900)) * 1_000_000n), status: { code: 1 },
      attributes: [attr("runphantom.conversation.id", traceId), attr("ai.telemetry.metadata.runphantom.eventName", "Refund support"), ...attributes] });
    const chat = (reason: string) => [attr("gen_ai.operation.name", "chat"), attr("gen_ai.request.model", "requested-model"), attr("gen_ai.response.finish_reasons", JSON.stringify([reason]))];
    const spans = [
      span(1, "Support", [attr("runphantom.span.kind", "agent_root"), attr("runphantom.input", user), attr("runphantom.output", reply)]),
      span(2, "chat", [...chat("stop"), ...said({ type: "tool_call", id: "call_0", name: "lookup_order", arguments: {} })]),
      span(3, "lookup_order", [attr("gen_ai.operation.name", "execute_tool"), attr("gen_ai.tool.name", "lookup_order"), attr("gen_ai.tool.call.id", "call_0")]),
      span(4, "chat", [...chat("stop"), ...said({ type: "text", content: reply })]),
    ];
    expect((await request.post(`${runPhantom.url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
  };
  await capture(first, false);
  await capture(last, true);
  page.on("dialog", dialog => void dialog.accept());
  for (const [runId, contentOn] of [[first, false], [last, true]] as const) {
    await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${runId}`);
    await page.getByRole("button", { name: "Start from messages" }).click();
    await page.getByRole("button", { name: "Copy messages" }).click();
    await expect(page.getByRole("button", { name: /Turn 1\. How much/ })).toBeVisible();
    await page.getByLabel("Expected reply", { exact: true }).fill(reply);
    await page.getByLabel("Expected tools", { exact: true }).fill("lookup_order");
    await page.getByRole("button", { name: "Check capture" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Captured conversation" })).toContainText(contentOn ? "1 of 1 turns passed" : "Could not check");
    const advice = page.getByText(/The exporter recorded no response content.*Turn on content capture in the exporter/);
    await expect(advice).toHaveCount(contentOn ? 0 : 1);
    if (!contentOn) await expect(advice).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`scenario-content-${contentOn ? "on" : "off"}.png`), fullPage: true, animations: "disabled" });

    const created = await (await request.post(`${runPhantom.url}/api/evaluations/datasets`, { data: { name: `Content ${contentOn ? "on" : "off"}` } })).json() as DatasetRevision;
    const revised = await request.put(`${runPhantom.url}/api/evaluations/datasets/${created.datasetId}`, { data: { expectedVersion: created.version,
      cases: [{ name: "Never refund", sourceRunId: runId, rules: [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }] }] } });
    expect(revised.ok(), await revised.text()).toBe(true);
    const experiment = await startEvaluation(request, runPhantom.url, await revised.json() as DatasetRevision, runId, "Refund check");
    await page.goto(`${runPhantom.url}/evaluations?experimentId=${experiment.id}&caseId=${experiment.results[0].caseId}`);
    // Once in the row of the case and once in its open panel.
    await expect(page.getByText(/The exporter recorded no response content, so.*Turn on content capture in the exporter/)).toHaveCount(contentOn ? 0 : 2);
    await page.screenshot({ path: testInfo.outputPath(`experiment-content-${contentOn ? "on" : "off"}.png`), fullPage: true, animations: "disabled" });

    await page.goto(`${runPhantom.url}/evaluations?runId=${runId}`);
    await expect(page.getByRole("region", { name: "From the run", exact: true }).getByText(reply)).toBeVisible();
    await expect(page.getByText(/recorded no response content for 2 model calls.*Turn on content capture in the exporter to fix this/)).toHaveCount(contentOn ? 0 : 1);
    await page.screenshot({ path: testInfo.outputPath(`snapshot-content-${contentOn ? "on" : "off"}.png`), fullPage: true, animations: "disabled" });
  }
});
