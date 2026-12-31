import { createHash } from "node:crypto";
import { setSystemTime } from "bun:test";
import { getDrizzleDb } from "../../src/db";
import { analyzeScoreDistribution } from "../../src/evaluations/distributions";
import { freezeExecution } from "../../src/evaluations/executor";
import { evaluateRubric } from "../../src/evaluations/judge";
import { loadSnapshot } from "../../src/evaluations/loader";
import { previewMonitor } from "../../src/evaluations/monitor";
import type { Rule, Snapshot } from "../../src/evaluations/protocol";
import { releaseReport } from "../../src/evaluations/release-report";
import { createEvaluationReport, evaluationReportJUnit } from "../../src/evaluations/report";
import { createEvaluationService, type EvaluationService } from "../../src/evaluations/service";
import * as store from "../../src/evaluations/store";
import { analyzeTrials } from "../../src/evaluations/trials";

/** Fields that later builds add to a snapshot. They are optional, so nothing that an older build wrote may change when they appear. */
export function withoutAdditions<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutAdditions) as T;
  if (typeof value !== "object" || value === null) return value;
  const kept = { ...value } as Record<string, unknown>;
  if (Array.isArray(kept.tools) && "toolsComplete" in kept) {
    for (const name of ["toolInventory", "modelCalls", "reportedChecks", "mentionedNames", "agentCalls", "spanCount", "repeatedModelCalls", "ending", "earlierText"]) delete kept[name];
    kept.tools = kept.tools.map(({ result: _result, sameCallAs: _same, ...tool }: Record<string, unknown>) => tool);
  }
  for (const key of Object.keys(kept)) kept[key] = withoutAdditions(kept[key]);
  return kept as T;
}

/** The one new field of the run with more tool arguments than fit. Only its digest was saved, so nothing else can leave the field out. */
function withoutMark({ nothingHidden, ...snapshot }: Snapshot): Omit<Snapshot, "nothingHidden"> {
  if (nothingHidden !== true || !snapshot.tools.some(tool => tool.arguments?.status === "truncated")) throw new Error("Only a run that lost arguments may have the mark");
  return snapshot;
}

/** Results of the build before the third evaluation wave. Never regenerate it from a later build. */
export const FROZEN_RESULTS = new URL("./evaluation-frozen-results.json", import.meta.url);
const NOW = Date.UTC(2026, 11, 21, 12);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

