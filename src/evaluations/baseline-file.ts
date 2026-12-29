import { createHash } from "node:crypto";
import { foldPasses } from "./batch-fold";
import type { ComparisonSide } from "./compare-new-cases";
import { canonicalCase, isStableKey, jsonProblem, savedFileCase, type FileCase } from "./dataset-file";
import { evaluatorVersion } from "./evaluator-versions";
import { parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, EVALUATION_VERSION, SNAPSHOT_VERSION, type CaseResult, type DatasetFileV2, type DatasetRevision, type Experiment, type Snapshot, type Status } from "./protocol";
import { listNames } from "./refusal";
import { array, boundedText, canonicalJson, EvaluationError, fields, number, object } from "./validation-primitives";

export const BASELINE_FILE_FORMAT = "runphantom-baseline/v1";
const MAX_NAME = 128;
const METRICS = ["durationMs", "totalTokens", "costUsd"] as const;
/** An approval takes one run per case. The lists leave room for more, and this build refuses a file that has more. */
const RUNS = 1;

/** An approved result without names, inputs, replies or IDs of the machine it was approved on. */
export interface BaselineFile {
  format: typeof BASELINE_FILE_FORMAT;
  dataset: string;
  /** Identifies the inputs, checks, tags and expected answers that were approved. A revision number means nothing on another machine. */
  definitions: string;
  approvedAt: string; approvedBy?: string; note?: string;
  evaluationVersion: number; snapshotVersion: number;
  /** By key, so that moving a case in the dataset changes nothing here. */
  cases: BaselineFileCase[];
  digest: string;
}
export interface BaselineFileCase {
  key: string; verdict: "pass" | "fail";
  /** In the order of the checks of the case. */
  checks: Array<{ kind: string; version: string; runs: Status[] }>;
  /** `run` is a one-way fingerprint of the captured run. It only shows that the same run stands on both sides. */
  runs: Array<{ run: string; costEstimated?: true } & Partial<Record<typeof METRICS[number], number>>>;
}
type Definitions = Pick<DatasetFileV2, "key" | "cases">;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const runMark = (runId: string) => sha256(`runphantom-run:${runId}`).slice(0, 16);
const byKey = <T extends { key: string }>(items: readonly T[]) => [...items].sort((a, b) => a.key < b.key ? -1 : 1);
/** The name and the place of a case change no answer, so neither makes a baseline out of date. */
export const definitionsOf = (cases: readonly FileCase[]): string => sha256(JSON.stringify(byKey(cases).map(item => ({ ...canonicalCase(item), name: undefined }))));
const digestOf = ({ digest: _digest, ...rest }: Omit<BaselineFile, "digest"> & { digest?: string }) => sha256(canonicalJson(rest));
const verdictOf = (checks: BaselineFileCase["checks"]): Status => checks.some(({ runs }) => runs[0] === "fail") ? "fail" : checks.every(({ runs }) => runs[0] === "pass") ? "pass" : "inconclusive";
const refuse = (message: string): never => { throw new EvaluationError(message, 409); };

const RESTORE = "Restore it from your repository, or delete it and save the approved baseline again.";
const AGAIN = "Run the dataset, approve the result and save it again.";
export const singleLine = (value: unknown, label: string): string => {
  const text = boundedText(value, label, MAX_NAME);
  return /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(text) ? refuse(`${label} must be a single line without control characters`) : text;
};

