import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getDrizzleDb } from "../src/db";
import type { ExecutedCall } from "../src/playground/execute";
import type { PlaygroundRunRequest } from "../src/playground/protocol";
import { buildPlaygroundOtlp } from "../src/playground/trace";
import type { Comparison, Rule, Snapshot } from "../src/evaluations/protocol";
import { datasetRows } from "../app/src/components/evaluations/overview-model";
import { snapshotRun } from "../src/evaluations/snapshot";
import { startPromptDaemon, type PromptDaemon } from "./helpers/evaluation-w3-g";

let daemon: PromptDaemon;
beforeEach(async () => { daemon = await startPromptDaemon(); });
afterEach(async () => { await daemon.stop(); });

const says = (value: string): Rule => ({ kind: "output", operation: "contains", value });
const input = "Please refund order 4471";
const time = (ms: number) => (BigInt(ms) * 1_000_000n).toString();
/** What an instrumented agent sends for one finished run. */
async function agentRun(text = "Order received.", question = input, code = 1): Promise<string> {
  const traceId = randomUUID().replaceAll("-", ""), now = Date.now();
  const attributes = Object.entries({ "runphantom.span.kind": "agent_root", "runphantom.input": question, "runphantom.output": text }).map(([key, stringValue]) => ({ key, value: { stringValue } }));
  await daemon.ok("/v1/traces", { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId, spanId: traceId.slice(0, 16), name: "support-agent", startTimeUnixNano: time(now), endTimeUnixNano: time(now + 5), status: { code }, attributes }] }] }] });
  return traceId;
}

test("a check on tools never passes because a prompt has none", async () => {
  const never: Rule[] = [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }, { kind: "toolCount", name: "issue_refund", groupBy: "", max: 0 },
    { kind: "tools", operation: "allowed", names: ["lookup_order"] }, { kind: "budget", metric: "toolCalls", max: 0 }];
  const { experiment } = await daemon.run(daemon.request(await daemon.prompt("Answer: {{question}}"), await daemon.dataset([{ name: "No refund", input, rules: [...never, says("Order")] }])));
  expect(experiment!.results[0].checks.map(check => check.status)).toEqual(["inconclusive", "inconclusive", "inconclusive", "inconclusive", "pass"]);
  expect(experiment!.results[0].checks[0].reason).toContain("never ran your agent");
  expect(experiment).toMatchObject({ origin: "promptRun", verdict: "inconclusive" });
});

test("a failed call is a case without a run, not an empty answer", async () => {
  daemon.answer(prompt => prompt.includes("broken") ? { status: 500 } : { text: "Order received." });
  const dataset = await daemon.dataset([{ name: "Good", input, rules: [says("Order")] }, { name: "Broken", input: "broken", rules: [{ kind: "output", operation: "notContains", value: "refunded" }] }]);
  const { run, experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), dataset));
  expect(run.cases.map(({ status, runId }) => [status, runId !== null])).toEqual([["completed", true], ["failed", false]]);
  expect(run.cases[1].reason).toContain("provider");
  expect(experiment!.results.map(result => result.caseName)).toEqual(["Good"]);
  expect(experiment!.partial).toEqual({ missing: [{ caseId: dataset.cases[1].id, caseName: "Broken", reason: "noRun" }] });
  expect(experiment).toMatchObject({ verdict: "inconclusive", summary: { total: 2, pass: 1, inconclusive: 1 } });
});

test("an empty answer that the model finished is checked as an empty answer", async () => {
  daemon.answer(() => ({ text: "" }));
  const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Empty", input, rules: [says("Order"), { kind: "output", operation: "equals", value: "" }] }])));
  expect(experiment!.results[0].checks.map(check => check.status)).toEqual(["fail", "pass"]);
});

test("an answer cut at the token limit proves nothing", async () => {
  daemon.answer(() => ({ text: "Order received, and then", finish: "length" }));
  const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Cut", input, rules: [says("Order"), { kind: "output", operation: "notContains", value: "refunded" }] }])));
  expect(experiment!.results[0].checks.map(check => check.status)).toEqual(["inconclusive", "inconclusive"]);
  expect(experiment!.results[0].snapshot.output).toMatchObject({ value: "Order received, and then", complete: false });
});