interface SpanRow { id: string; parent?: string; type: string; name: string; status?: string; input?: string | null; output?: string | null; start: number; end: number | null; attributes?: Record<string, unknown>; tokens?: [number, number] }
function insertRun(id: string, spans: SpanRow[]) {
  const db = getDrizzleDb().$client;
  db.query("INSERT INTO runs(id,name,event_name,started_at,last_updated_at) VALUES(?,?,?,1000,2000)").run(id, id, "refund agent");
  for (const span of spans) {
    db.query(`INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,input_tokens,output_tokens,attributes)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, span.id, span.parent ?? null, span.name, span.type, span.status ?? "OK", span.input ?? null, span.output ?? null,
      span.start, span.end, span.tokens?.[0] ?? null, span.tokens?.[1] ?? null, JSON.stringify(span.attributes ?? {}));
  }
}
const agent = (output: string, tools: SpanRow[], end = 1900): SpanRow[] => [
  { id: "root", type: "AGENT_ROOT", name: "refund agent", input: "Refund order 249", output, start: 1000, end },
  { id: "model", parent: "root", type: "LLM_GENERATION", name: "chat", input: "Refund order 249", output, start: 1010, end: 1100, tokens: [120, 30],
    attributes: { "gen_ai.provider.name": "openai", "gen_ai.response.model": "gpt-4.1-mini", "gen_ai.usage.cost_usd": 0.0012, "gen_ai.response.finish_reasons": ["stop"] } },
  ...tools,
];
const tool = (id: string, name: string, input: string | null, output: string | null, start: number, end: number): SpanRow =>
  ({ id, parent: "root", type: "TOOL_CALL", name, input, output, start, end });

function seedRuns() {
  const answer = '{"refund":{"amount":129,"currency":"USD"},"note":"Done"}';
  insertRun("baseline", agent(answer, [
    tool("lookup", "find_order", '{"orderId":"249"}', '{"total":129}', 1110, 1200),
    tool("refund", "issue_refund", '{"orderId":"249","amount":129}', '{"ok":true}', 1210, 1300)]));
  insertRun("candidate", agent('{"refund":{"amount":99,"currency":"USD"}}', [
    tool("refund", "issue_refund", '{"orderId":"249","amount":99}', '{"ok":true}', 1110, 1200),
    tool("again", "issue_refund", '{"orderId":"249","amount":99}', '{"ok":true}', 1210, 1300)], 2100));
  insertRun("plain", [{ id: "root", type: "AGENT_ROOT", name: "agent", input: "Say hello", output: "Hello there", start: 1000, end: 1050 }]);
  insertRun("plain-changed", [{ id: "root", type: "AGENT_ROOT", name: "agent", input: "Say hello", output: "Goodbye", start: 1000, end: 1090 }]);
  insertRun("unfinished", [{ id: "root", type: "AGENT_ROOT", name: "agent", input: "Say hello", output: "Hello", start: 1000, end: null }]);
  insertRun("withheld", agent(`Your token is ${["sk", "live", "0123456789abcdefghijklmnop"].join("-")}`, [
    tool("broken", "find_order", '{"orderId":1,"orderId":2}', "not json", 1110, 1200),
    tool("large", "issue_refund", JSON.stringify({ note: "x".repeat(9000) }), null, 1210, 1300)]));
  insertRun("oversized", agent("Done", Array.from({ length: 60 }, (_, index) =>
    tool(`call-${index}`, `tool_${index}`, JSON.stringify({ index, text: "y".repeat(1200) }), "z".repeat(3000), 1110 + index, 1111 + index))));
  insertRun("requested", [{ id: "root", type: "AGENT_ROOT", name: "agent", input: "Say hello", output: "Hello", start: 1000, end: 1200 },
    { id: "model", parent: "root", type: "LLM_GENERATION", name: "chat", start: 1010, end: 1100, input: "Say hello",
      output: '[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"issue_refund","arguments":"{}"}}]}]' }]);
}

const rubric: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "The refund equals the order total.", threshold: 0.8 };
const cases: Array<{ id: string; name: string; input?: string; sourceRunId?: string; tags: string[]; rules: Rule[] }> = [
  { id: "case-refund", name: "Refund matches the order", sourceRunId: "baseline", tags: ["refunds", "must-pass"], rules: [
    { kind: "output", operation: "contains", value: "129" }, { kind: "json" }, { kind: "jsonPath", path: "refund.amount", equals: 129 },
    { kind: "tools", operation: "sequence", names: ["find_order", "issue_refund"] }, { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 },
    { kind: "toolArgument", name: "issue_refund", path: "amount", equals: 129, match: "all" }, { kind: "budget", metric: "costUsd", max: 0.01 }, rubric] },
  { id: "case-hello", name: "Greets <politely> & fast", input: "Say hello", tags: [], rules: [
    { kind: "output", operation: "notContains", value: "Goodbye" }, { kind: "errors", max: 0 }, { kind: "budget", metric: "durationMs", max: 60 }] },
];

export const stubJudge = (requests: unknown[]): typeof evaluateRubric => (rule, snapshot, input, options) => evaluateRubric(rule, snapshot, input, {
  ...options, fetch: (async (url: unknown, init: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init.headers)); delete headers.authorization; delete headers["x-api-key"];
    requests.push({ url: String(url), method: init.method, redirect: init.redirect, headers, body: String(init.body) });
    const content = JSON.stringify({ score: snapshot.runId === "candidate" ? 0.2 : 0.9, reason: "Compared the refund with the order." });
    return Response.json(rule.provider === "openai"
      ? { model: rule.model, usage: { prompt_tokens: 200, completion_tokens: 20 }, choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }
      : { model: rule.model, usage: { input_tokens: 200, output_tokens: 20 }, type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: content }] });
  }) as typeof fetch,
});

async function finished(service: EvaluationService, id: string) {
  for (let turn = 0; turn < 500; turn++) {
    const experiment = service.getExperiment(id);
    if (experiment.status === "completed" || experiment.status === "cancelled") return experiment;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("The frozen experiment did not finish");
}

/** Creates the saved rows a workspace holds, plus everything computed while creating them. */
export async function buildFrozenResults() {
  setSystemTime(new Date(NOW));
  const requests: unknown[] = [], service = createEvaluationService({ judge: stubJudge(requests) });
  try {
    seedRuns();
    const snapshots = Object.fromEntries(["baseline", "candidate", "plain", "unfinished", "withheld", "oversized", "requested"]
      .map(id => { const snapshot = withoutAdditions(loadSnapshot(id)); return [id, id === "oversized" ? { digest: sha(JSON.stringify(withoutMark(snapshot))) } : { digest: sha(JSON.stringify(snapshot)), snapshot }]; }));
    const created = service.createDataset({ name: "Refunds" });
    const revision = service.updateDataset(created.datasetId, { expectedVersion: 1, cases });
    const start = (name: string, refund: string, hello: string) => service.start({ datasetId: revision.datasetId, name, allowModelJudges: true,
      assignments: [{ caseId: "case-refund", runId: refund }, { caseId: "case-hello", runId: hello }] });
    const ids: string[] = [];
    let time = NOW;
    for (const [name, refund, hello] of [["Baseline", "baseline", "plain"], ["Candidate", "candidate", "plain-changed"], ["Withheld", "withheld", "unfinished"]] as const) {
      setSystemTime(new Date(time += 1000));
      const { id } = start(name, refund, hello); await finished(service, id); ids.push(id);
    }
    service.updateDataset(revision.datasetId, { expectedVersion: 2, cases: revision.cases.map(({ id, name, input, sourceRunId, sourceSpanId, tags, rules }) =>
      ({ id, name, ...(input === null ? {} : { input }), ...(sourceRunId ? { sourceRunId } : {}), ...(sourceSpanId ? { sourceSpanId } : {}), tags, rules })) });
    const execution = freezeExecution({ ...revision, datasetId: "frozen-dataset" }, { datasetId: "frozen-dataset", version: revision.version, datasetHash: revision.hash, endpointName: "local-agent",
      operationKey: "00000000-0000-4000-8000-000000000001", concurrency: 1, timeoutMs: 30_000, maxAttempts: 2, maxTotalCostUsd: 0, maxCostPerAttemptUsd: 0, allowSideEffects: true });
    const anthropic: unknown[] = [];
    await stubJudge(anthropic)({ ...rubric, provider: "anthropic", model: "claude-haiku-4-5-20251001" } as typeof rubric & { kind: "rubric" }, loadSnapshot("baseline"), "Refund order 249");
    const db = getDrizzleDb().$client;
    const rows = {
      datasets: db.query("SELECT id,name,latest_version,case_count,created_at FROM evaluation_datasets").all(),
      revisions: db.query("SELECT dataset_id,version,hash,cases,created_at FROM evaluation_revisions ORDER BY version").all(),
      experiments: (db.query("SELECT id,status,job_token,completed_checks,data,summary,created_at,completed_at FROM evaluation_experiments ORDER BY rowid").all() as Array<{ data: string }>)
        .map(row => ({ ...row, data: JSON.stringify(withoutAdditions(JSON.parse(row.data))) })),
    };
    return normalize({ ids, datasetId: revision.datasetId, rows, snapshots, judgeRequests: requests, anthropicRequest: anthropic,
      monitor: previewMonitor({ datasetId: revision.datasetId, version: 2, runIds: ["candidate", "plain"], samplePercent: 100 }),
      execution: { ...execution, id: undefined }, readings: withoutAdditions(readFrozenResults(service, revision.datasetId, ids)) });
  } finally { service.close(); setSystemTime(); }
}

/** Everything the product derives from rows that were already saved. */
export function readFrozenResults(service: EvaluationService, datasetId: string, ids: string[]) {
  const [baseline, candidate, withheld] = ids;
  const detailed = createEvaluationReport(store.getExperiment(candidate), service.compare(baseline, candidate), store.getExperiment(baseline));
  return {
    revisions: [1, 2, 3].map(version => store.getRevision(datasetId, version)),
    exported: service.exportDataset(datasetId, 2),
    experiments: ids.map(id => store.getExperiment(id)),
    list: store.listExperiments(),
    reports: ids.map(id => { const report = createEvaluationReport(store.getExperiment(id)); return { report, junit: evaluationReportJUnit(report), markdown: releaseReport(report).markdown }; }),
    comparison: service.compare(baseline, candidate),
    withheldComparison: service.compare(baseline, withheld),
    comparedReport: createEvaluationReport(store.getExperiment(candidate), service.compare(baseline, candidate)),
    detailedReport: detailed, detailedMarkdown: releaseReport(detailed, { durationMs: 100, totalTokens: 0 }).markdown,
    trials: analyzeTrials(ids, store.readExperimentSelection),
    distribution: analyzeScoreDistribution({ experimentIds: ids, selector: { kind: "check_score", caseId: "case-refund", ruleIndex: 7 }, direction: "higher", bins: 5 }, store.readDistributionSelection),
    spend: store.judgeSpendTotals(),
  };
}

/** Random identities become ordinals in order of first appearance, so two builds can be compared byte for byte. */
export function normalize(value: unknown): Record<string, any> {
  const seen = new Map<string, string>();
  return JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, id => {
    if (!seen.has(id)) seen.set(id, `00000000-0000-4000-8000-${String(seen.size + 1).padStart(12, "0")}`);
    return seen.get(id)!;
  }));
}
