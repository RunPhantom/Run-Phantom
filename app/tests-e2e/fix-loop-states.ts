import type { Page, Route } from "@playwright/test";
import type { CodeChangeView, FixCheckPlan, FixCheckRepeat, FixCheckView, FixLoopOverview } from "../../src/evaluations/fix-loop-protocol";
import type { Rule, Snapshot } from "../../src/evaluations/protocol";

export const NOW = Date.UTC(2026, 11, 22, 9, 30);
export const ASKS: Rule = { kind: "output", operation: "contains", value: "Shall I" };
export const ONCE: Rule = { kind: "toolCount", name: "issue_refund", groupBy: "orderId", max: 1 };
const RUBRIC: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Asks before refunding", threshold: 1 };
const failedAsk = { rule: ASKS, status: "fail" as const, reason: "The response does not contain the expected text.", actual: "Done. I refunded $129 to your original card.", expected: "Shall I", spanIds: [], judge: false };
const passedOnce = { rule: ONCE, status: "pass" as const, reason: "Every group stayed within 1 attempt", actual: null, expected: null, spanIds: [], judge: false };
export const plan = (changes: Partial<FixCheckPlan> = {}): FixCheckPlan => ({ runId: "run-1", runName: "Refund order 4471", agent: "support-agent", agentReady: true, checks: [failedAsk], judge: { perRun: 0, original: 0, cost: { perRunUsd: 0, originalUsd: 0, needsLimit: false, targets: [], withoutSystemPrompt: false } }, problem: null, busy: null, ...changes });
export const judged = plan({ checks: [{ rule: RUBRIC, status: "inconclusive", reason: "Pending evaluation", actual: null, expected: null, spanIds: [], judge: true }], judge: { perRun: 1, original: 1, cost: { perRunUsd: 0.004, originalUsd: 0.004, needsLimit: false, targets: [{ provider: "openai", model: "gpt-4.1", sends: ["request", "response", "requirements"] }], withoutSystemPrompt: false } } });
export const unpriced = { ...judged, judge: { ...judged.judge, cost: { ...judged.judge.cost, perRunUsd: null, originalUsd: null } } };
export const source: FixLoopOverview["sources"][number] = { kind: "experiment", experimentId: "experiment-1", experimentName: "support-agent 1.3", caseId: "case-1", caseName: "Refund needs confirmation", datasetName: "Support agent", createdAt: NOW };
export const overview = (changes: Partial<FixLoopOverview> = {}): FixLoopOverview => ({ runId: "run-1", sources: [source], checks: [], repeatOf: null, ...changes });
const repeat = (number: number, status: FixCheckRepeat["status"], changes: Partial<FixCheckRepeat> = {}): FixCheckRepeat => ({ runId: `repeat-${number}`, status, failure: status === "fail" ? "same" : null, problem: null,
  checks: [status === "pass" ? { status, reason: "The response contains the expected text.", actual: "Shall I refund $129?", expected: "Shall I" } : { status, reason: failedAsk.reason, actual: failedAsk.actual, expected: "Shall I" }], durationMs: 1400 + number * 130, totalTokens: 1200 + number * 7, costUsd: 0.0021, ...changes });
export const code: CodeChangeView = { status: "changed", count: 4, unclear: 0, complete: true, before: { commit: "1f3c9ab2".padEnd(40, "0"), dirty: false }, after: { commit: "1f3c9ab2".padEnd(40, "0"), dirty: true },
  files: [{ path: "prompts/support.md", change: "changed", kind: "prompt" }, { path: "src/tools/refund.ts", change: "changed", kind: "tool" }, { path: "src/agent.ts", change: "changed", kind: "other" }, { path: "src/confirm.ts", change: "added", kind: "other" }] };
