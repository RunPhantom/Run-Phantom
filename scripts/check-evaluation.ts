#!/usr/bin/env bun
import { writeFile } from "node:fs/promises";
import { strictEvidenceJson } from "../src/evaluations/evidence-reader/json";
import { readerLimits } from "../src/evaluations/evidence-reader/limits";
import { EVALUATION_VERSION, SNAPSHOT_VERSION, EVALUATION_LIMITS as L } from "../src/evaluations/protocol";
import { REPORT_FORMAT, MAX_REPORT_BYTES, evaluationReportJUnit, type EvaluationReport } from "../src/evaluations/report";
import { parseCapturedAgentDefinitions } from "../src/agent-definitions";
import { runVerdict } from "../src/evaluations/batch-fold";
import { isKnownVersion } from "../src/evaluations/evaluator-versions";
import { decideGate, removedSentence } from "../src/evaluations/gate";
import { parseJsonEvidence } from "../src/evaluations/json-evidence";
import { releaseReport, RELEASE_METRICS, type ReleaseLimits } from "../src/evaluations/release-report";

const HELP = `Usage: bun scripts/check-evaluation.ts --experiment ID [--baseline ID|approved] [--url http://127.0.0.1:5947] [--format json|junit|markdown] [--output FILE]
       [--max-duration-increase-ms N] [--max-token-increase N] [--max-cost-increase-usd N]

Checks a frozen experiment without rerunning agents or calling providers.
A limit applies to each case against a distinct baseline. Missing measurements fail the limit.
--baseline approved uses the baseline approved for the dataset on that daemon. A fresh CI machine has none.
Use nonnegative decimal values and whole tokens. Markdown omits free text and trace identities.
Exit 0 means the evidence gate and all limits passed.
Exit 1 means the gate failed. Exit 2 means no decision: only some cases were run, invalid arguments,
an incompatible comparison or an operational failure.
Without --output, the report is written to stdout. Diagnostics go to stderr.
See src/evaluations/release-gates.md for examples.`;

const APPROVED_REFUSALS: Readonly<Record<string, string>> = {
  noBaseline: "This dataset has no approved baseline on that daemon. Approve one there, or pass an experiment ID.",
  needsRegrade: "The approved baseline used other checks. Open the comparison in Run Phantom and regrade it first.",
  regrading: "The approved baseline is being graded again. Run this command again when that is finished.",
  needsConsent: "Regrading the approved baseline needs model judge calls. Open the comparison in Run Phantom to allow them.",
  candidateOutdated: "This experiment used an older revision or older checks than the baseline. Regrade it in Run Phantom first.",
};
function approvedId(report: unknown): string | undefined {
  const { comparison, evidence } = (report && typeof report === "object" ? report : {}) as Partial<EvaluationReport>;
  const id = comparison?.baselineId ?? evidence?.baselineId;
  return typeof id === "string" && id ? id : undefined;
}

async function readReport(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Daemon returned an empty response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REPORT_BYTES) throw new Error("Report exceeds 1 MiB");
      chunks.push(value);
    }
    try { return strictEvidenceJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), readerLimits({ maxDepth: 16 })); }
    catch { throw new Error("Daemon returned invalid JSON"); }
  } finally { await reader.cancel().catch(() => {}); }
}