test("a cut answer does not pass a limit that it only kept because it was cut", async () => {
  daemon.answer(() => ({ text: "Order received, and then", finish: "length" }));
  const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Cut", input, rules: [{ kind: "budget", metric: "totalTokens", max: 200 }, { kind: "budget", metric: "durationMs", max: 20000 }, { kind: "errors", max: 0 }] }])));
  expect(experiment!.results[0].checks.map(check => check.status)).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
});

test.each(['{"items":[{"sku":"A","qty":2}]}', '[{"id":1,"note":"x"}]', '{"messages":[{"role":"user","content":[{"type":"image"}]}]}'])("an input that looks like a chat is still graded: %s", async json => {
  const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Order", input: json, rules: [says("Order")] }])));
  expect(experiment!.results[0]).toMatchObject({ inputMatch: "match", status: "pass" });
});

test("the recorded run holds the case input, and its call holds the filled prompt", async () => {
  const { run, experiment } = await daemon.run(daemon.request(await daemon.prompt("You are kind.\n{{question}}\nAnswer briefly."), await daemon.dataset([{ name: "Refund", input: `${input}\r\nthanks  `, rules: [says("Order")] }])));
  expect(experiment!.results[0].inputMatch).toBe("match");
  expect(experiment!.results[0].status).toBe("pass");
  expect(daemon.prompts).toEqual([`You are kind.\n${input}\r\nthanks  \nAnswer briefly.`]);
  const span = getDrizzleDb().$client.query("SELECT coalesce(input_payload,'')||coalesce(attributes,'') text FROM spans WHERE run_id=? AND span_type='LLM_GENERATION'").get(run.cases[0].runId) as { text: string };
  expect(span.text).toContain("You are kind.");
});

test("a prompt run is known by its trace and cannot stand in for the agent", async () => {
  const dataset = await daemon.dataset([{ name: "Refund", input, rules: [says("Order")] }]);
  const { run, experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), dataset)), promptRunId = run.cases[0].runId!;
  expect(await daemon.ok<Snapshot>(`/api/evaluations/runs/${promptRunId}/snapshot`)).toMatchObject({ origin: "promptRun" });
  const start = (runId: string) => daemon.call("/api/evaluations/experiments", { datasetId: dataset.datasetId, version: 1, name: "Agent", assignments: [{ caseId: dataset.cases[0].id, runId }] });
  const refused = await start(promptRunId);
  expect(refused).toEqual({ status: 409, data: { error: "A prompt run cannot stand in for a run of your agent" } });
  const matches = async () => (await daemon.ok<{ matches: Array<{ runId: string }> }>(`/api/evaluations/datasets/${dataset.datasetId}/candidates?version=1`)).matches.map(match => match.runId);
  expect(await matches()).toEqual([]);
  const watched = await daemon.ok<{ rows: Array<{ status: string; reason: string }> }>("/api/evaluations/monitor", { datasetId: dataset.datasetId, version: 1, samplePercent: 100, runIds: [promptRunId] });
  expect(watched.rows).toMatchObject([{ status: "inconclusive", reason: expect.stringContaining("never ran your agent") }]);
  const agentRunId = await agentRun(); expect(await matches()).toEqual([agentRunId]);
  const agent = await start(agentRunId); expect(agent.status).toBe(202);
  const agentId = (agent.data as { id: string }).id; await daemon.experiment(agentId);
  for (const [baseline, candidate] of [[agentId, experiment!.id], [experiment!.id, agentId]]) {
    expect(await daemon.call(`/api/evaluations/compare?baseline=${baseline}&candidate=${candidate}`)).toMatchObject({ status: 409 });
  }
  expect((await daemon.call("/api/evaluations/analyses/repeated-trials", { experimentIds: [agentId, experiment!.id] })).status).toBe(409);
  const scores = (ids: string[]) => daemon.call("/api/evaluations/analyses/score-distributions", { experimentIds: ids, selector: { kind: "check_score", caseId: dataset.cases[0].id, ruleIndex: 0 }, direction: "none", bins: 10 });
  expect((await scores([agentId])).status).toBe(200); expect((await scores([agentId, experiment!.id])).status).toBe(409);
  expect(await daemon.call(`/api/evaluations/datasets/${dataset.datasetId}/baselines`, { version: 1, experimentId: experiment!.id })).toMatchObject({ status: 409 });
  const report = await daemon.ok<{ gate: { status: string; decision?: string } }>(`/api/evaluations/experiments/${experiment!.id}/report`);
  expect(report.gate.decision).toBe("noDecision");
});

