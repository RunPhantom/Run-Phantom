import { countRuns, runsNeeded, runsVerdict, type RunRecord } from "../../../../src/evaluations/batch-fold";
import type { GateEvidence } from "../../../../src/evaluations/gate";
import type { CaseResult, Comparison, ExperimentSummary, Rule, Status } from "../../../../src/evaluations/protocol";
import type { LocalRuntime } from "../connect/connect-snippets";

export const CHECK_GROUPS = ["response", "tools", "limits", "judge", "code"] as const;
export type CheckGroup = typeof CHECK_GROUPS[number];
export const GROUP_LABELS: Readonly<Record<CheckGroup, string>> = { response: "Response", tools: "Tools", limits: "Limits", judge: "Judge", code: "Your code" };

export function checkGroup(rule: Rule | undefined): CheckGroup {
  switch (rule?.kind) {
    case "tools": case "toolCount": case "toolArgument": case "calls": case "toolInput": return "tools";
    case "budget": case "errors": case "limit": return "limits";
    case "rubric": return "judge";
    case "reported": return "code";
    case "value": case "shape": return rule.from.in === "toolArgument" || rule.from.in === "toolResult" ? "tools" : "response";
    default: return "response";
  }
}

export interface GroupCell { status: Status; failed: number; unknown: number; total: number }
/** Null when the case has no check of this kind. */
export function groupCell({ checks, case: { rules } }: Pick<CaseResult, "checks" | "case">, group: CheckGroup): GroupCell | null {
  const own = checks.filter((_, index) => checkGroup(rules[index]) === group);
  if (!own.length) return null;
  const failed = own.filter(check => check.status === "fail").length, unknown = own.filter(check => check.status === "inconclusive").length;
  return { status: failed ? "fail" : unknown ? "inconclusive" : "pass", failed, unknown, total: own.length };
}
export function cellText({ status, failed, unknown, total }: GroupCell): string {
  if (total === 1) return status === "pass" ? "Passed" : status === "fail" ? "Failed" : "Could not check";
  return status === "fail" ? `${failed} of ${total} failed` : status === "inconclusive" ? `${unknown} of ${total} could not be checked` : `${total} passed`;
}

export interface CaseRow {
  caseId: string; caseName: string; tags: string[] | null; status: Status;
  /** Null when the case has no run in this experiment. */
  result: CaseResult | null; missing: "newCase" | "noRun" | "notSelected" | null;
  /** Why a run that was asked for could not be used. */
  detail?: string;
  /** One entry per pass of a batch. Null is a pass without a usable run. */
  runs: Array<Status | null>; needed: number;
}
const readRun = (run: RunRecord | undefined): Status | null => run === undefined ? null : typeof run === "string" ? run : run.includes("fail") ? "fail" : run.every(status => status === "pass") ? "pass" : "inconclusive";
/** Every case of the experiment in dataset order. With several passes the verdict comes from all of them, whichever pass is open. */
export function caseRows(results: readonly CaseResult[], missing: NonNullable<ExperimentSummary["partial"]>["missing"], evidence: GateEvidence | undefined): CaseRow[] {
  const facts = new Map(evidence?.cases.map(item => [item.caseId, item])), passes = evidence?.passes ?? 1;
  const row = (caseId: string, caseName: string, status: Status, result: CaseResult | null, reason: CaseRow["missing"]): CaseRow => {
    const item = facts.get(caseId), tags = item?.tags ?? result?.case.tags ?? null;
    if (!item || !evidence || passes === 1) return { caseId, caseName, tags, status, result, missing: reason, runs: [], needed: 1 };
    const needed = runsNeeded(item.tags, evidence.policy.mustPassTags, evidence);
    return { caseId, caseName, tags, status: runsVerdict({ ...countRuns(item.runs, passes), needed }), result, missing: reason, needed, runs: Array.from({ length: passes }, (_, index) => readRun(item.runs[index])) };
  };
  return [...results.map(result => row(result.caseId, result.caseName, result.status, result, null)), ...missing.map(({ caseId, caseName, reason, detail }) => ({ ...row(caseId, caseName, "inconclusive", null, reason), ...(detail ? { detail } : {}) }))];
}

const RANK: Readonly<Record<Status, number>> = { fail: 0, inconclusive: 1, pass: 2 };
export type SortKey = "tokens" | "cost" | "time";
const METRIC = { tokens: "totalTokens", cost: "costUsd", time: "durationMs" } as const;
export interface Sort { key: SortKey; descending: boolean }
export const measure = (row: CaseRow, key: SortKey) => row.result?.snapshot.metrics[METRIC[key]] ?? null;
export function sortRows(rows: readonly CaseRow[], sort: Sort | null, failuresFirst: boolean): CaseRow[] {
  if (!sort) return failuresFirst ? [...rows].sort((a, b) => RANK[a.status] - RANK[b.status]) : [...rows];
  return [...rows].sort((a, b) => {
    const left = measure(a, sort.key), right = measure(b, sort.key);
    // An unknown number is neither small nor large, so it stays last both ways.
    return left === null ? right === null ? 0 : 1 : right === null ? -1 : sort.descending ? right - left : left - right;
  });
}

