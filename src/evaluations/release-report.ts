import { computeScoreAggregates } from "./aggregation";
import { decideGate, ESTIMATED_SIDES, OUTDATED, removedSentence } from "./gate";
import type { Comparison, Status } from "./protocol";
import { changedNote, reportCostNote, type EvaluationReport } from "./report";
import { EvaluationError, fields, object } from "./validation";
import { localDate } from "../local-date";

export const RELEASE_METRICS = [
  { key: "durationMs", label: "Duration (ms)", flag: "--max-duration-increase-ms" },
  { key: "totalTokens", label: "Tokens", flag: "--max-token-increase" },
  { key: "costUsd", label: "Cost (USD)", flag: "--max-cost-increase-usd" },
] as const;
export type ReleaseLimits = Partial<Record<typeof RELEASE_METRICS[number]["key"], number>>;
type Delta = Comparison["cases"][number]["deltas"];

// A report can cross a trust boundary before the CLI uses it to approve a release.
// Verify the exact case roster and recompute the summary from the paired statuses.
function pairedCases(report: EvaluationReport) {
  const comparison = report.comparison;
  const invalid = () => new EvaluationError("Invalid evaluation report comparison metrics", 409);
  if (!comparison || comparison.baselineId === comparison.candidateId || report.experiment.status !== "completed"
    || !Array.isArray(comparison.metrics) || comparison.metrics.length !== report.cases.length) throw invalid();
  const byId = new Map<string, { baseline: Status; deltas: Delta }>();
  for (const row of comparison.metrics) {
    fields(object(row), ["caseId", "baseline", "deltas"]);
    if (byId.has(row.caseId) || !["pass", "fail", "inconclusive"].includes(row.baseline)) throw invalid();
    fields(object(row.deltas), ["durationMs", "totalTokens", "costUsd", "costEstimated"]);
    if (row.deltas.costEstimated !== undefined && !ESTIMATED_SIDES.includes(row.deltas.costEstimated)) throw invalid();
    for (const { key } of RELEASE_METRICS) {
      const value = row.deltas[key];
      if (value !== null && (!Number.isFinite(value) || key === "totalTokens" && !Number.isSafeInteger(value))) throw invalid();
    }
    byId.set(row.caseId, row);
  }
  const counts = { regressions: 0, improvements: 0, unchanged: 0, inconclusive: 0 };
  const rows = report.cases.map(({ id, status }, index) => {
    const row = byId.get(id);
    if (!row) throw invalid();
    byId.delete(id);
    const change = row.baseline === "inconclusive" || status === "inconclusive" ? "inconclusive" :
      row.baseline === status ? "unchanged" : status === "pass" ? "improvements" : "regressions";
    counts[change]++;
    return { number: index + 1, change, deltas: row.deltas };
  });
  for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
    if (counts[key] !== comparison.summary[key]) throw invalid();
  }
  return rows;
}

function signed(value: number | null, compact = false): string {
  if (value === null) return "Unavailable";
  const displayed = compact ? Number(value.toPrecision(6)) : value;
  return (value > 0 ? "+" : "") + String(Number.isFinite(displayed) ? displayed : value);
}

const STATES = { met: "Met", notMet: "Not met", unknown: "Unknown" } as const;
/** For a report whose gate was decided from its evidence. The limits are part of that decision, so it is made again with them. */
function decidedReport(report: EvaluationReport, limits: ReleaseLimits) {
  const { summary, evidence } = report, result = evidence && report.gate.decision !== "noDecision" ? decideGate(evidence, limits) : null;
  const decision = result?.decision ?? "noDecision", reasons = result?.reasons ?? report.gate.reasons;
  const lines = [`Dataset revision ${report.dataset.version} · ${summary.pass} of ${summary.total} cases passed · ${summary.fail} failed · ${summary.inconclusive} inconclusive`];
  if (report.changedRuns?.length) lines.push("", changedNote(report.changedRuns));
  if (report.baselineFile) lines.push("", `Compared with the baseline file that was approved on ${localDate(report.baselineFile.approvedAt)}.`);
  if (evidence && evidence.passes > 1) lines.push("", `Each case ran ${evidence.passes} times. The requirements below count every run.`);
  if (evidence?.removedCases.length) lines.push("", `${removedSentence(evidence.removedCases.length)}. The JSON and JUnit reports name them.`);
  if (evidence && result?.requirements.length) {
    const position = new Map(evidence.cases.map((item, index) => [item.caseId, index + 1]));
    lines.push("", "| Requirement | State | Cases by position in the dataset |", "| --- | --- | --- |",
      ...result.requirements.map(({ label, state, caseIds }) => `| ${label} | ${STATES[state]} | ${caseIds.map(id => position.get(id)).join(", ") || "—"} |`));
  }
  const twoWays = reportCostNote(report);
  if (twoWays) lines.push("", twoWays);
  if (decision !== "passes") lines.push("", decision === "blocked" ? "This release is blocked. Inspect the frozen results locally." : "There is no decision, because the evidence cannot answer the question. Inspect the frozen results locally.");
  if (evidence?.problems.includes("outdated")) lines.push("", OUTDATED);
  const title = { passes: "PASS", blocked: "FAIL", noDecision: "NO DECISION" }[decision];
  return { report: { ...report, gate: { pass: decision === "passes", reasons, decision } }, markdown: [`## Run Phantom evaluation · **${title}**`, "", ...lines, ""].join("\n") };
}

