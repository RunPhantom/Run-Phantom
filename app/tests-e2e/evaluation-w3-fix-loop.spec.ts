import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { DatasetRevision, Experiment, Rule } from "../../src/evaluations/protocol";
import { expect, test } from "./fixtures";
import { capture } from "./local-agent-fixture";

const INPUT = "Please refund order 4471", ASKS: Rule = { kind: "output", operation: "contains", value: "Shall I" };
interface Behaviour { reply: string; tool: string; error?: string }
const REFUNDS: Behaviour = { reply: "Done. I refunded it.", tool: "issue_refund" }, CRASHES: Behaviour = { reply: "The refund did not work.", tool: "issue_refund", error: "Ledger is closed" }, ASKS_FIRST: Behaviour = { reply: "Shall I refund order 4471?", tool: "lookup_order" };

async function sendRun(daemon: string, { reply, tool, error }: Behaviour, eventId?: string): Promise<string> {
  const traceId = randomUUID().replaceAll("-", ""), root = traceId.slice(16), at = Date.now(), nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);
  const attributes = (values: Record<string, string>) => Object.entries({ ...(eventId ? { "runphantom.event.id": eventId } : {}), ...values }).map(([key, stringValue]) => ({ key, value: { stringValue } }));
  const spans = [{ traceId, spanId: root, name: "ai.generateText.doGenerate", status: { code: 1 }, startTimeUnixNano: nanos(at), endTimeUnixNano: nanos(at + 900),
    attributes: attributes({ "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "fixture-model", "ai.response.text": reply, "ai.telemetry.metadata.runphantom.eventName": "support-agent",
      "ai.prompt.messages": JSON.stringify([{ role: "system", content: "You help with orders." }, { role: "user", content: INPUT }]) }) },
  { traceId, spanId: randomUUID().replaceAll("-", "").slice(0, 16), parentSpanId: root, name: "ai.toolCall", status: error ? { code: 2, message: error } : { code: 1 }, startTimeUnixNano: nanos(at + 10), endTimeUnixNano: nanos(at + 30),
    attributes: attributes({ "ai.operationId": "ai.toolCall", "ai.toolCall.name": tool, "ai.toolCall.args": '{"orderId":"4471"}', "ai.toolCall.result": "{}" }) }];
  const response = await fetch(`${daemon}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) });
  expect(response.ok).toBe(true);
  return traceId;
}

/** An agent in a Git folder of its own. It answers as `behaviour.json` in that folder says, so an edit there is a fix. */
async function withRepository(profile: string, daemon: string, work: (agent: { edit: (next: Behaviour) => Promise<void>; calls: () => number }) => Promise<void>) {
  const folder = path.join(profile, "support-agent"), errors: unknown[] = [];
  let current = REFUNDS, calls = 0;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: folder });
  const edit = async (next: Behaviour) => { current = next; await writeFile(path.join(folder, "prompts", "system.md"), JSON.stringify(next)); };
  await mkdir(path.join(folder, "prompts"), { recursive: true });
  await edit(REFUNDS);
  git("init", "-q"); git("add", "-A"); git("commit", "-qm", "First version");
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader("content-type", "application/json");
      if (request.method === "GET") { response.end(JSON.stringify({ ok: true, eventName: "support-agent", cwd: folder, command: "bun agent.ts", port: 1 })); return; }
      let raw = ""; for await (const chunk of request) raw += chunk;
      calls++;
      await sendRun(daemon, current, (JSON.parse(raw) as { replayRunId: string }).replayRunId);
      response.end('{"status":"completed"}');
    })().catch(error => { errors.push(error); response.destroy(); });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    await mkdir(path.join(profile, ".runphantom"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(profile, ".runphantom", "agents.json"), JSON.stringify({ "support-agent": { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/replay` } }), { mode: 0o600 });
    await work({ edit, calls: () => calls });
    expect(errors).toEqual([]);
  } finally { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
}
const panel = (page: Page) => page.getByRole("dialog", { name: "Check my fix" });
const heading = (page: Page, name: string) => panel(page).getByRole("heading", { name, exact: true });

