import { parseCapturedAgentDefinitions } from "../agent-definitions";
import type { CapturedAgentDefinitions } from "../agent-definitions-protocol";
import { named } from "./judge";
import type { Comparison, Experiment, MissingReason, Rule, Status } from "./protocol";
import { hasAdditions } from "./batch-fold";
import type { ComparisonSide, MeasureCase } from "./compare-new-cases";
import { isSavedVersionKnown } from "./evaluator-versions";
import { costNote, decideGate, gateEvidence, noDecision, type GateEvidence, type GateResult } from "./gate";
import { EVALUATION_LIMITS as L } from "./protocol";
import { EvaluationError } from "./validation";
import { redactText } from "../verification/serialization";

export const REPORT_FORMAT = "runphantom-evaluation-report/v1" as const;
export const MAX_REPORT_BYTES = 1024 * 1024;

export interface EvaluationReport {
  format: typeof REPORT_FORMAT;
  experiment: { id: string; name: string; status: Experiment["status"]; evaluationVersion: number; snapshotVersion: number; createdAt: number; completedAt: number | null };
  dataset: { id: string; name: string; version: number; hash: string };
  summary: { total: number; pass: number; fail: number; inconclusive: number; passRate: number };
  /** `decision` is set when `evidence` decided. Without it, a gate that does not pass has failed. */
  gate: { pass: boolean; reasons: string[]; decision?: GateResult["decision"] };
  cases: Array<{ id: string; name: string; runId: string; status: Status; agentDefinitions?: CapturedAgentDefinitions; checks: Array<{
    status: Status; source: "code" | "llm"; evaluatorVersion: string; reason: string;
  }> }>;
  comparison: {
    baselineId: string; candidateId: string; summary: Comparison["summary"];
    metrics?: Array<Pick<Comparison["cases"][number], "caseId" | "baseline" | "deltas">>;
  } | null;
  /** Cases of the revision without a result. The summary counts them as inconclusive. */
  missing?: Array<{ id: string; name: string; reason: MissingReason; detail?: string }>;
  /** The facts behind a decision about more than one ordinary experiment, so that the command can decide again. */
  evidence?: GateEvidence;
  /** Set when the baseline came from a file in a repository. */
  baselineFile?: { approvedAt: string; approvedBy?: string; digest: string };
  /** Graded runs whose trace now holds other steps. The report still describes what was graded. */
  changedRuns?: string[];
}
export const changedNote = (runs: readonly string[]): string => `${runs.length === 1 ? "The trace of 1 run has" : `The traces of ${runs.length} runs have`} changed since this was graded. This result describes the steps from before. Start a new experiment to include the others.`;
export const reportCostNote = ({ evidence, comparison }: EvaluationReport): string | null => costNote(evidence?.cases ?? comparison?.metrics ?? []);
/** Both sides with every pass of their batches. */
export interface ReportEvidence { candidate: ComparisonSide; baseline: ComparisonSide | null; measure: MeasureCase }

function label(value: string, max: number = L.MAX_NAME): string {
  return redactText(value).slice(0, max);
}

/** Gate reasons that the individual case results already show. */
function caseReasons({ fail, inconclusive }: EvaluationReport["summary"]): string[] {
  return [...(fail ? [`${fail} case(s) failed.`] : []), ...(inconclusive ? [`${inconclusive} case(s) have inconclusive evidence.`] : [])];
}

const HIDDEN_CHANGES_DECISION = "Text that had to be hidden changes this decision, so there is none.";
/** Tags and names leave this machine with the report, so the decision is made from what the reader can see too. */
function decideFromReport(source: ReportEvidence): { evidence: GateEvidence; result: GateResult } {
  const full = gateEvidence(source.candidate, source.baseline, source.measure);
  const evidence: GateEvidence = { ...full, baselineId: full.baselineId && label(full.baselineId),
    policy: { ...full.policy, mustPassTags: full.policy.mustPassTags.map(tag => label(tag)) },
    cases: full.cases.map(item => ({ ...item, caseId: label(item.caseId), caseName: label(item.caseName), tags: item.tags && item.tags.map(tag => label(tag)) })),
    removedCases: full.removedCases.map(name => label(name)) };
  const result = decideGate(evidence);
  return { evidence, result: decideGate(full).decision === result.decision ? result : noDecision(HIDDEN_CHANGES_DECISION) };
}

/** A verdict on several requirements names those that were not met. One on a single requirement says only "Not met.". */
function onlyRequirement(rule: Rule | undefined): string {
  return rule?.kind === "rubric" && rule.requirements?.length === 1 ? named("Requirement", [rule.requirements[0].text]) : "";
}