function parseCase(value: unknown): BaselineFileCase {
  const item = object(value, "case"); fields(item, ["key", "verdict", "checks", "runs"], "case");
  if (!isStableKey(item.key)) return refuse("a case has no valid key");
  const checks = array(item.checks, "checks", L.MAX_RULES, 1).map(raw => {
    const check = object(raw, "check"); fields(check, ["kind", "version", "runs"], "check");
    const runs = array(check.runs, "check runs", RUNS, RUNS).map(status => status === "pass" || status === "fail" || status === "inconclusive" ? status : refuse("a check has an unknown status"));
    return { kind: boundedText(check.kind, "check kind", 64), version: boundedText(check.version, "check version", 64), runs };
  });
  const runs = array(item.runs, "runs", RUNS, RUNS).map(raw => {
    const run = object(raw, "run"); fields(run, ["run", ...METRICS, "costEstimated"], "run");
    if (Object.hasOwn(run, "costEstimated") && (run.costEstimated !== true || !Object.hasOwn(run, "costUsd"))) refuse("a cost has an unknown source");
    const mark = typeof run.run === "string" && /^[0-9a-f]{16}$/.test(run.run) ? run.run : refuse("a run has no fingerprint");
    return { run: mark, ...Object.fromEntries(METRICS.flatMap(metric => Object.hasOwn(run, metric) ? [[metric, number(run[metric], metric, metric === "totalTokens")]] : [])), ...(run.costEstimated ? { costEstimated: true as const } : {}) };
  });
  const verdict = verdictOf(checks);
  return verdict !== "inconclusive" && item.verdict === verdict ? { key: item.key, verdict, checks, runs } : refuse("the verdict of a case does not follow from its checks");
}
/** Accepts only what `formatBaselineFile` can have written. Anything else could be a result that nobody approved. */
export function parseBaselineFile(value: unknown): BaselineFile {
  const format = typeof value === "object" && value !== null ? (value as { format?: unknown }).format : undefined;
  if (typeof format === "string" && format !== BASELINE_FILE_FORMAT && /^runphantom-baseline\/\w{1,16}$/.test(format)) return refuse(`The baseline file has the format ${format}, and this copy of Run Phantom reads ${BASELINE_FILE_FORMAT}. Use the version that saved it, or delete the file and save the approved baseline again.`);
  if (format !== BASELINE_FILE_FORMAT) return refuse(`This is not a baseline file. ${RESTORE}`);
  try {
    const file = object(value, "file");
    fields(file, ["format", "dataset", "definitions", "approvedAt", "approvedBy", "note", "evaluationVersion", "snapshotVersion", "cases", "digest"], "file");
    if (!isStableKey(file.dataset)) return refuse("the dataset has no valid key");
    const approvedAt = boundedText(file.approvedAt, "approvedAt", 32), at = new Date(approvedAt);
    if (Number.isNaN(at.getTime()) || at.toISOString() !== approvedAt) refuse("approvedAt is not a date");
    const cases = array(file.cases, "cases", L.MAX_CASES, 1).map(parseCase);
    if (new Set(cases.map(item => item.key)).size !== cases.length) refuse("a case appears twice");
    const parsed: BaselineFile = { format, dataset: file.dataset, definitions: boundedText(file.definitions, "definitions", 64), approvedAt,
      ...(Object.hasOwn(file, "approvedBy") ? { approvedBy: singleLine(file.approvedBy, "approvedBy") } : {}), ...(Object.hasOwn(file, "note") ? { note: boundedText(file.note, "note", L.MAX_BASELINE_NOTE) } : {}),
      evaluationVersion: number(file.evaluationVersion, "evaluationVersion", true), snapshotVersion: number(file.snapshotVersion, "snapshotVersion", true), cases, digest: boundedText(file.digest, "digest", 64) };
    if (digestOf(parsed) !== parsed.digest) refuse("its digest does not match its contents");
    return parsed;
  } catch (cause) {
    if (cause instanceof EvaluationError) return refuse(`The baseline file was edited or is damaged: ${cause.message}. ${RESTORE}`);
    throw cause;
  }
}
export function readBaselineFile(text: string): BaselineFile {
  let value: unknown;
  try { value = parseUniqueJsonEvidence(text.startsWith("\uFEFF") ? text.slice(1) : text); }
  catch (cause) { return refuse(`The baseline file ${jsonProblem(cause)}. ${RESTORE}`); }
  return parseBaselineFile(value);
}