test("prompt runs do not push runs of the agent out of the search for matches", async () => {
  const dataset = await daemon.dataset(Array.from({ length: 35 }, (_, index) => ({ name: `Case ${index}`, input: `${input} ${index}`, rules: [says("Order")] }))), prompt = await daemon.prompt("{{question}}");
  const agentRunId = await agentRun("Order received.", `${input} 7`);
  for (let i = 0; i < 2; i++) await daemon.run(daemon.request(prompt, dataset));
  const { matches, inspected } = await daemon.ok<{ matches: Array<{ runId: string }>; inspected: number }>(`/api/evaluations/datasets/${dataset.datasetId}/candidates?version=1`);
  expect(matches.map(match => match.runId)).toEqual([agentRunId]); expect(inspected).toBe(1);
});

test("prompt runs do not push runs of the agent out of the monitor", async () => {
  const dataset = await daemon.dataset(Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input: `${input} ${index}`, rules: [says("refunded")] }))), prompt = await daemon.prompt("{{question}}"), agentRunId = await agentRun("Order received.", `${input} 7`);
  let promptRunId = ""; for (let i = 0; i < 2; i++) promptRunId = (await daemon.run(daemon.request(prompt, dataset), { maxCostUsd: 0.9 })).run.cases[0].runId!;
  const { rows } = await daemon.ok<{ rows: Array<{ status: string; reason: string }> }>("/api/evaluations/monitor", { datasetId: dataset.datasetId, version: 1, samplePercent: 100, runIds: [agentRunId, promptRunId] });
  expect(rows).toMatchObject([{ status: "fail" }, { status: "inconclusive", reason: "A prompt run never ran your agent." }]);
  const listed = async (query: string) => (await daemon.ok<{ runs: Array<{ id: string }>; total: number }>(`/api/runs?envelope=1&limit=8${query}`));
  expect((await listed("&agentsOnly=1")).runs.map(run => run.id)).toEqual([agentRunId]); expect((await listed("")).total).toBe(101); expect((await daemon.call("/api/runs?agentsOnly=yes")).status).toBe(400);
}, 20_000);

test("prompt runs do not push failed runs of the agent out of the review intake", async () => {
  const failed = await agentRun("Order received.", input, 2), dataset = await daemon.dataset(Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input: `${input} ${index}`, rules: [says("Order")] }))), prompt = await daemon.prompt("{{question}}");
  for (let i = 0; i < 2; i++) await daemon.run(daemon.request(prompt, dataset), { maxCostUsd: 0.9 });
  const { id } = await daemon.ok<{ id: string }>("/api/review-queues", { name: "Failures" });
  for (const scope of ["errors", "finished"]) expect(await daemon.ok(`/api/review-queues/${id}/intake/preview`, { scope, samplePercent: 100, limit: 10 })).toMatchObject({ scanned: 1, candidates: [{ runId: failed }] });
}, 20_000);