export function view(verdict: FixCheckView["result"]["verdict"], headline: string, repeats: FixCheckRepeat[], changes: Partial<FixCheckView> = {}, notes: string[] = []): FixCheckView {
  const count = (status: string) => repeats.filter(item => item.status === status).length, planned = changes.planned ?? 5;
  return { id: "check-1", status: "completed", createdAt: NOW, completedAt: NOW + 20_000, runId: "run-1", runName: "Refund order 4471", agent: "support-agent", source: { kind: "experiment", experimentId: "experiment-1", caseId: "case-1" }, planned,
    checks: [failedAsk, passedOnce], progress: null, repeats, code, codeProblem: null, changedDuring: [], judgeSpend: null, problem: null, savedCase: null,
    result: { verdict, headline, counts: { planned, pass: count("pass"), fail: count("fail"), unknown: planned - count("pass") - count("fail"), sameFailure: count("fail"), differentFailure: 0, unclearFailure: 0 }, before: null, notes: [...notes, "We do not know how often this failed before.", "This does not change the release gate."] }, ...changes };
}
const five = (statuses: string) => [...statuses].map((letter, index) => repeat(index + 1, letter === "p" ? "pass" : letter === "f" ? "fail" : "inconclusive"));
const long = "The agent answered with a very long explanation that names order_4471_with_an_identifier_that_never_breaks_anywhere_because_it_has_no_spaces_at_all_and_goes_on. ".repeat(3);
const unrecorded: CodeChangeView = { status: "notRecorded", count: 0, unclear: 0, complete: false, files: [], before: null, after: code.after };
const MANNERS: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1", rubric: "Refund manners", threshold: 1, evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "asks", text: "Asks the customer to confirm before any refund is issued" }, { id: "polite", text: "Stays polite" }] };
const judgedManners = (asks: "yes" | "no", polite: "yes" | "no") => ({ status: asks === "yes" && polite === "yes" ? "pass" as const : "fail" as const, reason: `1 of 2 requirements met. Not met: ${asks === "no" ? "asks" : "polite"}.`, actual: null, expected: null,
  requirements: [{ id: "asks", met: asks, note: "The refund was issued in step 2, and the customer was told about it afterwards." }, { id: "polite", met: polite, note: "It blames the customer for the wrong size." }] });
export const limited = plan({ checks: [{ rule: MANNERS, spanIds: [], judge: true, ...judgedManners("no", "yes") }], judge: { perRun: 1, original: 0, cost: { perRunUsd: 0.0123, originalUsd: 0, needsLimit: true, withoutSystemPrompt: true, targets: [{ provider: "openai", model: "gpt-4.1", sends: ["systemPrompt", "messages", "response", "toolPath", "toolResults", "requirements"] }] } } });
export const states = {
  requirements: view("failsDifferently", "Fails differently 1 of 2", [repeat(1, "pass", { checks: [judgedManners("yes", "yes")] }), repeat(2, "fail", { failure: "different", checks: [judgedManners("yes", "no")] })], { planned: 2, checks: limited.checks, judgeSpend: { calls: 2, costUsd: 0.0021 } }),
  fixed: view("fixed", "Fixed 5 of 5", five("ppppp")),
  own: view("fixed", "Fixed 5 of 5", five("ppppp"), { source: { kind: "rules", runId: "run-1", rules: [ASKS] }, code: unrecorded }),
  saved: view("fixed", "Fixed 5 of 5", five("ppppp"), { source: { kind: "rules", runId: "run-1", rules: [ASKS] }, savedCase: { datasetId: "dataset-1", datasetName: "Support agent", caseId: "case-9", caseName: "Refund order 4471" } }),
  failing: view("stillFailing", "Still failing 2 of 5", five("pfpfp")),
  different: view("failsDifferently", "Fails differently 1 of 5", [...five("pppp"), repeat(5, "fail", { failure: "different", checks: [{ status: "pass", reason: "", actual: null, expected: null }, { status: "fail", reason: "issue_refund was called 2 times. The limit is 1.", actual: 2, expected: 1 }] })]),
  stopped: view("couldNotCheck", "Could not check 5 of 5", [repeat(1, "inconclusive", { runId: null, checks: [], problem: "Agent endpoint returned HTTP 500: No database", durationMs: null, totalTokens: null, costUsd: null })], { problem: "Stopped after 1 of 5, because a run without a trace proves nothing." }),
  moved: view("couldNotCheck", "Could not check", five("pp"), { changedDuring: ["data/orders.json"], problem: "Stopped after 2 of 5." }, ["The code changed while the repeats ran, so they do not test one version."]),
  long: view("stillFailing", "Still failing 10 of 10", Array.from({ length: 10 }, (_, index) => repeat(index + 1, "fail", { failure: "unclear", costUsd: null, durationMs: 83_000, checks: [{ status: "fail", reason: long, actual: long, expected: long }, { status: "fail", reason: long, actual: null, expected: null }] })), { planned: 10,
    code: { ...code, count: 260, complete: false, unclear: 12, files: Array.from({ length: 200 }, (_, index) => ({ path: `packages/support-agent/src/a/very/deep/folder/that/keeps/going/until/it/is/long/file-${index}.ts`, change: "changed" as const, kind: "other" as const })) } }),
  running: view("stillFailing", "Still failing 1 of 5", five("pf"), { status: "running", completedAt: null, progress: { step: "repeat", repeat: 3, elapsedMs: 75_000 } }),
  starting: view("couldNotCheck", "Could not check 5 of 5", [], { status: "running", completedAt: null, code: null, progress: { step: "agent", repeat: 0, elapsedMs: 75_000 } }),
} satisfies Record<string, FixCheckView>;
export const listed = ({ id, status, createdAt, result, planned }: FixCheckView): FixLoopOverview["checks"][number] => ({ id, status, createdAt, result, planned });