/** One line for each check and each run, so that a review shows what changed and nothing else. */
export function formatBaselineFile({ cases, digest, ...head }: BaselineFile): string {
  const line = (value: object) => { const inner = Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`).join(", "); return inner ? `{ ${inner} }` : "{}"; };
  const list = (items: readonly object[]) => `[\n${items.map(item => `        ${line(item)}`).join(",\n")}\n      ]`;
  const blocks = cases.map(({ key, verdict, checks, runs }) => `    {\n      "key": ${JSON.stringify(key)},\n      "verdict": ${JSON.stringify(verdict)},\n      "checks": ${list(checks)},\n      "runs": ${list(runs)}\n    }`);
  return `${JSON.stringify(head, null, 2).slice(0, -2)},\n  "cases": [\n${blocks.join(",\n")}\n  ],\n  "digest": ${JSON.stringify(digest)}\n}\n`;
}

/** Why the baseline cannot stand for these cases, or null. One sentence, and one that says what to do. */
export function baselineFileProblem(file: BaselineFile, { key, cases }: Definitions): string | null {
  if (file.dataset !== key) return `The baseline file belongs to the dataset ${file.dataset}, and this dataset is ${key}. Use the file that was saved for ${key}.`;
  const saved = new Map(file.cases.map(item => [item.key, item])), asked = new Set(cases.map(item => item.key));
  const added = cases.filter(item => !saved.has(item.key)).map(item => item.key), removed = [...saved.keys()].filter(item => !asked.has(item));
  if (added.length || removed.length) return `The dataset no longer has the cases of its baseline file (${[...added.length ? [`added: ${listNames(added)}`] : [], ...removed.length ? [`removed: ${listNames(removed)}`] : []].join("; ")}). ${AGAIN}`;
  if (file.definitions !== definitionsOf(cases)) return `An input, a check, a tag or an expected answer has changed since the baseline file was approved. ${AGAIN}`;
  const sameChecks = cases.every(({ key: name, rules }) => { const { checks } = saved.get(name)!; return checks.length === rules.length && rules.every((rule, index) => checks[index].kind === rule.kind && checks[index].version === evaluatorVersion(rule)); });
  return file.evaluationVersion === EVALUATION_VERSION && file.snapshotVersion === SNAPSHOT_VERSION && sameChecks ? null
    : "The baseline file was graded by another version of Run Phantom, whose checks can judge differently. Regrade the approved baseline with this version, approve the result and save it again.";
}

export interface Approval { approvedAt: number; approvedBy?: string; note: string }
/** The file of an approved experiment. `dataset` is the latest revision, whose cases may have got their keys after the approval. */
export function baselineFileOf(experiment: Experiment, dataset: Definitions, revision: DatasetRevision, { approvedAt, approvedBy, note }: Approval): BaselineFile {
  const keys = new Map(revision.cases.map(item => [item.id, item.key])), results = new Map(experiment.results.map(result => [keys.get(result.caseId), result]));
  const graded = experiment.results.map(result => savedFileCase(result.case, keys.get(result.caseId) ?? ""));
  if (graded.length !== dataset.cases.length || definitionsOf(graded) !== definitionsOf(dataset.cases)) refuse("The dataset has changed since this baseline was approved. Run it or regrade the baseline on the latest revision, approve the result and save that.");
  const records = new Map(foldPasses([experiment]).cases.map(item => [item.caseId, item.runs[0]]));
  const cases = byKey(dataset.cases).map(({ key, name, rules }): BaselineFileCase => {
    const { caseId, runId, checks, snapshot: { metrics } } = results.get(key)!, record = records.get(caseId);
    // Such a run decides nothing here either: every comparison with it counts the case as not compared.
    if (!Array.isArray(record)) return refuse(`The approved run of ${name} has no complete evidence, so nothing can be compared with it. Run the dataset again and approve that result.`);
    const saved = checks.map(({ evaluatorVersion: version }, index) => ({ kind: rules[index].kind, version, runs: [record[index]] })), verdict = verdictOf(saved);
    if (verdict === "inconclusive") return refuse(`The approved run of ${name} could not be checked. Run the dataset again and approve that result.`);
    return { key, verdict, checks: saved, runs: [{ run: runMark(runId), ...Object.fromEntries(METRICS.flatMap(metric => { const value = metrics[metric]; return value !== null && Number.isFinite(value) && value >= 0 ? [[metric, value]] : []; })), ...(metrics.costUsd !== null && metrics.costEstimated ? { costEstimated: true as const } : {}) }] };
  });
  const file = { format: BASELINE_FILE_FORMAT, dataset: dataset.key, definitions: definitionsOf(dataset.cases), approvedAt: new Date(approvedAt).toISOString(), ...(approvedBy ? { approvedBy } : {}), ...(note.trim() ? { note } : {}),
    evaluationVersion: experiment.evaluationVersion, snapshotVersion: experiment.snapshotVersion, cases } as const;
  const problem = baselineFileProblem({ ...file, digest: "" }, dataset);
  if (problem) refuse(problem);
  // Read back, so a file that the gate would refuse is never handed out.
  return readBaselineFile(formatBaselineFile({ ...file, digest: digestOf(file) }));
}

/**
 * Turns the file back into the experiment it was taken from, with everything that the gate reads and nothing else.
 * Every rule for a saved baseline then holds for a file too, because the same code applies it. A run of the candidate that is
 * also in the file keeps its ID, so it proves no change. Check `baselineFileProblem` first.
 */
export function baselineSide(file: BaselineFile, revision: DatasetRevision, candidate: ComparisonSide): ComparisonSide {
  const saved = new Map(file.cases.map(item => [item.key, item])), id = `file:${file.digest.slice(0, 16)}`;
  const candidateRuns = new Map(candidate.passes.flatMap(({ results }) => results.map(({ runId }) => [runMark(runId), runId])));
  const results = revision.cases.map((item): CaseResult => {
    const { key, verdict, checks, runs: [metrics] } = saved.get(item.key ?? "") ?? refuse("The baseline file does not cover this dataset."), runId = candidateRuns.get(metrics.run) ?? `${id}:${key}`;
    const snapshot: Snapshot = { version: SNAPSHOT_VERSION, runId, runName: "", capturedAt: 0, complete: true, warnings: [], input: null, output: { value: null, spanId: null, source: "unavailable", complete: false }, tools: [], toolsComplete: false,
      metrics: { inputTokens: null, outputTokens: null, toolCalls: null, errorSpans: null, durationMs: metrics.durationMs ?? null, totalTokens: metrics.totalTokens ?? null, costUsd: metrics.costUsd ?? null, ...(metrics.costEstimated ? { costEstimated: true as const } : {}) }, models: [], redacted: false, truncated: false };
    return { caseId: item.id, caseName: item.name, runId, inputMatch: "match", status: verdict, case: item, snapshot, checks: checks.map(({ kind, version, runs }) => ({ status: runs[0], source: kind === "rubric" ? "llm" : "code",
      evaluatorVersion: version, score: null, reason: "Approved in the baseline file.", actual: null, expected: null, spanIds: [], redacted: false, truncated: false })) };
  });
  const pass = results.filter(({ status }) => status === "pass").length, approvedAt = Date.parse(file.approvedAt);
  return { id, passes: [{ evaluationVersion: EVALUATION_VERSION, snapshotVersion: SNAPSHOT_VERSION, id, name: "Baseline file", datasetId: revision.datasetId, datasetName: revision.datasetName, datasetVersion: revision.version, datasetHash: revision.hash,
    status: "completed", verdict: pass === results.length ? "pass" : "fail", createdAt: approvedAt, completedAt: approvedAt, results, summary: { total: results.length, pass, fail: results.length - pass, inconclusive: 0, passRate: pass / results.length }, error: null }] };
}