export const CHANGES = ["regression", "stillFailing", "fixed", "stillPassing", "notCompared", "newCase"] as const;
export type Change = typeof CHANGES[number];
export const CHANGE_LABELS: Readonly<Record<Change, string>> = { regression: "Regressions", stillFailing: "Still failing", fixed: "Fixed", stillPassing: "Still passing", notCompared: "Could not compare", newCase: "New cases" };
export const CHANGE_LABEL: Readonly<Record<Change, string>> = { ...CHANGE_LABELS, regression: "Regression", newCase: "New case" };
export interface ChangedCase {
  caseId: string; caseName: string; change: Change; baseline: Status | null; candidate: Status;
  /** It failed before, and now it fails or may fail for another reason as well. */
  also: "new" | "unclear" | null;
  deltas: Comparison["cases"][number]["deltas"] | null;
}
export function changedCases({ cases, newCases = [] }: Comparison): ChangedCase[] {
  return [...cases.map(({ caseId, caseName, baseline, candidate, change, deltas, notExcused }): ChangedCase => ({ caseId, caseName, baseline, candidate, deltas, also: notExcused?.failure ?? null,
    change: change === "regression" ? "regression" : change === "improvement" ? "fixed" : change === "inconclusive" ? "notCompared" : candidate === "fail" ? "stillFailing" : "stillPassing" })),
  ...newCases.map(({ caseId, caseName, candidate }): ChangedCase => ({ caseId, caseName, baseline: null, candidate, deltas: null, also: null, change: "newCase" }))];
}
/** The first group that needs a person. */
export const firstChange = (cases: readonly ChangedCase[]): Change | "all" => (["regression", "stillFailing"] as const).find(change => cases.some(item => item.change === change)) ?? "all";
/** Where a link leads. Without a group, the group of its case. `hidden` and `missing` must be said, or another case would look like the linked one. */
export function linkedCase(cases: readonly ChangedCase[], caseId: string, wanted: Change | "all" | ""): { change: Change | "all"; hidden: ChangedCase | null; missing: boolean } {
  const linked = cases.find(item => item.caseId === caseId) ?? null, change = wanted || (linked?.change ?? firstChange(cases));
  return { change, hidden: linked && change !== "all" && linked.change !== change ? linked : null, missing: !!caseId && !linked };
}
/** Links made before these groups existed. */
export function readChange(value: string): Change | "all" | "" {
  return value === "improvement" ? "fixed" : value === "inconclusive" ? "notCompared" : value === "all" || (CHANGES as readonly string[]).includes(value) ? value as Change | "all" : "";
}

/** "+876", "−120 ms" or null when it was not measured. The sign carries the meaning, never the colour alone. */
export function signed(value: number | null, unit = ""): string | null {
  if (value === null) return null;
  const size = Math.abs(value).toLocaleString(undefined, { maximumFractionDigits: 6 });
  return `${value > 0 ? "+" : value < 0 ? "−" : "±"}${size}${unit}`;
}

/** Labels that change how far a result may be trusted. */
export function experimentLabels({ name, partial, summary, derivedFrom, origin, batch }: ExperimentSummary): string[] {
  const missing = partial?.missing.length ?? 0;
  return [...(missing ? [`Partial: ${summary.total - missing} of ${summary.total} cases`] : []), ...(derivedFrom ? [derivedFrom.mode === "unfinished" ? "Retried checks" : "Regraded"] : []),
    ...(origin ? ["Prompt run"] : []), ...(batch && batch.passes > 1 && !name.includes(`run ${batch.pass} of ${batch.passes}`) ? [`Run ${batch.pass} of ${batch.passes}`] : [])];
}

/** The command asks this address unless it is told another one. */
const DEFAULT_ORIGINS = ["http://127.0.0.1:5947", "http://localhost:5947"];
export function gateCommand(candidate: string, baseline: string | null, limits: { durationMs?: number; totalTokens?: number; costUsd?: number } = {}, origin = globalThis.location?.origin, runtime: LocalRuntime = "source"): string {
  const plain = (value: number) => value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
  return [`${runtime === "binary" ? "runphantom eval check" : "bun scripts/check-evaluation.ts"} --experiment ${candidate}`, ...(baseline ? [`--baseline ${baseline}`] : []), ...(origin && !DEFAULT_ORIGINS.includes(origin) ? [`--url ${origin}`] : []),
    ...(baseline && limits.durationMs !== undefined ? [`--max-duration-increase-ms ${plain(limits.durationMs)}`] : []), ...(baseline && limits.totalTokens !== undefined ? [`--max-token-increase ${plain(limits.totalTokens)}`] : []),
    ...(baseline && limits.costUsd !== undefined ? [`--max-cost-increase-usd ${plain(limits.costUsd)}`] : []), "--format markdown"].join(" ");
}