function validReport(value: unknown, id: string, baseline?: string, metrics = false): value is EvaluationReport {
  const keys = (item: unknown, allowed: string[]): boolean => !!item && typeof item === "object" && !Array.isArray(item)
    && Object.keys(item).every(key => allowed.includes(key));
  const text = (item: unknown, max = 128): item is string => typeof item === "string" && item.length > 0 && item.length <= max;
  const count = (item: unknown): item is number => typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && item <= L.MAX_CASES;
  const status = (item: unknown) => item === "pass" || item === "fail" || item === "inconclusive";
  if (!keys(value, ["format", "experiment", "dataset", "summary", "gate", "cases", "comparison", "missing", "evidence", "changedRuns"])) return false;
  const report = value as EvaluationReport;
  if (report.format !== REPORT_FORMAT || !keys(report.experiment, ["id", "name", "status", "evaluationVersion", "snapshotVersion", "createdAt", "completedAt"])
    || !keys(report.dataset, ["id", "name", "version", "hash"]) || !keys(report.summary, ["total", "pass", "fail", "inconclusive", "passRate"])
    || !keys(report.gate, ["pass", "reasons", "decision"]) || !Array.isArray(report.cases) || report.cases.length > L.MAX_CASES) return false;
  const experiment = report.experiment, dataset = report.dataset, summary = report.summary;
  if (experiment.id !== id || !text(experiment.name) || !["queued", "running", "completed", "cancelled"].includes(experiment.status)
    || experiment.evaluationVersion !== EVALUATION_VERSION || experiment.snapshotVersion !== SNAPSHOT_VERSION
    || !Number.isFinite(experiment.createdAt) || !(experiment.completedAt === null || Number.isFinite(experiment.completedAt))) return false;
  if (!text(dataset.id) || !text(dataset.name) || !text(dataset.hash) || !Number.isSafeInteger(dataset.version) || dataset.version < 1) return false;
  if (![summary.total, summary.pass, summary.fail, summary.inconclusive].every(count) || !validMissing(report.missing) || !validChanged(report) || summary.total !== report.cases.length + (report.missing?.length ?? 0)
    || summary.total !== summary.pass + summary.fail + summary.inconclusive || summary.passRate !== (summary.total ? summary.pass / summary.total : 0)) return false;
  if (typeof report.gate.pass !== "boolean" || !Array.isArray(report.gate.reasons) || report.gate.reasons.length > 16
    || !report.gate.reasons.every(reason => text(reason, L.MAX_REASON)) || report.gate.pass !== (report.gate.reasons.length === 0)) return false;
  const ids = new Set<string>();
  const observed = { pass: 0, fail: 0, inconclusive: report.missing?.length ?? 0 };
  for (const { id } of report.missing ?? []) { if (ids.has(id)) return false; ids.add(id); }
  for (const result of report.cases) {
    if (!keys(result, ["id", "name", "runId", "status", "checks", "agentDefinitions"]) || !text(result.id) || ids.has(result.id) || !text(result.name) || !text(result.runId)
      || !status(result.status) || !Array.isArray(result.checks) || result.checks.length > L.MAX_RULES) return false;
    if (result.agentDefinitions !== undefined) {
      try { parseCapturedAgentDefinitions(result.agentDefinitions); } catch { return false; }
    }
    ids.add(result.id); observed[result.status]++;
    for (const check of result.checks) {
      if (!keys(check, ["status", "source", "evaluatorVersion", "reason"]) || !status(check.status)
        || !isKnownVersion(check)
        || !text(check.reason, L.MAX_REASON)) return false;
    }
    if (result.status === "pass" && (!result.checks.length || !result.checks.every(check => check.status === "pass"))) return false;
  }
  if (observed.pass !== summary.pass || observed.fail !== summary.fail || observed.inconclusive !== summary.inconclusive) return false;
  if (report.gate.decision !== undefined || report.evidence !== undefined || report.missing !== undefined) return validDecision(report, id, baseline);
  if (baseline === undefined) { if (report.comparison !== null) return false; }
  else {
    const comparison = report.comparison;
    if (!keys(comparison, ["baselineId", "candidateId", "summary", ...(metrics ? ["metrics"] : [])]) || !comparison || comparison.baselineId !== baseline || comparison.candidateId !== id
      || !keys(comparison.summary, ["regressions", "improvements", "unchanged", "inconclusive"])) return false;
    const counts = comparison.summary;
    if (![counts.regressions, counts.improvements, counts.unchanged, counts.inconclusive].every(count)
      || counts.regressions + counts.improvements + counts.unchanged + counts.inconclusive !== summary.total) return false;
    if (report.gate.pass && (counts.regressions || counts.inconclusive)) return false;
  }
  return !report.gate.pass || experiment.status === "completed" && experiment.completedAt !== null && summary.total > 0 && summary.pass === summary.total;
}

