import type { CaseResult, Comparison, Experiment, RuleResult, Status } from "../../src/evaluations/protocol";

type Deltas = Comparison["cases"][number]["deltas"];
export interface CaseOptions { runId?: string; name?: string; tags?: string[]; tokens?: number | null; evaluatorVersion?: string }

function check(status: Status, evaluatorVersion: string): RuleResult {
  return { status, source: "code", evaluatorVersion, score: null, reason: "Checked", actual: null, expected: null, spanIds: [], redacted: false, truncated: false };
}
export function caseResult(caseId: string, status: Status, options: CaseOptions = {}): CaseResult {
  const { runId = `run-${caseId}`, name = `Case ${caseId}`, tags = [], tokens = 100, evaluatorVersion = "code:2" } = options;
  return {
    caseId, caseName: name, runId, inputMatch: "match", status, checks: [check(status, evaluatorVersion)],
    snapshot: {
      version: 1, runId, runName: "agent", capturedAt: 1, complete: true, warnings: [], input: "in",
      output: { value: "out", spanId: "root", source: "agentRoot", complete: true }, tools: [], toolsComplete: true,
      metrics: { inputTokens: null, outputTokens: null, totalTokens: tokens, durationMs: 10, costUsd: null, toolCalls: 0, errorSpans: 0 },
      models: [], redacted: false, truncated: false,
    },
    case: { id: caseId, name, input: "in", sourceRunId: null, sourceSpanId: null, sourceOutput: null, tags, rules: [{ kind: "json" }],
      sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null },
  };
}
export function experiment(id: string, results: CaseResult[], extra: Partial<Experiment> = {}): Experiment {
  const count = (status: Status) => results.filter(item => item.status === status).length;
  const pass = count("pass"), fail = count("fail"), inconclusive = count("inconclusive");
  return {
    evaluationVersion: 1, snapshotVersion: 1, id, name: id, datasetId: "dataset", datasetName: "Support agent", datasetVersion: 6, datasetHash: "hash-6",
    status: "completed", verdict: fail ? "fail" : inconclusive || !results.length ? "inconclusive" : "pass", createdAt: 1, completedAt: 2, results,
    summary: { total: results.length, pass, fail, inconclusive, passRate: results.length ? pass / results.length : 0 }, error: null, ...extra,
  };
}
/** One letter per case: p pass, f fail, i inconclusive. Runs are unique to the experiment. */
export function lettered(id: string, statuses: string, extra: Partial<Experiment> = {}, options: Record<number, CaseOptions> = {}): Experiment {
  const names: Record<string, Status> = { p: "pass", f: "fail", i: "inconclusive" };
  return experiment(id, [...statuses].map((letter, index) => caseResult(`c${index + 1}`, names[letter], { runId: `${id}-run-${index + 1}`, ...options[index + 1] })), extra);
}
/** Each entry holds the statuses of one pass. */
export function batch(id: string, passes: string[], minPassing = passes.length, extra: Partial<Experiment> = {}, options: Record<number, CaseOptions> = {}): Experiment[] {
  return passes.map((statuses, index) => lettered(`${id}-${index + 1}`, statuses, { batch: { id, pass: index + 1, passes: passes.length, minPassing }, ...extra }, options));
}
export const missing = (caseId: string, reason: "newCase" | "noRun" | "notSelected") => ({ caseId, caseName: `Case ${caseId}`, reason });
export const side = (...passes: Experiment[]) => ({ id: passes[0].id, passes });
export const measure = (left: CaseResult, right: CaseResult): Deltas => {
  const a = left.snapshot.metrics.totalTokens, b = right.snapshot.metrics.totalTokens;
  return { totalTokens: a === null || b === null ? null : b - a, durationMs: 0, costUsd: null };
};
/** One letter per check of one case. The stored status follows from them, as the service stores it. */
export function checked(caseId: string, letters: string, runId: string, tags: string[] = []): CaseResult {
  const statuses = [...letters].map((letter): Status => letter === "p" ? "pass" : letter === "f" ? "fail" : "inconclusive");
  const result = caseResult(caseId, statuses.includes("fail") ? "fail" : statuses.includes("inconclusive") ? "inconclusive" : "pass", { runId, tags });
  return { ...result, checks: statuses.map(status => ({ ...result.checks[0], status })), case: { ...result.case, rules: statuses.map(() => ({ kind: "json" as const })) } };
}