test("a failed run is run again until its fix holds, and becomes a case", async ({ page, runPhantom: { url, runtime } }, info) => {
  await withRepository(runtime.profile, url, async ({ edit, calls }) => {
    const shot = (name: string) => info.outputPath(name), runId = await sendRun(url, CRASHES);
    await edit(CRASHES);
    await page.goto(`${url}/runs/${runId}`);
    const button = page.getByRole("button", { name: "Check my fix", exact: true });
    await expect(button).toBeVisible();
    await capture(page, shot, "run", "main");
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(panel(page)).toContainText("This runs your agent 5 times. It may call paid models and change real data.");
    // The right fix here is to ask first, so the agent has no reason to call the tool.
    await expect(panel(page).getByRole("group", { name: "Check 2", exact: true })).toContainText("issue_refund is called");
    await panel(page).getByRole("button", { name: /^Remove check 2/ }).click();
    await panel(page).getByLabel("How many times").selectOption("2");
    const start = panel(page).getByRole("button", { name: "Run my agent 2 times", exact: true });
    await expect(start).toBeEnabled();
    expect(calls(), "nothing runs before consent").toBe(0);
    await capture(page, shot, "setup");
    await start.focus();
    await page.keyboard.press("Enter");
    await expect(heading(page, "Still failing 2 of 2")).toBeVisible({ timeout: 40_000 });
    await capture(page, shot, "still-failing");

    await edit(ASKS_FIRST);
    await panel(page).getByRole("button", { name: "Check again", exact: true }).click();
    await panel(page).getByRole("button", { name: "Run my agent 2 times", exact: true }).click();
    await expect(heading(page, "Fixed 2 of 2")).toBeVisible({ timeout: 40_000 });
    expect(calls()).toBe(4);
    await panel(page).getByRole("button", { name: "Save as case", exact: true }).click();
    await panel(page).getByRole("button", { name: "Save case", exact: true }).click();
    await expect(panel(page)).toContainText("Saved as Please refund order 4471");
    await capture(page, shot, "fixed");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Fixed 2 of 2", exact: true })).toBeFocused();
  });
});

test("a failed case can be checked and handed to a coding agent, and a comparison says what changed", async ({ page, context, request, runPhantom: { url, runtime } }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await withRepository(runtime.profile, url, async ({ edit }) => {
    const shot = (name: string) => info.outputPath(name), json = async <T>(response: Promise<{ json(): Promise<unknown> }>) => await (await response).json() as T;
    const revision = await json<DatasetRevision>(request.post(`${url}/api/evaluations/datasets/import`, { data: { format: "runphantom-evaluations/v1", name: "Support agent", cases: [{ name: "Refund needs confirmation", input: INPUT, tags: [], rules: [ASKS] }, { name: "Answers in one line", input: INPUT, tags: [], rules: [{ kind: "output", operation: "contains", value: "4471" }] }] } }));
    const grade = async (runId: string, name: string) => {
      const { id } = await json<Experiment>(request.post(`${url}/api/evaluations/experiments`, { data: { datasetId: revision.datasetId, name, assignments: revision.cases.map(item => ({ caseId: item.id, runId })) } }));
      await expect.poll(async () => (await json<Experiment>(request.get(`${url}/api/evaluations/experiments/${id}`))).status).toBe("completed");
      return id;
    };
    const before = await grade(await sendRun(url, REFUNDS), "Version 1");
    await page.goto(`${url}/evaluations/experiments/${before}?case=${revision.cases[0].id}`);
    const details = page.getByLabel("Case details");
    await details.getByRole("button", { name: "Copy fix brief", exact: true }).click();
    await expect(details.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`runphantom eval prove --experiment ${before} --case ${revision.cases[0].id}`);
    await capture(page, shot, "case", '[aria-label="Case details"]');

    await page.setViewportSize({ width: 390, height: 844 });
    await details.getByRole("button", { name: "Check my fix", exact: true }).click();
    await edit(ASKS_FIRST);
    await panel(page).getByLabel("How many times").selectOption("1");
    await panel(page).getByRole("button", { name: "Run my agent once", exact: true }).click();
    await expect(heading(page, "Fixed 1 of 1")).toBeVisible({ timeout: 40_000 });
    await page.keyboard.press("Escape");
    await expect(details.getByRole("button", { name: "Fixed 1 of 1", exact: true })).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 900 });
    // The next step opens the dialog once. Back and a reload show the dataset without it.
    await details.getByRole("button", { name: "Fixed 1 of 1", exact: true }).click();
    await panel(page).getByRole("link", { name: "Run and compare the dataset", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Run and compare" })).toContainText("Support agent · revision 1 · 2 cases");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Run and compare", exact: true })).toBeFocused();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Support agent", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Run and compare", exact: true })).toBeEnabled();
    await expect(page.getByRole("dialog", { name: "Run and compare" })).toHaveCount(0);
    // The same run failed this case too, and nobody has checked it again.
    await page.goto(`${url}/evaluations/experiments/${before}?case=${revision.cases[1].id}`);
    await details.getByRole("button", { name: "Check my fix", exact: true }).click();
    await expect(panel(page).getByRole("radio", { name: /Answers in one line/ })).toBeChecked();
    await page.keyboard.press("Escape");

    const checks = await json<{ checks: Array<{ id: string }> }>(request.get(`${url}/api/evaluations/fix-checks?runId=${(await json<Experiment>(request.get(`${url}/api/evaluations/experiments/${before}`))).results[0].runId}`));
    const { repeats } = await json<{ repeats: Array<{ runId: string }> }>(request.get(`${url}/api/evaluations/fix-checks/${checks.checks[0].id}`));
    const after = await grade(repeats[0].runId, "Version 2");
    await page.goto(`${url}/evaluations/compare?baseline=${before}&candidate=${after}`);
    await expect(page.getByRole("region", { name: "Experiment comparison" })).toContainText("Code version not recorded for the baseline");
    await capture(page, shot, "compare", "main");
  });
});
