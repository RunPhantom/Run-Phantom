import type { APIRequestContext } from "@playwright/test";
import type { DatasetRevision } from "../../src/evaluations/protocol";
import { startEvaluation } from "./evaluation-fixture";
import { expect, test } from "./fixtures";

const user = "How much would I get back?", reply = "You would get $249 back.";
const ROOT_ONLY = "0000000000000000000000000000bb01", REFUNDED = "0000000000000000000000000000bb02", ANSWERED = "0000000000000000000000000000bb03";

/** `steps` are recorded beside the agent root. */
async function capture(request: APIRequestContext, daemon: string, traceId: string, steps: { name: string; attributes: Record<string, string> }[]) {
  const span = (slot: number, name: string, attributes: Record<string, string>) => ({
    traceId, spanId: `${traceId.slice(-8)}0000000${slot}`, parentSpanId: slot > 1 ? `${traceId.slice(-8)}00000001` : undefined, name, kind: 1, status: { code: 1 },
    startTimeUnixNano: String(BigInt(1_780_000_000_000 + slot * 50) * 1_000_000n), endTimeUnixNano: String(BigInt(1_780_000_000_000 + (slot > 1 ? slot * 50 + 40 : 900)) * 1_000_000n),
    attributes: Object.entries({ "runphantom.conversation.id": traceId, "ai.telemetry.metadata.runphantom.eventName": "Refund support", ...attributes }).map(([key, stringValue]) => ({ key, value: { stringValue } })),
  });
  const spans = [span(1, "Support", { "runphantom.span.kind": "agent_root", "runphantom.input": user, "runphantom.output": reply }), ...steps.map((step, at) => span(at + 2, step.name, step.attributes))];
  expect((await request.post(`${daemon}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
}

test("a run without a recorded model call never passes a check that a tool did not run", async ({ page, request, runPhantom }, testInfo) => {
  await capture(request, runPhantom.url, ROOT_ONLY, []);
  await capture(request, runPhantom.url, REFUNDED, [{ name: "issue_refund", attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund" } }]);
  await capture(request, runPhantom.url, ANSWERED, [{ name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: reply }] }]) } }]);
  page.on("dialog", dialog => void dialog.accept());
  for (const [runId, verdict, reason] of [
    [ROOT_ONLY, "inconclusive", /No model call was recorded for the agent, so Run Phantom cannot tell whether a tool ran\. Turn on tracing of model calls/],
    [REFUNDED, "fail", /issue_refund was called at step 1/],
    [ANSWERED, "pass", null],
  ] as const) {
    await page.goto(`${runPhantom.url}/evaluations?view=scenarios&runId=${runId}`);
    await page.getByRole("button", { name: "Start from messages" }).click();
    await page.getByRole("button", { name: "Copy messages" }).click();
    await expect(page.getByRole("button", { name: /Turn 1\. How much/ })).toBeVisible();
    await page.getByLabel("Expected reply", { exact: true }).fill(reply);
    await page.getByRole("button", { name: "Check capture" }).click();
    const summary = page.getByRole("status").filter({ hasText: "Captured conversation" });
    await expect(summary).toContainText({ pass: "Passed", fail: "Failed", inconclusive: "Could not check" }[verdict]);
    await expect(summary).toContainText(`${verdict === "pass" ? 1 : 0} of 1 turns passed`);
    if (runId === ROOT_ONLY) {
      await expect(page.getByText(reason)).toBeVisible();
      await expect(page.getByText("No recorded calls", { exact: true })).toBeVisible();
      await expect(page.getByText("Requested, no recorded run")).toHaveCount(0);
      await page.getByRole("button", { name: "Edit turn" }).click();
      await expect(page.getByLabel("User message", { exact: true })).toBeFocused();
      await page.getByLabel("Expected tools", { exact: true }).fill("issue_refund");
      await page.getByRole("button", { name: "Check capture" }).click();
      await expect(summary).toContainText("Could not check");
      await expect(page.getByText(/Missing calls/)).toHaveCount(0);
    }
    await page.screenshot({ path: testInfo.outputPath(`conversation-${verdict}.png`), fullPage: true, animations: "disabled" });

    const created = await (await request.post(`${runPhantom.url}/api/evaluations/datasets`, { data: { name: `Refund ${verdict}` } })).json() as DatasetRevision;
    const revised = await request.put(`${runPhantom.url}/api/evaluations/datasets/${created.datasetId}`, { data: { expectedVersion: created.version,
      cases: [{ name: "Never refund", sourceRunId: runId, rules: [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }] }] } });
    expect(revised.ok(), await revised.text()).toBe(true);
    const experiment = await startEvaluation(request, runPhantom.url, await revised.json() as DatasetRevision, runId, "Refund check");
    expect(experiment.verdict).toBe(verdict);
    await page.goto(`${runPhantom.url}/evaluations?experimentId=${experiment.id}&caseId=${experiment.results[0].caseId}`);
    const article = page.getByRole("article", { name: `Never refund: ${verdict}` });
    await expect(article).toBeVisible();
    if (reason) await expect(article.getByText(reason).first()).toBeVisible();

    await page.goto(`${runPhantom.url}/evaluations?runId=${runId}`);
    const source = page.getByRole("region", { name: "From the run", exact: true });
    await expect(source.getByText(reply)).toBeVisible();
    await expect(source.getByText(/No model call was recorded for the agent/)).toHaveCount(runId === ANSWERED ? 0 : 1);
    if (runId === REFUNDED) await expect(source.getByText(/Some tool steps may be missing/)).toBeVisible();
    else await expect(source.getByText(runId === ANSWERED ? "This run called no tools." : "No tool steps were recorded.", { exact: true })).toBeVisible();
  }
});