test.each(["stop", "MAX_TOKENS"])("a Playground answer too long to read back is still known as a prompt (%s)", async finish => {
  const dataset = await daemon.dataset([{ name: "Refund", input, rules: [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }, { kind: "budget", metric: "toolCalls", max: 0 }, { kind: "budget", metric: "durationMs", max: 100000 }] }]);
  const traceId = randomUUID().replaceAll("-", ""), now = Date.now(), request: PlaygroundRunRequest = { targets: [{ provider: "openai", model: "gpt-5-nano" }], system: "", messages: [{ role: "user", content: input }], params: { maxOutputTokens: 8192 }, tools: [], stream: true, source: null };
  const result: ExecutedCall["result"] = { index: 0, provider: "openai", model: "gpt-5-nano", status: "ok", output: { text: "Order ".repeat(12_000), toolCalls: [] }, finishReason: "stop", providerFinishReason: finish, responseModel: "gpt-5-nano", responseId: null,
    usage: { inputTokens: 5, outputTokens: 8000, cachedInputTokens: 0, cacheWriteInputTokens: null, reasoningTokens: 0, totalTokens: 8005 }, latencyMs: 5, timeToFirstTokenMs: 1, warnings: [], error: null };
  await daemon.ok("/v1/traces", buildPlaygroundOtlp({ request, target: request.targets[0], comparisonId: "c", ids: { traceId, rootSpanId: "a".repeat(16), llmSpanId: "b".repeat(16) }, call: { result, startedAt: now, endedAt: now + 5, sent: { maxOutputTokens: 8192, temperature: null, reasoningEffort: null } } }));
  expect((await daemon.ok<Snapshot>(`/api/evaluations/runs/${traceId}/snapshot`)).origin).toBe("promptRun");
  expect((await daemon.ok<{ matches: unknown[] }>(`/api/evaluations/datasets/${dataset.datasetId}/candidates?version=1`)).matches).toEqual([]);
  expect((await daemon.call("/api/evaluations/experiments", { datasetId: dataset.datasetId, version: 1, name: "Agent", assignments: [{ caseId: dataset.cases[0].id, runId: traceId }] })).status).toBe(409);
});

test("one failed call does not stop the other cases from being compared", async () => {
  const dataset = await daemon.dataset([{ name: "Refund", input, rules: [says("Order")] }, { name: "Broken", input: "broken", rules: [says("Order")] }]), prompt = await daemon.prompt("{{question}}");
  daemon.answer(question => question === "broken" ? { status: 500 } : { text: "Order received." });
  const before = await daemon.run(daemon.request(prompt, dataset)); daemon.answer(() => ({ text: "Nothing" })); const after = await daemon.run(daemon.request(prompt, dataset));
  for (const [left, right] of [[before, after], [after, before]]) {
    expect(await daemon.ok<Comparison>(`/api/evaluations/compare?baseline=${left.experiment!.id}&candidate=${right.experiment!.id}`)).toMatchObject({ summary: { regressions: left === before ? 1 : 0, improvements: left === before ? 0 : 1, inconclusive: 1 } });
  }
});

test("two revisions of a prompt are compared case by case", async () => {
  const dataset = await daemon.dataset([{ name: "Refund", input, rules: [says("Order")] }, { name: "Hours", input: "When do you open?", rules: [says("nine")] }]);
  const first = await daemon.prompt("{{question}}"), second = await daemon.ok<typeof first>(`/api/prompts/${first.id}/revisions`, { operationKey: randomUUID(), name: first.name, template: "Be exact. {{question}}", expectedRevision: 1 });
  daemon.answer(prompt => ({ text: prompt.startsWith("Be exact.") && prompt.includes("open") ? "At nine." : "Order received." }));
  const before = await daemon.run(daemon.request(first, dataset)), after = await daemon.run(daemon.request(second, dataset));
  const compared = await daemon.ok<Comparison>(`/api/evaluations/compare?baseline=${before.experiment!.id}&candidate=${after.experiment!.id}`);
  expect(compared).toMatchObject({ summary: { regressions: 0, improvements: 1, unchanged: 1, inconclusive: 0 } });
  // All answers of the second run passed, which its verdict never says. That is no contradiction, and still no decision.
  expect(after.experiment).toMatchObject({ verdict: "inconclusive", summary: { pass: 2 } }); const again = await daemon.run(daemon.request(second, dataset));
  const { gate } = await daemon.ok<{ gate: { decision: string; reasons: string[] } }>(`/api/evaluations/experiments/${again.experiment!.id}/report?baseline=${after.experiment!.id}`);
  expect(gate).toMatchObject({ decision: "noDecision", reasons: ["A prompt run cannot decide a release.", "The baseline is a prompt run, which never ran your agent."] });
});

