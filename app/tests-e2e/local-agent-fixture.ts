import { once } from "node:events";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

export interface AgentCall { replayRunId: string; caseId: string; userMessage: string }
type Answer = (call: AgentCall, count: number) => string | null | Promise<string | null>;
export const policyPath = (profile: string) => path.join(profile, ".runphantom", "dataset-execution-policy.json");

let traces = 0;
/** One finished trace, as an instrumented agent sends it. */
export async function sendTrace(daemon: string, { input, output, eventId, name = "support-agent", at = Date.now(), tools = [] }: { input: string; output: string; eventId?: string; name?: string; at?: number; tools?: string[] }): Promise<string> {
  const traceId = `d${(++traces).toString(16).padStart(7, "0")}${Date.now().toString(16).padStart(24, "0")}`, root = traceId.slice(0, 16), time = String(BigInt(at) * 1_000_000n);
  const span = (spanId: string, spanName: string, values: Record<string, string>, parentSpanId?: string) => ({ traceId, spanId, parentSpanId, name: spanName, kind: 1, status: { code: 1 }, startTimeUnixNano: time, endTimeUnixNano: time,
    attributes: Object.entries({ ...(eventId ? { "runphantom.event.id": eventId } : {}), "ai.telemetry.metadata.runphantom.eventName": name, ...values }).map(([key, stringValue]) => ({ key, value: { stringValue } })) });
  const response = await fetch(`${daemon}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [
    span(root, name, { "runphantom.span.kind": "agent_root", "runphantom.input": input, "runphantom.output": output }),
    ...tools.map((tool, index) => span(`${root.slice(0, 14)}${(index + 1).toString(16).padStart(2, "0")}`, tool, { "ai.operationId": "ai.toolCall", "ai.toolCall.name": tool, "ai.toolCall.args": "{}" }, root)),
  ] }] }] }) });
  expect(response.ok).toBe(true);
  return traceId;
}

/** A free agent on this machine with its registration and the owner's policy. An answer of null leaves no trace. */
export async function withAgent(profile: string, daemon: string, answer: Answer, work: (calls: AgentCall[]) => Promise<void>) {
  const calls: AgentCall[] = [], errors: unknown[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      let raw = ""; for await (const chunk of request) raw += chunk;
      const call = JSON.parse(raw) as AgentCall; calls.push(call);
      const output = await answer(call, calls.length);
      if (output !== null) await sendTrace(daemon, { input: call.userMessage, output, eventId: call.replayRunId });
      if (!response.destroyed) response.writeHead(200, { "content-type": "application/json" }).end('{"status":"completed"}');
    })().catch(error => { errors.push(error); response.destroy(); });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/replay`, directory = path.join(profile, ".runphantom");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory, "agents.json"), JSON.stringify({ "support-agent": { url } }), { mode: 0o600 });
    await writeFile(policyPath(profile), JSON.stringify({ version: 1, enabled: true, endpoints: [{ endpointName: "support-agent", url, revision: "r1", enabled: true, costAccount: "support", costMode: "free_local",
      maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1 }] }), { mode: 0o600 });
    await chmod(policyPath(profile), 0o600);
    await work(calls);
    expect(errors).toEqual([]);
  } finally { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
}

/** Every state is looked at in both themes and both widths, and none may scroll sideways. */
export async function capture(page: Page, shot: (name: string) => string, name: string, target = '[role="dialog"]') {
  const before = page.viewportSize()!;
  for (const theme of ["light", "dark"]) for (const width of [1440, 390]) {
    await page.evaluate(value => { if (value === "dark") document.documentElement.dataset.theme = "dark"; else delete document.documentElement.dataset.theme; }, theme);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${name} ${width} page`).toBe(0);
    expect.soft(await page.locator(target).first().evaluate(element => element.scrollWidth - element.clientWidth), `${name} ${width}`).toBeLessThanOrEqual(0);
    await page.screenshot({ path: shot(`${name}-${width}-${theme}.png`), animations: "disabled" });
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await page.setViewportSize(before);
}