/** Project frozen results; raw inputs, outputs, expectations and model explanations stay out of CI artifacts. */
export function createEvaluationReport(experiment: Experiment, comparison?: Comparison, baseline?: Experiment, source?: ReportEvidence): EvaluationReport {
  if (experiment.results.length > L.MAX_CASES || experiment.results.some(result => result.checks.length > L.MAX_RULES)) {
    throw new EvaluationError("Experiment exceeds report limits", 413);
  }
  if (comparison && (comparison.candidateId !== experiment.id || comparison.datasetHash !== experiment.datasetHash)) {
    throw new EvaluationError("Report comparison does not match this experiment", 409);
  }
  const cases: EvaluationReport["cases"] = experiment.results.map(result => {
    const checks = result.checks.map((check, index) => ({
      status: check.status,
      source: check.source,
      evaluatorVersion: label(check.evaluatorVersion, 64),
      reason: check.source !== "llm" ? label(check.reason, L.MAX_REASON)
        : check.requirements ? label(check.reason + (check.status === "pass" ? "" : onlyRequirement(result.case.rules[index])), L.MAX_REASON)
          : "Advisory model judgment; inspect its explanation in the local workspace.",
    }));
    // A missing check must not disappear behind a persisted aggregate verdict.
    const complete = result.inputMatch === "match" && result.snapshot.complete && checks.length > 0 && checks.length === result.case.rules.length;
    const status: Status = result.status === "fail" || checks.some(check => check.status === "fail") ? "fail"
      : complete && result.status === "pass" && checks.every(check => check.status === "pass") ? "pass" : "inconclusive";
    const projected = { id: label(result.caseId), name: label(result.caseName), runId: label(result.runId), status, checks } as EvaluationReport["cases"][number];
    if (result.snapshot.agentDefinitions !== undefined) {
      try { projected.agentDefinitions = parseCapturedAgentDefinitions(result.snapshot.agentDefinitions); }
      catch { throw new EvaluationError("Frozen definition provenance is invalid", 409); }
    }
    return projected;
  });
  const missing = experiment.partial?.missing ?? [];
  const summary = { total: cases.length + missing.length, pass: 0, fail: 0, inconclusive: missing.length, passRate: 0 };
  for (const result of cases) summary[result.status]++;
  summary.passRate = summary.total ? summary.pass / summary.total : 0;
  const reasons: string[] = [];
  if (experiment.status !== "completed") reasons.push("Experiment has not completed.");
  if (!summary.total) reasons.push("Experiment has no evaluated cases.");
  reasons.push(...caseReasons(summary));
  if (summary.total !== experiment.summary.total) reasons.push("Stored case count does not match the frozen results.");
  if (experiment.error) reasons.push("Experiment records an execution error; inspect it in the local workspace.");
  if (experiment.verdict !== "pass" && !summary.fail && !summary.inconclusive) reasons.push("Experiment does not have a passing machine verdict.");
  if (comparison?.summary.regressions) reasons.push(`${comparison.summary.regressions} regression(s) against the baseline.`);
  if (comparison?.summary.inconclusive) reasons.push("Baseline comparison contains inconclusive cases.");
  const report: EvaluationReport = {
    format: REPORT_FORMAT,
    experiment: { id: label(experiment.id), name: label(experiment.name), status: experiment.status,
      evaluationVersion: experiment.evaluationVersion, snapshotVersion: experiment.snapshotVersion,
      createdAt: experiment.createdAt, completedAt: experiment.completedAt },
    dataset: { id: label(experiment.datasetId), name: label(experiment.datasetName), version: experiment.datasetVersion, hash: label(experiment.datasetHash) },
    summary, gate: { pass: reasons.length === 0, reasons }, cases,
    comparison: comparison ? { baselineId: label(comparison.baselineId), candidateId: label(comparison.candidateId), summary: { ...comparison.summary } } : null,
  };
  if (missing.length) report.missing = missing.map(({ caseId, caseName, reason, detail }) => ({ id: label(caseId), name: label(caseName), reason, ...(detail ? { detail: label(detail, L.MAX_REASON) } : {}) }));
  const sides = source ? [source.candidate, ...source.baseline ? [source.baseline] : []] : [{ passes: [experiment] }];
  const added = sides.some(({ passes }) => passes.some(item => hasAdditions(item) || item.results.some(result => !result.checks.every(isSavedVersionKnown))));
  let decided: ReturnType<typeof decideFromReport> | null = null;
  try { if (source) decided = decideFromReport(source); } catch { /* Evidence that cannot be read decides nothing. */ }
  // Two ordinary experiments keep the report they always had, unless its answer would differ from the one gate. A run on both
  // sides needs the evidence as well, because the two statuses alone would read as "unchanged".
  if (added || decided?.evidence.cases.some(item => item.sameRun) || decided && (decided.result.decision === "passes") !== report.gate.pass || decided?.result.decision === "noDecision") {
    const { decision, reasons } = decided?.result ?? noDecision("The evidence for this decision could not be read.");
    report.gate = { pass: decision === "passes", reasons, decision };
    if (decided) report.evidence = decided.evidence;
  } else if (baseline) {
    if (!comparison || !report.comparison || baseline.id !== comparison.baselineId || baseline.id === experiment.id ||
      baseline.datasetHash !== comparison.datasetHash || baseline.datasetId !== experiment.datasetId || baseline.datasetVersion !== experiment.datasetVersion ||
      baseline.evaluationVersion !== experiment.evaluationVersion || baseline.snapshotVersion !== experiment.snapshotVersion ||
      baseline.status !== "completed" || !Number.isFinite(baseline.completedAt) || experiment.status !== "completed" || !Number.isFinite(experiment.completedAt) ||
      baseline.error || baseline.summary.total !== cases.length || baseline.results.length !== cases.length) {
      throw new EvaluationError("A release comparison requires a distinct completed baseline with intact evidence", 409);
    }
    // Resolve statuses through the same strict projection used for the candidate.
    const prior = new Map(createEvaluationReport(baseline).cases.map(item => [item.id, item.status]));
    report.comparison.metrics = comparison.cases.map(item => {
      const caseId = label(item.caseId);
      if (prior.get(caseId) !== item.baseline) throw new EvaluationError("Baseline case evidence is inconsistent", 409);
      const { durationMs, totalTokens, costUsd, costEstimated } = item.deltas;
      return { caseId, baseline: item.baseline, deltas: { durationMs, totalTokens, costUsd, ...(costEstimated ? { costEstimated } : {}) } };
    });
  }
  if (Buffer.byteLength(JSON.stringify(report), "utf8") > MAX_REPORT_BYTES) throw new EvaluationError("Evaluation report exceeds 1 MiB", 413);
  return report;
}