function validChanged({ changedRuns, cases }: EvaluationReport): boolean {
  if (changedRuns === undefined) return true;
  const graded = new Set(cases.map(item => item.runId));
  return Array.isArray(changedRuns) && changedRuns.length > 0 && new Set(changedRuns).size === changedRuns.length && changedRuns.every(id => graded.has(id));
}
function validMissing(value: EvaluationReport["missing"]): boolean {
  return value === undefined || Array.isArray(value) && value.length > 0 && value.length <= L.MAX_CASES && value.every(item => !!item && typeof item === "object"
    && Object.keys(item).filter(key => key !== "detail").sort().join() === "id,name,reason" && [item.id, item.name].every(text => typeof text === "string" && text.length > 0 && text.length <= 128)
    && ["newCase", "noRun", "notSelected"].includes(item.reason) && (item.detail === undefined || typeof item.detail === "string" && item.detail.length > 0 && item.detail.length <= L.MAX_REASON));
}
/** A decision made from evidence is trusted only when the same evidence, which must describe the same cases, gives it again. */
function validDecision(report: EvaluationReport, id: string, baseline?: string): boolean {
  const { gate, evidence, comparison } = report;
  if (comparison !== null) {
    const sides = comparison && typeof comparison === "object" && !Array.isArray(comparison) && Object.keys(comparison).sort().join() === "baselineId,candidateId,summary"
      && comparison.summary && Object.keys(comparison.summary).sort().join() === "improvements,inconclusive,regressions,unchanged"
      && Object.values(comparison.summary).every(value => Number.isSafeInteger(value) && value >= 0 && value <= L.MAX_CASES);
    if (!sides || comparison.baselineId !== baseline || comparison.candidateId !== id) return false;
  }
  if (gate.decision === "noDecision" && !gate.pass) return true;
  if (!evidence) return false;
  const result = decideGate(evidence);
  if (evidence.baselineId !== (baseline ?? null) || result.decision !== gate.decision || gate.pass !== (result.decision === "passes")
    || JSON.stringify(result.reasons) !== JSON.stringify(gate.reasons)) return false;
  const described = new Map(evidence.cases.map(item => [item.caseId, item])), missing = new Map((report.missing ?? []).map(item => [item.id, item.reason]));
  if (described.size !== report.cases.length + missing.size || [...report.cases, ...report.missing ?? []].some(item => !described.has(item.id))) return false;
  // A batch is decided by all its passes, and this report lists the results of one.
  if (evidence.passes > 1) return true;
  return report.cases.every(item => { const [run] = described.get(item.id)!.runs; return run !== undefined && runVerdict(run) === item.status; })
    && [...missing].every(([caseId, reason]) => described.get(caseId)!.state === (reason === "notSelected" ? "notSelected" : "noRun"));
}