test("a Playground answer is known as a prompt too", async () => {
  const traceId = randomUUID().replaceAll("-", ""), now = Date.now();
  const text = (key: string, stringValue: string) => ({ key, value: { stringValue } }), flag = { key: "runphantom.playground", value: { boolValue: true } };
  const span = { traceId, startTimeUnixNano: time(now), endTimeUnixNano: time(now + 5), status: { code: 1 } };
  await daemon.ok("/v1/traces", { resourceSpans: [{ scopeSpans: [{ spans: [
    { ...span, spanId: "a".repeat(16), name: "Playground", attributes: [flag, text("runphantom.span.kind", "agent_root"), text("runphantom.input", input), text("runphantom.output", "Order rec")] },
    { ...span, spanId: "b".repeat(16), parentSpanId: "a".repeat(16), name: "chat", attributes: [flag, text("runphantom.span.kind", "llm_call"), { key: "gen_ai.response.finish_reasons", value: { arrayValue: { values: [{ stringValue: "MAX_TOKENS" }] } } }] },
  ] }] }] });
  expect(await daemon.ok<Snapshot>(`/api/evaluations/runs/${traceId}/snapshot`)).toMatchObject({ origin: "promptRun", output: { complete: false } });
});

test("the mark is also read from the steps, where the stored row was not asked", () => {
  const span = { id: "root", run_id: "run", name: "chat", span_type: "LLM_GENERATION", status: "OK", input_payload: input, output_payload: "Order", start_time_ms: 1, end_time_ms: 2 };
  expect(snapshotRun({ id: "run" }, [{ ...span, attributes: '{"runphantom.playground":true}' }]).origin).toBe("promptRun"); expect(snapshotRun({ id: "run" }, [{ ...span, attributes: "{}" }]).origin).toBeUndefined();
});

test("a marked answer without a finish reason is not known to be whole", () => {
  const span = { id: "root", run_id: "run", name: "chat", span_type: "LLM_GENERATION", status: "OK", input_payload: input, output_payload: "Order", start_time_ms: 1, end_time_ms: 2 };
  expect(snapshotRun({ id: "run" }, [{ ...span, attributes: '{"runphantom.playground":true}' }]).output.complete).toBe(false);
  expect(snapshotRun({ id: "run" }, [{ ...span, attributes: '{"runphantom.playground":true,"gen_ai.response.finish_reasons":["stop"]}' }]).output.complete).toBe(true);
});

test("a renamed or deleted prompt answer is no news about an agent", async () => {
  const { run } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), await daemon.dataset([{ name: "Refund", input, rules: [says("Order")] }]))), agent = await agentRun(), seen: unknown[] = [];
  const socket = new WebSocket(`${daemon.url.replace("http", "ws")}/ws`); socket.onmessage = message => { const { event, data } = JSON.parse(String(message.data)) as { event?: string; data: unknown }; if (event === "spans") seen.push(data); };
  await new Promise(resolve => { socket.onopen = resolve; });
  const changes = [run.cases[0].runId!, agent].flatMap(id => [["PATCH", id], ["DELETE", id], ["IMPORT", id]]), exported = new Map<string, unknown>();
  for (const [, id] of changes) exported.set(id, await daemon.ok(`/api/runs/${id}/export`));
  for (const [method, id] of changes) if (method === "IMPORT") await daemon.ok("/api/import-run", exported.get(id)); else await daemon.ok(`/api/runs/${id}`, method === "PATCH" ? { name: "Renamed" } : undefined, method);
  await daemon.poll(async () => seen.length, count => count === 6); socket.close();
  expect(seen).toEqual(changes.map(([, id]) => id === agent ? { runIds: [id] } : { runIds: [id], promptOnly: true }));
});

test("a prompt run does not stand in for the newest result of a dataset", async () => {
  const dataset = await daemon.dataset([{ name: "Refund", input, rules: [says("Order")] }]), runId = await agentRun();
  const { id } = await daemon.ok<{ id: string }>("/api/evaluations/experiments", { datasetId: dataset.datasetId, version: 1, name: "Agent", assignments: [{ caseId: dataset.cases[0].id, runId }] }); await daemon.experiment(id);
  daemon.answer(() => ({ text: "Nothing" })); const { experiment } = await daemon.run(daemon.request(await daemon.prompt("{{question}}"), dataset));
  const [row] = datasetRows(await daemon.ok("/api/evaluations/datasets"), await daemon.ok("/api/evaluations/experiments"));
  expect([row.latest?.id, row.latestCompleted?.id]).toEqual([experiment!.id, id]);
});