export function xml(value: string): string {
  // XML 1.0 excludes most C0 controls, lone surrogates, U+FFFE and U+FFFF.
  return Array.from(value, char => {
    const point = char.codePointAt(0)!;
    return point === 9 || point === 10 || point === 13 || point >= 0x20 && point <= 0xd7ff || point >= 0xe000 && point <= 0xfffd || point >= 0x10000 && point <= 0x10ffff ? char : "\uFFFD";
  }).join("").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function evaluationReportJUnit(report: EvaluationReport): string {
  const shown = caseReasons(report.summary);
  const gateReasons = report.gate.reasons.filter(reason => !shown.includes(reason));
  const extraGate = !report.gate.pass && gateReasons.length > 0, twoWays = reportCostNote(report);
  const tests = report.summary.total + Number(extraGate);
  const errors = report.summary.inconclusive + Number(extraGate);
  const missing: Record<MissingReason, string> = { newCase: "This case was added later and has no run yet.", noRun: "No run was given for this case.", notSelected: "This case was left out." };
  const body = report.cases.map(result => {
    const details = result.checks.filter(check => check.status !== "pass").map(check => `${check.evaluatorVersion}: ${check.reason}`).join("\n");
    const problem = result.status === "pass" ? "" : result.status === "fail"
      ? `<failure message="Evaluation failed">${xml(details || "The frozen case failed.")}</failure>`
      : `<error message="Inconclusive evidence">${xml(details || "The frozen case lacks sufficient evidence.")}</error>`;
    const provenance = result.agentDefinitions === undefined ? "" : `<properties><property name="runphantom.agent-definitions" value="${xml(JSON.stringify(parseCapturedAgentDefinitions(result.agentDefinitions)))}"/></properties>`;
    return `    <testcase name="${xml(result.name)}" classname="${xml(report.dataset.name)}">${provenance}${problem}</testcase>`;
  });
  for (const { name, reason, detail } of report.missing ?? []) body.push(`    <testcase name="${xml(name)}" classname="${xml(report.dataset.name)}"><error message="No result">${detail ? xml(detail) : missing[reason]}</error></testcase>`);
  if (extraGate) body.push(`    <testcase name="Experiment quality gate" classname="Run Phantom"><error message="${report.gate.decision === "blocked" ? "Release gate blocked" : "Quality gate incomplete"}">${xml([...gateReasons, ...(twoWays ? [twoWays] : [])].join("\n"))}</error></testcase>`);
  const attributes = `tests="${tests}" failures="${report.summary.fail}" errors="${errors}" skipped="0"`;
  const result = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites ${attributes}>`,
    `  <testsuite name="${xml(report.experiment.name)}" ${attributes}>`,
    "    <properties>",
    ...Object.entries({ experiment: report.experiment.id, dataset: report.dataset.id, revision: report.dataset.version,
      datasetHash: report.dataset.hash, evaluationVersion: report.experiment.evaluationVersion, snapshotVersion: report.experiment.snapshotVersion,
      gate: report.gate.decision === "noDecision" ? "none" : report.gate.pass ? "pass" : "fail", ...(report.comparison ? { baseline: report.comparison.baselineId } : {}),
      ...(report.evidence?.removedCases.length ? { removedCases: JSON.stringify(report.evidence.removedCases) } : {}), ...(report.changedRuns?.length ? { changedRuns: JSON.stringify(report.changedRuns), note: changedNote(report.changedRuns) } : {}), ...(twoWays ? { costNote: twoWays } : {}) })
      .map(([key, value]) => `      <property name="${key}" value="${xml(String(value))}"/>`),
    "    </properties>", ...body, "  </testsuite>", "</testsuites>", "",
  ].join("\n");
  if (Buffer.byteLength(result, "utf8") > MAX_REPORT_BYTES) throw new EvaluationError("JUnit report exceeds 1 MiB", 413);
  return result;
}