export async function checkEvaluation(args: string[]): Promise<number> {
  try {
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) { console.log(HELP); return 0; }
    const values: Record<string, string> = {};
    const allowed = ["--experiment", "--baseline", "--url", "--format", "--output", ...RELEASE_METRICS.map(item => item.flag)];
    for (let i = 0; i < args.length; i += 2) {
      const flag = args[i];
      if (!allowed.includes(flag) || Object.hasOwn(values, flag) || !args[i + 1] || args[i + 1].startsWith("--")) throw new Error("Invalid or duplicate argument. Use --help for usage.");
      values[flag] = args[i + 1];
    }
    const id = values["--experiment"];
    if (!id || id.length > 128 || values["--baseline"]?.length > 128) throw new Error("--experiment and optional --baseline must be IDs up to 128 characters");
    const format = values["--format"] ?? "json";
    if (format !== "json" && format !== "junit" && format !== "markdown") throw new Error("--format must be json, junit or markdown");
    const limits: ReleaseLimits = {};
    for (const { flag, key } of RELEASE_METRICS) {
      const raw = values[flag];
      if (raw === undefined) continue;
      const value = /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) && raw.length <= 64 ? parseJsonEvidence(raw) : null;
      if (typeof value !== "number" || !Number.isFinite(value) || key === "totalTokens" && !Number.isSafeInteger(value)) {
        throw new Error(`${flag} requires a nonnegative decimal value. Tokens must be whole numbers.`);
      }
      limits[key] = value;
    }
    const baseline = values["--baseline"], hasLimits = Object.keys(limits).length > 0;
    if (hasLimits && !baseline) throw new Error("Metric limits require --baseline");
    const metrics = !!baseline && (format === "markdown" || hasLimits);
    if (baseline === id) throw new Error("Choose two different experiments for release comparisons");
    const base = new URL(values["--url"] ?? process.env.RUNPHANTOM_URL ?? "http://127.0.0.1:5947");
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== "/") throw new Error("--url must be an HTTP origin without credentials, path, query or fragment");
    const url = new URL(`/api/evaluations/experiments/${encodeURIComponent(id)}/report`, base);
    if (baseline) url.searchParams.set("baseline", baseline);
    if (metrics) url.searchParams.set("include", "metrics");
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (response.status === 409 && baseline === "approved") {
      const refusal = await readReport(response).catch(() => null), code = refusal && typeof refusal === "object" && "code" in refusal ? String(refusal.code) : "";
      throw new Error(`No decision. ${Object.hasOwn(APPROVED_REFUSALS, code) ? APPROVED_REFUSALS[code] : "The approved baseline cannot be compared with this experiment."}`);
    }
    if (!response.ok) throw new Error(`Evaluation report request failed (HTTP ${response.status}); check experiment and baseline compatibility`);
    const received = await readReport(response);
    // The daemon chooses the experiment behind "approved", and the evidence must then name one other than the candidate.
    const chosen = baseline === "approved" ? approvedId(received) : baseline;
    if (baseline === "approved" && (!chosen || chosen === id) || !validReport(received, id, chosen, metrics)) throw new Error("Daemon returned an invalid evaluation report");
    const release = format === "markdown" || hasLimits ? releaseReport(received, limits) : undefined;
    const report = release?.report ?? received;
    const output = format === "markdown" ? release!.markdown : format === "junit" ? evaluationReportJUnit(report) : `${JSON.stringify(report, null, 2)}\n`;
    if (Buffer.byteLength(output, "utf8") > MAX_REPORT_BYTES) throw new Error("Formatted report exceeds 1 MiB");
    if (values["--output"]) {
      try { await writeFile(values["--output"], output, { flag: "wx" }); }
      catch { throw new Error("Could not create the report file. Choose a new writable path."); }
    } else process.stdout.write(output);
    const removed = report.evidence?.removedCases ?? [];
    // Quoted on one line, so a case name cannot start a command for the CI log.
    if (removed.length) console.error(`${removedSentence(removed.length)}: ${removed.map(name => JSON.stringify(name)).join(", ")}`);
    const undecided = report.gate.decision === "noDecision";
    console.error(report.gate.pass ? "Evaluation gate passed." : undecided ? "No decision. See the report for the reason." : "Evaluation gate failed. See the report for details.");
    return report.gate.pass ? 0 : undecided ? 2 : 1;
  } catch (cause) {
    // Do not echo server bodies, credentials in URLs, or captured trace content to CI logs.
    console.error(cause instanceof Error ? cause.message.replace(/https?:\/\/\S+/g, "[URL]") : "Evaluation gate failed operationally");
    return 2;
  }
}

if (import.meta.main) process.exitCode = await checkEvaluation(process.argv.slice(2));
