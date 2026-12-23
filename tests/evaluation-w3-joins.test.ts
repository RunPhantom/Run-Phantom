import { describe, expect, test } from "bun:test";
import { evaluatorVersion } from "../src/evaluations/evaluator-versions";
import { judgeEvidence, requirementsRequest } from "../src/evaluations/judge-request";
import type { Rule, RubricRule, RuleResult, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { hasUnfinishedChecks } from "../src/evaluations/regrade";
import { evaluateRule } from "../src/evaluations/rules";
import { pendingCase } from "../src/evaluations/service";
import { snapshotRun } from "../src/evaluations/snapshot";
import { fitSnapshotExtras } from "../src/evaluations/snapshot-extras";
import { judgeConsentText, judgeTargets } from "../app/src/components/evaluations/judge-text";
import { context, INPUT, rule, snapshot, tool } from "./helpers/evaluation-w3-b";
import { daemon } from "./helpers/evaluation-w3-c-daemon";

const tools = (operation: "allowed" | "exact" | "unordered", ...names: string[]): Rule => ({ kind: "tools", operation, names });
const evidence = (run: Snapshot, judge: RubricRule = rule()) => judgeEvidence(judge, run, INPUT);

describe("a masked tool name", () => {
  const ran = (...names: string[]) => snapshot("run", { tools: names.map((name, index) => tool(`t${index}`, name, 10 * (index + 1), {}, {})), toolsComplete: false });
  test("proves no failure, on a new run and when it is graded again", () => {
    for (const operation of ["allowed", "exact", "unordered"] as const) for (const frozenEvidence of [undefined, true] as const) {
      expect([operation, evaluateRule(tools(operation, "search", "refund"), ran("search", "***"), frozenEvidence ? { frozenEvidence } : {}).status]).toEqual([operation, "inconclusive"]);
    }
  });
  test("does not hide a readable tool that is not allowed, and is never named as the cause", () => {
    for (const operation of ["allowed", "exact", "unordered"] as const) {
      const result = evaluateRule(tools(operation, "search", "refund"), ran("***", "search", "delete_account"));
      expect([operation, result.status]).toEqual([operation, "fail"]);
      expect(result.reason).toContain("delete_account"); expect(result.reason).not.toContain("***");
    }
  });
});

describe("what a judge receives", () => {
  test("a call that two libraries traced is not shown as two calls", () => {
    const twice = [tool("a", "issue_refund", 10, { id: 1 }, {}), { ...tool("b", "issue_refund", 11, { id: 1 }, {}), sameCallAs: "a" }];
    expect(evidence(snapshot("run", { tools: twice })).gap).toContain("two records of one call");
    expect(evidence(snapshot("run", { tools: twice }), rule({ evidence: {} })).gap).toBeNull();
  });
  test("a hidden value is explained only where there is one", () => {
    const system = (run: Snapshot) => { const found = evidence(run); if (found.gap !== null) throw new Error(found.gap); return requirementsRequest(rule(), found).system; };
    expect(system(snapshot())).not.toContain("hides a value");
    expect(system(snapshot("run", { tools: [tool("a", "lookup_order", 10, {}, { status: "***" })] }))).toContain("hides a value");
  });
  test("every permission names all of it, by who receives it", () => {
    const text = judgeConsentText(judgeTargets([rule(), { kind: "rubric", provider: "local", model: "desk", rubric: "R", threshold: 1, evidence: {}, requirements: [{ id: "a", text: "A" }] }]));
    for (const part of ["your agent's system prompt", "the messages", "tool names, arguments and failures", "tool results", "to OpenAI", "stays on this machine"]) expect(text).toContain(part);
  });
});

test("context that no check reads goes before evidence that a check needs", async () => {
  const large = (id: string) => ({ ...snapshot(id, { context: context(["p".repeat(30_000)]), tools: [tool(`${id}-t`, "lookup_order", 10, {}, { text: "r".repeat(14_000) })] }) });
  const app = joined, cases = Array.from({ length: 50 }, () => ({ rules: [{ kind: "value", from: { in: "toolResult", tool: "lookup_order", path: "text", calls: "any" }, test: { is: "contains", text: "r" } } as Rule] }));
  for (const [index] of cases.entries()) app.run(`large-${index}`);
  const revision = app.dataset(cases.map(item => ({ ...item, input: INPUT }))), results = revision.cases.map((item, index) => pendingCase(item, `large-${index}`, large(`large-${index}`)));
  expect(Buffer.byteLength(JSON.stringify(results.map(({ case: item, snapshot: saved }) => ({ item, saved }))))).toBeLessThan(3 * 1024 * 1024);
  const heavier = results.map(result => ({ ...result, snapshot: { ...result.snapshot, context: context(["p".repeat(48_000)]) } }));
  const { experiment, finished } = app.service.enqueue({ name: "Large", revision, results: heavier, origin: { derivedFrom: { experimentId: "earlier", mode: "rules", removedCases: [] } } }); await finished;
  const saved = app.service.getExperiment(experiment.id);
  expect(saved.summary.pass).toBe(50);
  expect(saved.results.every(result => result.snapshot.context?.systemPrompt.status === "shed" && result.snapshot.toolInventory === "reconciled")).toBe(true);
});
test("evidence that had to go says so, not that the run is old", () => {
  const run = snapshot("run", { tools: [tool("a", "lookup_order", 10, {}, { text: "r".repeat(2000) })] });
  fitSnapshotExtras([{ case: { rules: [] }, snapshot: run } as unknown as Parameters<typeof fitSnapshotExtras>[0][number]], 10);
  expect(run.toolInventory).toBe("shed");
  expect(evaluateRule({ kind: "calls", order: "same", extra: "forbid", calls: [{ name: "lookup_order" }] } as Rule, run).reason).toContain("storage limit");
});

test("a conversation that takes too long to compare is unreadable, not a frozen daemon", () => {
  const calls = Array.from({ length: 60 }, (_, at): SnapshotSpan => ({ id: `c${at}`, run_id: "run", parent_span_id: "root", name: "chat", span_type: "LLM_GENERATION", status: "OK", input_payload: null, output_payload: "ok", start_time_ms: 10 + at, end_time_ms: 11 + at,
    attributes: JSON.stringify({ "ai.operationId": "ai.generateText.doGenerate", "ai.prompt.messages": JSON.stringify([...Array.from({ length: 800 }, () => ({ role: "user", content: "hi" })), { role: "user", content: `last ${at}` }]) }) }));
  const root: SnapshotSpan = { id: "root", run_id: "run", parent_span_id: null, name: "agent", span_type: "AGENT_ROOT", status: "OK", input_payload: "hi", output_payload: "Done", start_time_ms: 1, end_time_ms: 100, attributes: "{}" };
  const started = performance.now(), found = snapshotRun({ id: "run", name: "run" }, [root, ...calls]).context;
  expect(found?.messages.status).toBe("unreadable"); expect(performance.now() - started).toBeLessThan(3000);
});

let reply: (count: number) => Partial<RuleResult> = () => ({}), asked = 0;
const verdict = async (asked_: unknown): Promise<RuleResult> => ({ status: "inconclusive", source: "llm", evaluatorVersion: evaluatorVersion(asked_ as Rule), score: null, reason: "", actual: null, expected: asked_, spanIds: [], redacted: false, truncated: false, ...reply(++asked) });
const joined = daemon({ judge: verdict, hooks: { consent: () => verdict } });
describe("retrying unfinished judge checks", () => {
  const written = rule({ evidence: {} }), consent = { judgeConsent: { maxCalls: 10, maxCostUsd: 1 } };
  const met: Partial<RuleResult> = { status: "pass", score: 1, sent: true, requirements: [{ id: "policy", met: "yes", note: "Fine" }, { id: "once", met: "yes", note: "Fine" }] } as Partial<RuleResult>;
  test.each(["Call limit reached before this check", "Cost limit reached before this check", "Model judge provider returned HTTP 429", "Model judge timed out after 90 seconds", "Model judge provider key is not configured"])("asks again after: %s", async reason => {
    asked = 0; reply = count => count === 1 ? met : { reason };
    joined.run("a"); const first = joined.dataset([{ rules: [written] }, { rules: [written] }]), before = await joined.grade(first, ["a", "a"], "Judged", consent);
    expect(hasUnfinishedChecks(before)).toBe(true);
    expect((await joined.api(`/experiments/${before.id}/regrade-plan?mode=unfinished`)).body.judge).toMatchObject({ calls: 1, targets: [{ provider: "openai" }] });
    reply = () => met;
    const after = await joined.regrade(before.id, first.version, { mode: "unfinished", ...consent });
    expect([after.verdict, asked]).toEqual(["pass", 3]);
    // The kept answer was sent and paid for in the first experiment.
    expect(after.results[0].checks[0].sent).toBeUndefined(); expect(after.results[1].checks[0].sent).toBe(true);
  });
  test("does not ask again when the judge could not tell, or when the saved evidence can never reach it", async () => {
    reply = () => ({ ...met, status: "inconclusive", score: .5 }); joined.run("a");
    expect(hasUnfinishedChecks(await joined.grade(joined.dataset([{ rules: [written] }]), ["a"], "Judged", consent))).toBe(false);
    reply = () => ({ reason: "This case has no answer" });
    const general = await joined.grade(joined.dataset([{ rules: [{ kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Fine?", threshold: 1, evidence: {} }] }]), ["a"], "General", consent);
    expect(hasUnfinishedChecks(general)).toBe(false);
  });
});