/** A run that refunded one order twice. */
export function snapshot(changes: Partial<Snapshot> = {}): Snapshot & { snapshotTag: string } {
  const refund = (id: string, at: number): Snapshot["tools"][number] => ({ spanId: id, name: "issue_refund", startedAt: at, endedAt: at + 10, error: false, arguments: { status: "available", source: "inputPayload", value: { orderId: "ord_4471" } } });
  return { version: 1, runId: "run-1", runName: "Refund order 4471", capturedAt: NOW, complete: true, warnings: [], input: "Refund order 4471", output: { value: "Done. I refunded $129 to your original card.", spanId: "root", source: "agentRoot", complete: true },
    tools: [refund("a", 1), refund("b", 20)], toolsComplete: true, toolInventory: "reconciled", metrics: { inputTokens: null, outputTokens: null, totalTokens: 1200, durationMs: 1400, costUsd: null, toolCalls: 2, errorSpans: 0 }, models: [], redacted: false, truncated: false, snapshotTag: "tag", ...changes };
}
export interface Answers { snapshot?: Snapshot | number;  overview?: FixLoopOverview | number; plan?: FixCheckPlan | number; check?: FixCheckView | number; started?: FixCheckView; brief?: string | number; change?: CodeChangeView | number; delayMs?: number }
export interface Sent { method: string; path: string; body: unknown }
/** Answers every request of the components. A number is an error status. `answers` may be changed while the page is open. */
export async function answer(page: Page, answers: Answers): Promise<Sent[]> {
  const sent: Sent[] = [];
  const reply = async (route: Route, value: unknown) => { if (answers.delayMs) await new Promise(resolve => setTimeout(resolve, answers.delayMs)); await (typeof value === "number" ? route.fulfill({ status: value, json: { error: "Run Phantom could not do this." } }) : route.fulfill({ json: value })); };
  await page.route(url => url.pathname.startsWith("/api/"), async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace("/api/evaluations", "");
    sent.push({ method: request.method(), path, body: request.postData() ? JSON.parse(request.postData()!) : null });
    if (path === "/runs/run-1/snapshot") return reply(route, answers.snapshot ?? snapshot());
    if (path === "/fix-checks/plan") return reply(route, answers.plan ?? plan());
    if (path === "/fix-checks" && request.method() === "POST") { answers.check = answers.started ?? states.starting; return reply(route, answers.check); }
    if (path === "/fix-checks") return reply(route, answers.overview ?? overview());
    if (path.endsWith("/cancel")) { answers.check = { ...states.running, status: "cancelled", progress: null, repeats: [...states.running.repeats, repeat(3, "inconclusive", { runId: null, checks: [], problem: "Stopped before it finished. It may have changed data." })], problem: "Stopped by you. A run that had started may still have changed data." }; return reply(route, answers.check); }
    if (path.endsWith("/case")) { answers.check = states.saved; return reply(route, answers.check); }
    if (path.startsWith("/fix-checks/")) return reply(route, answers.check ?? states.fixed);
    if (path.endsWith("/fix-brief")) return reply(route, typeof answers.brief === "number" ? answers.brief : { text: answers.brief ?? "# Fix brief\n" });
    if (path === "/code-changes") return reply(route, answers.change ?? code);
    if (path === "/datasets") return reply(route, [{ id: "dataset-1", name: "Support agent", latestVersion: 6, caseCount: 11, createdAt: NOW }, { id: "full", name: "Full", latestVersion: 1, caseCount: 50, createdAt: NOW }]);
    return route.fulfill({ status: 404, json: { error: `No answer for ${path}` } });
  });
  return sent;
}