/** Only fixed text, validated measurements and case ordinals enter Markdown. */
export function releaseReport(report: EvaluationReport, limits: ReleaseLimits = {}) {
  const { summary, comparison } = report;
  if (!Number.isSafeInteger(report.dataset.version) || report.dataset.version < 1 ||
    ![summary.total, summary.pass, summary.fail, summary.inconclusive].every(Number.isSafeInteger)) {
    throw new EvaluationError("Invalid release report counts", 409);
  }
  if (report.gate.decision !== undefined) return decidedReport(report, limits);
  const lines = [
    `Dataset revision ${report.dataset.version} · ${summary.pass} of ${summary.total} cases passed · ${summary.fail} failed · ${summary.inconclusive} inconclusive`,
  ];
  if (report.changedRuns?.length) lines.push("", changedNote(report.changedRuns));
  const reasons: string[] = [];
  if (comparison) {
    const rows = pairedCases(report);
    const counts = comparison.summary;
    lines.push("", "| Regressions | Improvements | Unchanged | Inconclusive |", "| ---: | ---: | ---: | ---: |",
      `| ${counts.regressions} | ${counts.improvements} | ${counts.unchanged} | ${counts.inconclusive} |`, "",
      "Changes are candidate minus baseline. Means and maxima use measured pairs only.", "",
      "| Metric | Measured | Mean change | Max change | Limit per case | Gate |", "| --- | ---: | ---: | ---: | ---: | --- |");
    const exceeded = new Set<number>(), missing = new Set<number>();
    for (const { key, label } of RELEASE_METRICS) {
      const stats = computeScoreAggregates(rows.map(row => row.deltas[key]));
      const limit = limits[key];
      let gate = "—";
      if (limit !== undefined) {
        if (!Number.isFinite(limit) || limit < 0 || key === "totalTokens" && !Number.isSafeInteger(limit)) throw new EvaluationError("Invalid release limit");
        for (const row of rows) {
          const value = row.deltas[key];
          if (value === null) missing.add(row.number);
          else if (value > limit) exceeded.add(row.number);
        }
        const over = stats.max !== null && stats.max > limit;
        const incomplete = !rows.length || stats.population.excluded > 0;
        if (over) reasons.push(`${label} exceeded the per-case increase limit of ${limit}.`);
        if (incomplete) reasons.push(`${label} lacks complete paired measurements.`);
        gate = over ? "Fail" : incomplete ? "Incomplete" : "Pass";
      }
      lines.push(`| ${label} | ${stats.population.finite}/${summary.total} | ${signed(stats.mean, true)} | ${signed(stats.max)} | ${limit ?? "—"} | ${gate} |`);
    }
    const twoWays = reportCostNote(report);
    if (twoWays) lines.push("", twoWays);
    const groups = [
      ["Regressed cases", rows.filter(row => row.change === "regressions").map(row => row.number)],
      ["Improved cases", rows.filter(row => row.change === "improvements").map(row => row.number)],
      ["Inconclusive pairs", rows.filter(row => row.change === "inconclusive").map(row => row.number)],
      ["Over limit", [...exceeded].sort((a, b) => a - b)],
      ["Missing measurements", [...missing].sort((a, b) => a - b)],
    ] as const;
    if (groups.some(([, ordinals]) => ordinals.length)) {
      lines.push("", "| Outcome | Cases in candidate report order |", "| --- | --- |");
      for (const [title, ordinals] of groups) if (ordinals.length) lines.push(`| ${title} | ${ordinals.join(", ")} |`);
    }
  } else if (Object.keys(limits).length) throw new EvaluationError("Release limits require a baseline");
  if (!report.gate.pass) lines.push("", "The experiment or its comparison failed the evidence gate. Inspect the frozen results locally.");
  const gate = { pass: report.gate.pass && !reasons.length, reasons: [...report.gate.reasons, ...reasons] };
  return {
    report: { ...report, gate },
    markdown: [`## Run Phantom evaluation · **${gate.pass ? "PASS" : "FAIL"}**`, "", ...lines, ""].join("\n"),
  };
}
