import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { access, constants, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { countRuns, MAX_PASSES, runsNeeded, runsVerdict } from "./batch-fold";
import type { BaselineFile } from "./baseline-file";
import { baselineBytes, baselinePath, decodeBaseline, requireBaseline } from "./baseline-file-disk";
import { decodeCaseFile } from "./case-import";
import { caseReaders } from "./case-readers";
import { readDatasetFile } from "./dataset-file";
import { EXECUTION_LIMITS as L, type ExecutionCapabilities } from "./execution-protocol";
import { decideGate, noDecision, tightenGate, type GateEvidence, type GateResult } from "./gate";
import { evaluatorVersion } from "./evaluator-versions";
import { judgeInputs } from "./judge-request";
import { listed, PROVIDER_NAMES, sentText } from "./judge-text";
import { EVALUATION_LIMITS, type Baseline, type BatchRequest, type DatasetFileV2, type DatasetRevision, type ExecutionBatch, type Experiment, type ExperimentSummary, type GatePolicy, type JudgeConsent, type Status, type SyncResult } from "./protocol";
import { changedNote, evaluationReportJUnit, REPORT_FORMAT, type EvaluationReport } from "./report";
import { releaseReport } from "./release-report";
import { localDate } from "../local-date";
import { startCommand } from "../source-paths";
import { verdict } from "../terminal-style";
import { EvaluationError } from "./validation-primitives";

const HELP = `runphantom eval: run a dataset file against a local agent and decide the release gate.

USAGE
    runphantom eval sync <file> [--apply] [--url URL]
    runphantom eval run <file> --agent NAME --allow-side-effects
        [--apply] [--runs N [--needs N]] [--call-timeout SECONDS] [--trace-wait SECONDS]
        [--allow-judges --max-judge-calls N --max-judge-cost-usd X]
        [--baseline file|approved|EXPERIMENT_ID | --baseline-agent NAME]
        [--min-pass-rate R] [--must-pass TAG]...
        [--format json|junit|markdown] [--output FILE] [--url URL]
    runphantom eval baseline <file> [--apply] [--approved-by NAME] [--url URL]
    runphantom eval prove --experiment ID --case ID|KEY [--runs N] [--allow-side-effects]
        [--allow-judges [--max-judge-cost-usd X]] [--url URL]
    runphantom eval exec <file> [options] -- <command> [arguments]
    runphantom eval play <conversation>... --agent NAME --allow-side-effects [options]
    runphantom eval check --experiment ID [--baseline ID|approved] [options]

EXEC
    Starts your own command once per case instead, paid or free. See runphantom eval exec --help.

SYNC
    Compares the file with the saved dataset that has the same key. Only --apply writes.

BASELINE
    Compares the baseline that is approved on this machine with the baseline file beside the dataset file,
    such as support.baseline.json for support.json. Only --apply writes. --approved-by adds a name to the file.

RUN
    --allow-side-effects   Your agent may change real data during these calls. Nothing is sent without it.
    --apply                Save the file as a new revision when the saved dataset differs from it.
    --runs N               Run each case 1 to ${MAX_PASSES} times. More than one also allows repeated side effects.
    --needs N              How many of those runs must pass. All of them by default. A must-pass case always needs all.
    --call-timeout S       Time for one agent call, 0.1 to 120 seconds. 60 by default.
    --trace-wait S         Always wait this long for late steps after the last reply, 0 or 3 to 30 seconds.
                           Without it the wait ends when the steps stop for 2 seconds, after 10 seconds at most.
    --baseline file        Compare with the baseline file beside the dataset file. It works on every machine.
    --baseline approved    Compare with the baseline that is approved on this machine. A fresh CI machine has none.
                           The one you name is the one that is used. Neither stands in for the other.
    --baseline-agent NAME  Run the old version of your agent on the same cases first, once per case.
    --min-pass-rate R      From 0 to 1. If the file has a gate, flags can only make it stricter.
    --must-pass TAG        Cases with this tag must pass in every run. Can be repeated.
    --format, --output     Write a report for CI. Without --output it goes to stdout, and everything else to stderr.

PLAY
    Plays saved conversations with several turns. Its options and exit codes are in runphantom eval play --help.

CHECK
    Decides for results that are already saved, also with limits for time, tokens and cost. Nothing runs again.
    Its options and exit codes are in runphantom eval check --help.

PROVE
    Runs one failed case again and grades the new runs. Its options and exit codes are in runphantom eval prove --help.

EXIT CODES
    0  The gate passed.
    1  Blocked: a case failed, got worse, could not be checked or never answered.
    2  No decision: wrong arguments, no daemon, a changed policy, no baseline, stopped, or only some cases were run.`;

/** Ends the command with exit code 2. The message is for a person. */
export class Stop extends Error {}
export function stop(message: string): never { throw new Stop(message); }
export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export type Kind = "text" | "switch" | "list";
const SHARED: Record<string, Kind> = { "--url": "text", "--apply": "switch" };
const RUN: Record<string, Kind> = { ...SHARED, "--agent": "text", "--allow-side-effects": "switch", "--runs": "text", "--needs": "text", "--call-timeout": "text", "--trace-wait": "text",
  "--allow-judges": "switch", "--max-judge-calls": "text", "--max-judge-cost-usd": "text", "--baseline": "text", "--baseline-agent": "text", "--min-pass-rate": "text", "--must-pass": "list", "--format": "text", "--output": "text" };
export interface Flags { file: string; text: Map<string, string>; on: Set<string>; lists: Map<string, string[]> }
/** With `many`, every argument that is not an option goes there, and none is required. */
export function parseFlags(args: string[], kinds: Record<string, Kind>, help = "runphantom eval --help", many?: string[]): Flags {
  const flags: Flags = { file: "", text: new Map(), on: new Set(), lists: new Map() };
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (!name.startsWith("--")) { if (many) { many.push(name); continue; } if (flags.file) stop(`Give one dataset file. Unexpected argument: ${name}`); flags.file = name; continue; }
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : stop(`Unknown option ${name}. See ${help}.`);
    if (flags.text.has(name) || flags.on.has(name)) stop(`${name} was given twice.`);
    if (kind === "switch") { flags.on.add(name); continue; }
    const value = args[++index];
    if (!value || value.startsWith("--")) stop(`${name} needs a value.`);
    if (kind === "text") flags.text.set(name, value); else flags.lists.set(name, [...flags.lists.get(name) ?? [], value]);
  }
  return flags.file || many ? flags : stop(`Give the path of a dataset file. See ${help}.`);
}
export function number(flags: Flags, name: string, min: number, max: number, whole = false): number | undefined {
  const raw = flags.text.get(name);
  if (raw === undefined) return undefined;
  const value = /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  return value >= min && value <= max && (!whole || Number.isInteger(value)) ? value : stop(`${name} must be a ${whole ? "whole " : ""}number from ${min} to ${max}.`);
}

interface Plan { agent: string; baselineAgent?: string; baseline?: string; runs: number; needs: number; callTimeoutMs: number; traceWaitMs: number; traceWaitFull: boolean; judges?: JudgeConsent; gate: Partial<GatePolicy>; format: ReportFormat; output?: string }
function parsePlan(flags: Flags): Plan {
  const { text, on, lists } = flags, agent = text.get("--agent") ?? stop("Name the agent to run with --agent NAME.");
  const runs = number(flags, "--runs", 1, MAX_PASSES, true) ?? 1, traceWait = number(flags, "--trace-wait", 0, L.MAX_TRACE_WAIT_MS / 1000) ?? L.DEFAULT_TRACE_WAIT_MS / 1000;
  if (traceWait > 0 && traceWait < L.MIN_TRACE_WAIT_MS / 1000) stop("--trace-wait must be 0, or 3 to 30 seconds.");
  if (text.has("--needs") && runs === 1) stop("--needs has a meaning only with --runs above 1.");
  const maxCalls = number(flags, "--max-judge-calls", 1, EVALUATION_LIMITS.MAX_JUDGE_CALLS, true), maxCostUsd = number(flags, "--max-judge-cost-usd", 0, EVALUATION_LIMITS.MAX_JUDGE_COST_USD);
  if (on.has("--allow-judges") !== (maxCalls !== undefined && maxCostUsd !== undefined) || (maxCalls === undefined) !== (maxCostUsd === undefined)) stop("Judges need all three: --allow-judges, --max-judge-calls and --max-judge-cost-usd.");
  const format = text.get("--format") ?? (text.has("--output") ? "json" : "text"), baseline = text.get("--baseline"), baselineAgent = text.get("--baseline-agent");
  if (format !== "json" && format !== "junit" && format !== "markdown" && (format !== "text" || text.has("--format"))) stop("--format must be json, junit or markdown.");
  if (baseline && baselineAgent) stop("Use --baseline or --baseline-agent, not both.");
  if (baselineAgent === agent) stop("--baseline-agent must name another agent, or it would be compared with itself.");
  const minPassRate = number(flags, "--min-pass-rate", 0, 1), mustPassTags = lists.get("--must-pass");
  return { agent, baseline, baselineAgent, runs, needs: number(flags, "--needs", 1, runs, true) ?? runs, callTimeoutMs: Math.round((number(flags, "--call-timeout", 0.1, 120) ?? 60) * 1000), traceWaitMs: Math.round(traceWait * 1000), traceWaitFull: traceWait > 0 && text.has("--trace-wait"),
    ...(maxCalls !== undefined && maxCostUsd !== undefined ? { judges: { maxCalls, maxCostUsd } } : {}), gate: { ...(minPassRate === undefined ? {} : { minPassRate }), ...(mustPassTags ? { mustPassTags } : {}) },
    format: format as Plan["format"], output: text.get("--output") };
}

export async function readFileCases(path: string): Promise<DatasetFileV2> {
  let bytes: Uint8Array;
  try {
    if ((await stat(path)).size > EVALUATION_LIMITS.MAX_REQUEST) stop("The dataset file is over 2 MiB. Use fewer or smaller cases.");
    bytes = await readFile(path);
  } catch (cause) { if (cause instanceof Stop) throw cause; return stop(`Cannot read ${path}.`); }
  return readDatasetFile(decodeCaseFile(bytes), caseReaders);
}

export class Daemon {
  readonly origin: string;
  /** Ends every request that is waiting when a person stops the command. */
  interrupt: AbortSignal | null = null;
  constructor(url: string) {
    const parsed = URL.parse(url);
    if (!parsed || parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username) {
      throw new Stop("--url must be the address of the local daemon, such as http://127.0.0.1:5947.");
    }
    this.origin = parsed.origin;
    // Bun would send even these requests, with the whole dataset in them, to a proxy from the environment.
    const name = process.env.no_proxy === undefined ? "NO_PROXY" : "no_proxy", listed = process.env[name];
    if (listed?.trim() !== "*") process.env[name] = [...listed ? [listed] : [], parsed.hostname].join(",");
  }
  async connect(): Promise<void> {
    const health = await fetch(`${this.origin}/health`, { signal: AbortSignal.timeout(3000), redirect: "error" }).then(response => response.json() as Promise<{ service?: string }>).catch(() => null);
    if (health?.service !== "runphantom") stop(`No Run Phantom daemon answers at ${this.origin}. Start it with: ${startCommand(this.origin)}`);
  }
  /** `null` for a missing route or record. Every other refusal ends the command with the daemon's own reason. */
  async find<T>(path: string, body?: unknown, signal = AbortSignal.any([AbortSignal.timeout(30_000), ...this.interrupt ? [this.interrupt] : []]), method: "GET" | "POST" | "PUT" = body === undefined ? "GET" : "POST"): Promise<T | null> {
    let response: Response, value: unknown;
    try {
      response = await fetch(this.origin + path, { method, redirect: "error", signal,
        ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
      value = await response.json().catch(() => null);
    } catch { return stop(this.interrupt?.aborted ? "Stopped." : `The daemon at ${this.origin} stopped answering.`); }
    if (response.status === 404) return null;
    if (!response.ok) stop((value as { error?: unknown } | null)?.error ? String((value as { error: unknown }).error) : `The daemon refused the request (HTTP ${response.status}).`);
    return value as T;
  }
  async read<T>(path: string, body?: unknown, method?: "PUT"): Promise<T> { return await this.find<T>(path, body, undefined, method) ?? stop("The daemon does not have what this command needs. Update Run Phantom and try again."); }
}

export const EVALUATIONS = "/api/evaluations", BATCHES = `${EVALUATIONS}/executions/batches`;
/** Not `console.error`, which paints ordinary progress red in a terminal. Written at once, because the process exits right after the last line. */
export function say(line = ""): void { write(2, `${line}\n`); }
/** For results. Everything else is said, so that a report can be piped. */
export function print(text: string): void { write(1, text); }
function write(descriptor: 1 | 2, text: string): void {
  for (let rest = Buffer.from(text); rest.length;) {
    try { rest = rest.subarray(writeSync(descriptor, rest)); }
    catch (cause) {
      const { code } = cause as NodeJS.ErrnoException;
      // A reader that has gone away wanted no more. Anything else would leave a report that looks complete.
      if (code !== "EAGAIN") { if (descriptor === 1 && code !== "EPIPE") stop(`The report could not be written to standard output (${code ?? "unknown error"}).`); return; }
      Bun.sleepSync(1);
    }
  }
}
export const differs = ({ datasetId, added, changed, removed, gateChanged, name }: SyncResult) => datasetId === null || added.length + changed.length + removed.length > 0 || gateChanged || !!name;
const gateText = (gate: GatePolicy | null | undefined) => gate ? `${Number((gate.minPassRate * 100).toFixed(4))}% must pass, must-pass tags: ${gate.mustPassTags.join(", ") || "none"}` : "none";
/** Removed cases come first, because a case that quietly leaves takes its failure with it. */
export function printDifference(result: SyncResult): void {
  if (result.datasetId === null) { say(`New dataset with ${plural(result.added.length, "case")}.`); return; }
  if (!differs(result)) { say(`In sync with revision ${result.fromVersion}. ${plural(result.unchanged, "case")}.`); return; }
  say(`Compared with revision ${result.fromVersion}:`);
  for (const [label, keys] of [["removed", result.removed], ["changed", result.changed], ["added", result.added]] as const) for (const key of keys) say(`  ${label.padEnd(8)} ${key}`);
  if (result.gateChanged) say(`  changed  release gate, from ${gateText(result.gate?.from)} to ${gateText(result.gate?.to)}`);
  if (result.name) say(`  changed  dataset name, from ${result.name.from} to ${result.name.to}`);
  if (result.unchanged) say(`  ${plural(result.unchanged, "case")} unchanged`);
}

async function sync(flags: Flags, daemon: Daemon): Promise<number> {
  const dataset = await readFileCases(flags.file);
  await daemon.connect();
  const preview = await daemon.read<SyncResult>(`${EVALUATIONS}/datasets/sync`, { dataset });
  printDifference(preview);
  if (!differs(preview)) return 0;
  if (!flags.on.has("--apply")) { say("Nothing was saved. Add --apply to save it."); return 0; }
  const { toVersion } = await apply(daemon, dataset, preview);
  say(`Saved as revision ${toVersion}.`);
  return 0;
}
/** The version that was compared is sent along, so an edit made in between is refused and not overwritten. */
export const apply = (daemon: Daemon, dataset: DatasetFileV2, { fromVersion }: SyncResult) =>
  daemon.read<SyncResult>(`${EVALUATIONS}/datasets/sync`, { dataset, apply: true, ...(fromVersion === null ? {} : { expectedVersion: fromVersion }) });

async function runBatch(daemon: Daemon, request: BatchRequest, label: string, signal: AbortSignal): Promise<ExecutionBatch> {
  if (signal.aborted) stop(`Stopped before ${label} was called.`);
  let batch = await daemon.read<ExecutionBatch>(BATCHES, request), shown = "";
  for (; batch.status === "running"; batch = await daemon.read<ExecutionBatch>(`${BATCHES}/${batch.id}`)) {
    if (signal.aborted) {
      await daemon.read<ExecutionBatch>(`${BATCHES}/${batch.id}/cancel`, {});
      stop("Stopped. Calls that were already sent may still have changed something.");
    }
    const { progress } = batch, line = !progress ? "" : `${label}: ${batch.runsPerCase > 1 ? `run ${progress.pass} of ${batch.runsPerCase}, ` : ""}${progress.waiting ? "waiting for late steps" : `${progress.answered} of ${progress.total} calls ended`}`;
    if (line && line !== shown) say(line);
    shown = line;
    await new Promise<void>(resolve => { const timer = setTimeout(resolve, 400); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
  }
  if (batch.status !== "completed") stop(`${label} did not finish. ${batch.problem ?? "It was stopped."}`);
  return batch;
}
/** Read once more at the very end, because a step can arrive while the last report is written. */
async function assertNoLateSteps(daemon: Daemon, id: string, { traceWaitMs, traceWaitFull }: Plan): Promise<void> {
  const late = (await daemon.read<ExecutionBatch>(`${BATCHES}/${id}`)).cases.filter(item => item.lateSteps);
  if (late.length) stopLate(late.map(item => item.caseName), { traceWaitMs, traceWaitFull });
}
export function stopLate(names: readonly string[], { traceWaitMs, traceWaitFull }: Pick<Plan, "traceWaitMs" | "traceWaitFull">): never {
  return stop(`The trace of ${plural(names.length, "case")} changed after grading: ${names.join(", ")}. ${traceWaitFull && traceWaitMs === L.MAX_TRACE_WAIT_MS ? "The agent still sends steps after the longest wait. Let it send all of them before it answers." : `Run again with ${traceWaitFull ? "a longer --trace-wait" : `--trace-wait ${L.MAX_TRACE_WAIT_MS / 1000}, which always waits that long`}.`}`);
}

export const approvedHere = async (daemon: Daemon, datasetId: string): Promise<Baseline | undefined> =>
  (await daemon.find<Baseline[]>(`${EVALUATIONS}/datasets/${encodeURIComponent(datasetId)}/baselines`))?.find(item => item.endedAt === null);
/** What was compared, and which other approval was there and not used. Two approvals of the same moment are the same one. */
export async function sayWhichBaseline(daemon: Daemon, datasetPath: string, datasetId: string, wanted: string | undefined, file: BaselineFile | null): Promise<string> {
  const path = baselinePath(datasetPath), here = wanted === "file" || wanted === "approved" ? await approvedHere(daemon, datasetId) : undefined;
  if (file) return `Baseline: ${path}, approved ${localDate(file.approvedAt)}${file.approvedBy ? ` by ${file.approvedBy}` : ""}.${here && here.approvedAt !== Date.parse(file.approvedAt) ? " This machine has another approved baseline, which was not used." : ""}`;
  const beside = await baselineBytes(path).catch(() => null), read = () => { try { return Date.parse(decodeBaseline(beside!).approvedAt); } catch { return null; } };
  const unused = beside && !(here && read() === here.approvedAt) ? ` ${path} was not used. Add --baseline file to compare with it.` : "";
  if (wanted === "approved") return `Baseline: the one approved on this machine${here ? `, ${localDate(here.approvedAt)}` : ""}.${unused}`;
  return wanted ? `Baseline: ${wanted}.${unused}` : unused.trim();
}

/** The daemon compares only results whose checks have the same versions, and would say so after the agent has run. */
const hasCurrentChecks = ({ results }: Experiment): boolean => results.every(({ checks, case: { rules } }) => checks.every((check, index) => check.evaluatorVersion === evaluatorVersion(rules[index])));
export async function findBaseline(daemon: Daemon, wanted: string, revision: Pick<DatasetRevision, "datasetId" | "version" | "hash">, alternative = "use --baseline-agent to run both versions here"): Promise<string> {
  const { datasetId, version, hash } = revision;
  if (wanted !== "approved") {
    const experiment = await daemon.find<Experiment>(`${EVALUATIONS}/experiments/${encodeURIComponent(wanted)}`) ?? stop("The baseline experiment does not exist on this machine.");
    if (experiment.status !== "completed") stop("The baseline experiment has not finished.");
    if (experiment.datasetId !== datasetId || experiment.datasetVersion !== version || experiment.datasetHash !== hash) stop(`The baseline used revision ${experiment.datasetVersion} of ${experiment.datasetName}. This run uses revision ${version}. Regrade it first.`);
    if (!hasCurrentChecks(experiment)) stop("The baseline was graded by another version of Run Phantom, whose checks can judge differently. Regrade it in the app and use the new experiment.");
    return wanted;
  }
  const none = `This machine has no approved baseline for this dataset. Approve one in the app, use --baseline file, or ${alternative}.`;
  const current = await approvedHere(daemon, datasetId) ?? stop(none);
  const sameRevision = current.version === version && current.hash === hash, graded = (id: string) => daemon.read<Experiment>(`${EVALUATIONS}/experiments/${encodeURIComponent(id)}`);
  if (sameRevision && hasCurrentChecks(await graded(current.experimentId))) return wanted;
  const experiments = await daemon.read<ExperimentSummary[]>(`${EVALUATIONS}/experiments`);
  // Newest first. The daemon uses only that one, so an older one must not let the agent calls start.
  const newest = experiments.find(item => item.derivedFrom?.experimentId === current.experimentId && item.derivedFrom.mode === "rules" && item.datasetVersion === version && item.datasetHash === hash);
  if (newest?.status === "completed" && newest.error === null && hasCurrentChecks(await graded(newest.id))) return wanted;
  return stop(sameRevision ? "The approved baseline was graded by another version of Run Phantom, whose checks can judge differently. Regrade it in the app first." : `The approved baseline used revision ${current.version}, and this run uses revision ${version}. Regrade it in the app first.`);
}

/** One verdict per case from every pass. `evidence.policy` already holds what the flags added. */
function caseVerdicts({ cases, passes, minPassing, policy }: GateEvidence): Map<string, { status: Status; pass: number; ran: boolean }> {
  return new Map(cases.map(({ caseId, tags, runs }) => {
    const counts = countRuns(runs, passes);
    return [caseId, { status: runsVerdict({ ...counts, needed: runsNeeded(tags, policy.mustPassTags, { passes, minPassing }) }), pass: counts.pass, ran: runs.length > 0 }];
  }));
}
const UNUSED_RUN = "run:1";
/** Why runs of this case could not be used, each reason once. */
function detailOf(reports: readonly EvaluationReport[], caseId: string): { detail?: string } {
  const details = new Set(reports.flatMap(({ missing }) => missing?.find(item => item.id === caseId)?.detail ?? []));
  return details.size ? { detail: [...details].join(" ") } : {};
}
/** Each pass has its own report. The result shows every case once, with the checks of a run that explains its verdict. */
export function foldReports(reports: readonly EvaluationReport[], evidence: GateEvidence, result: GateResult): EvaluationReport {
  const verdicts = caseVerdicts(evidence), { missing: _missing, ...first } = reports[0];
  const cases = evidence.cases.flatMap(({ caseId }) => {
    const rows = reports.flatMap(report => report.cases.filter(item => item.id === caseId)), { status } = verdicts.get(caseId)!;
    const { detail } = detailOf(reports, caseId), row = rows.find(item => item.status === status) ?? rows[0];
    // The runs that were graded can all be clean. What decided then is the run that could not be used.
    const unused = detail && status !== "pass" ? [{ status: "inconclusive" as const, source: "code" as const, evaluatorVersion: UNUSED_RUN, reason: detail }] : [];
    return rows.length ? [{ ...row, status, checks: [...row.checks, ...unused] }] : [];
  });
  const missing = evidence.cases.filter(item => !verdicts.get(item.caseId)!.ran).map(({ caseId, caseName, state }) => ({ id: caseId, name: caseName, reason: state === "notSelected" ? "notSelected" as const : "noRun" as const, ...detailOf(reports, caseId) }));
  const changedRuns = [...new Set(reports.flatMap(report => report.changedRuns ?? []))];
  const count = (wanted: Status) => cases.filter(item => item.status === wanted).length;
  const summary = { total: cases.length + missing.length, pass: count("pass"), fail: count("fail"), inconclusive: count("inconclusive") + missing.length, passRate: 0 };
  summary.passRate = summary.total ? summary.pass / summary.total : 0;
  return { ...first, summary, cases, evidence, gate: { pass: result.decision === "passes", reasons: result.reasons, decision: result.decision }, ...(missing.length ? { missing } : {}), ...(changedRuns.length ? { changedRuns } : {}) };
}

export const WORDS = { pass: "passed", fail: "FAILED", inconclusive: "unknown" } as const satisfies Record<Status, string>;
/** Names the first check that explains a verdict, because "failed" alone sends the reader somewhere else. */
function summary(evidence: GateEvidence, { cases }: EvaluationReport, reports: readonly EvaluationReport[], isTTY: boolean | undefined): string[] {
  const verdicts = caseVerdicts(evidence);
  return evidence.cases.flatMap(({ caseId, caseName, state }) => {
    if (state === "notSelected") return [`  ${verdict("not run", isTTY)}  ${caseName}`];
    const { status, pass, ran } = verdicts.get(caseId)!;
    const { detail } = detailOf(reports, caseId), check = status === "pass" ? undefined : cases.find(item => item.id === caseId)?.checks.find(item => item.status === status && item.evaluatorVersion !== UNUSED_RUN);
    const why = [...(check ? [check.reason] : []), ...(detail && status !== "pass" ? [ran ? `A run could not be used: ${detail}` : detail] : [])];
    return `  ${verdict(WORDS[status], isTTY)}  ${caseName}${!ran ? " (no usable run)" : evidence.passes > 1 ? ` (${pass} of ${evidence.passes} runs passed)` : ""}${why.map(text => `\n          ${text}`).join("")}`;
  });
}

export type ReportFormat = "text" | "json" | "junit" | "markdown";
export interface Decision {
  experimentIds: readonly string[]; baseline: string | BaselineFile | undefined; policy: GatePolicy; format: ReportFormat; output: string | undefined;
  /** Which baseline this is, in one line. */
  compared: () => Promise<string>;
  /** Called after the reports were read. Stops the command when the evidence has changed since. */
  confirm: () => Promise<void>;
}
/** Reads the passes of one batch, decides the gate, writes the report and returns the exit code. */
export async function decide(daemon: Daemon, { experimentIds, baseline, policy, format, output, compared, confirm }: Decision): Promise<number> {
  const readReport = (index: number) => {
    const path = `${EVALUATIONS}/experiments/${encodeURIComponent(experimentIds[index])}/report`;
    if (index > 0 || !baseline) return daemon.read<EvaluationReport>(path);
    return typeof baseline === "string" ? daemon.read<EvaluationReport>(`${path}?${new URLSearchParams({ baseline })}`) : daemon.read<EvaluationReport>(path, { baselineFile: baseline });
  };
  const reports: EvaluationReport[] = [];
  for (const index of experimentIds.keys()) {
    const report = await readReport(index);
    if (report.format !== REPORT_FORMAT) stop("The daemon sent a report of an unknown format. Update Run Phantom.");
    reports.push(report);
  }
  if (!reports[0]?.evidence) stop(reports[0]?.gate.reasons.join(" ") || "The daemon sent no evidence for a decision.");
  await confirm();
  const source = await compared();
  // A saved baseline can be taken back as well, or replaced by another approval.
  if (baseline && !Bun.deepEquals((await readReport(0)).evidence, reports[0].evidence)) stop("The baseline changed while this command decided. Run it again.");
  // The daemon also sees what a report must hide. When that leaves no decision, nothing that is decided here may replace it.
  const evidence = { ...reports[0].evidence, policy }, result = reports[0].gate.decision === "noDecision" ? noDecision(reports[0].gate.reasons.join(" ")) : decideGate(evidence), report = foldReports(reports, evidence, result);

  if (format === "text") write(1, `${summary(evidence, report, reports, process.stdout.isTTY).join("\n")}\n`);
  else {
    const text = format === "markdown" ? releaseReport(report).markdown : format === "json" ? `${JSON.stringify(report, null, 2)}\n` : evaluationReportJUnit(report);
    if (output) await writeFile(output, text, { flag: "wx" }).catch(() => stop("Could not create the report file. Choose a new path that can be written."));
    else write(1, text);
  }
  if (report.changedRuns) say(changedNote(report.changedRuns));
  const word = ({ passes: "Passed.", blocked: "Blocked.", noDecision: "No decision." } as const)[result.decision], line = `${verdict(word, (format === "text" ? process.stdout : process.stderr).isTTY)} ${result.summary}`;
  if (format === "text") write(1, `\n${source ? `${source}\n` : ""}${line}\n`); else {
    // A CI log shows only this, so it names what failed as well.
    for (const text of [...summary(evidence, report, reports, process.stderr.isTTY), ...(source ? [source] : []), line]) say(text);
  }
  return result.exitCode;
}

export async function assertNewReport(output: string): Promise<void> {
  if (!await access(dirname(resolve(output)), constants.W_OK).then(() => true, () => false)) stop("Could not create the report file. Choose a folder that exists and can be written.");
  if (await stat(output).then(() => true, () => false)) stop("Could not create the report file, because it exists. Choose a new path.");
}

/** Who judges, how often and for how much, and exactly what they receive. */
export function sayJudges(cases: DatasetFileV2["cases"], { maxCalls, maxCostUsd }: JudgeConsent): void {
  const checks = cases.flatMap(item => item.rules.flatMap(rule => rule.kind === "rubric" ? [rule] : []));
  const judges = [...new Set(checks.map(rule => `${PROVIDER_NAMES[rule.provider]} (${rule.model})`))], sends = [...new Set(checks.flatMap(rule => judgeInputs(rule, evaluatorVersion(rule))))];
  say(`  Up to ${maxCalls} judge calls${checks.some(rule => rule.provider !== "local") ? ` and ${maxCostUsd} USD` : ", not priced"}. For each run, ${listed(judges)} ${judges.length === 1 ? "receives" : "receive"} ${sentText(sends)}.`);
}

/** Ends the command with the reason why this agent cannot be called, and with the way on when nobody has set that up. */
export function notReady(agent: string, { endpoints, reason, policyFile }: Pick<ExecutionCapabilities, "endpoints" | "reason" | "policyFile">, otherwise = ""): never {
  const start = `The agent ${agent} is not ready.`;
  if (policyFile.state === "missing") stop(`${start} Local agents are not set up for dataset runs yet: ${policyFile.path} does not exist. How to allow an agent: https://github.com/RunPhantom/Run-Phantom/blob/main/docs/dataset-execution.md${otherwise}`);
  if (policyFile.state === "disabled") stop(`${start} Dataset execution is switched off in ${policyFile.path}.`);
  stop(`${start} ${endpoints.find(item => item.name === agent)?.reason || reason || "It is not in the local policy file."}`);
}

async function run(flags: Flags, daemon: Daemon, signal: AbortSignal): Promise<number> {
  const plan = parsePlan(flags), dataset = await readFileCases(flags.file);
  // A report that cannot be saved and a looser flag must be found before anything is sent.
  if (plan.output) await assertNewReport(plan.output);
  const policy = tightenGate(dataset.gate ?? null, plan.gate), rubrics = dataset.cases.reduce((sum, item) => sum + item.rules.filter(rule => rule.kind === "rubric").length, 0);
  if (rubrics && !plan.judges) stop(`${plural(rubrics, "check")} in this file ${rubrics === 1 ? "uses" : "use"} a model judge. Add --allow-judges, --max-judge-calls and --max-judge-cost-usd to allow it.`);
  const file = plan.baseline === "file" ? await requireBaseline(flags.file, dataset) : null;
  await daemon.connect();
  const preview = await daemon.read<SyncResult>(`${EVALUATIONS}/datasets/sync`, { dataset });
  printDifference(preview);
  if (preview.datasetId !== null && differs(preview) && !flags.on.has("--apply")) stop("The saved dataset differs from the file. Add --apply to save the file as a new revision, or update the file.");

  const capabilities = await daemon.read<ExecutionCapabilities>(`${EVALUATIONS}/executions/capabilities`);
  const digests = new Map([plan.agent, plan.baselineAgent].flatMap(name => {
    if (!name) return [];
    const endpoint = capabilities.endpoints.find(item => item.name === name);
    return endpoint?.available ? [[name, endpoint.policyDigest] as const] : notReady(name, capabilities, "\nOr start your own command with runphantom eval exec, which needs no policy file.");
  }));
  const calls = dataset.cases.length * plan.runs, before = plan.baselineAgent ? dataset.cases.length : 0;
  say(); say(`${dataset.name}: ${plural(dataset.cases.length, "case")}, ${plural(calls + before, "agent call")}`);
  for (const [name, digest] of digests) say(`  ${name === plan.agent ? "agent" : "baseline agent"} ${name}, ${plural(name === plan.agent ? calls : before, "call")}, policy ${digest}`);
  if (plan.runs > 1) say(`  Each case runs ${plan.runs} times, so its side effects can happen ${plan.runs} times. ${plan.needs} of ${plan.runs} must pass.`);
  if (rubrics && plan.judges) sayJudges(dataset.cases, plan.judges);
  if (!flags.on.has("--allow-side-effects")) stop("Your agent may change real data during these calls. Nothing was sent. Add --allow-side-effects to accept that.");

  const saved = differs(preview) ? await apply(daemon, dataset, preview) : preview, datasetId = saved.datasetId!;
  // Exactly the revision that holds this file. Someone may already have saved a newer one with fewer cases.
  const revision = await daemon.read<DatasetRevision>(`${EVALUATIONS}/datasets/${encodeURIComponent(datasetId)}?${new URLSearchParams({ version: String(saved.toVersion ?? saved.fromVersion) })}`);
  let baseline: Decision["baseline"] = file ?? (plan.baseline && await findBaseline(daemon, plan.baseline, revision));
  // Both versions share one limit. Each gets the part that matches its number of runs.
  const share = (runs: number): Pick<BatchRequest, "judgeConsent"> => {
    if (!plan.judges || !rubrics) return {};
    const part = runs / (plan.runs + (before ? 1 : 0)), maxCalls = Math.floor(plan.judges.maxCalls * part);
    return { judgeConsent: maxCalls ? { maxCalls, maxCostUsd: plan.judges.maxCostUsd * part } : stop("--max-judge-calls is too low for both agents.") };
  };
  const request = (endpointName: string, runs: number, needs: number): BatchRequest => ({ datasetId, version: revision.version, datasetHash: revision.hash, endpointName, policyDigest: digests.get(endpointName)!, operationKey: randomUUID(),
    runsPerCase: runs, minPassing: needs, concurrency: 1, callTimeoutMs: plan.callTimeoutMs, traceWaitMs: plan.traceWaitMs, ...(plan.traceWaitFull ? { traceWaitFull: true as const } : {}), allowSideEffects: true, ...(runs > 1 ? { allowRepeatSideEffects: true } : {}), ...share(runs) });
  say();
  let earlier: ExecutionBatch | null = null;
  if (plan.baselineAgent) {
    earlier = await runBatch(daemon, request(plan.baselineAgent, 1, 1), plan.baselineAgent, signal);
    const unknown = earlier.cases.filter(item => item.status === "inconclusive");
    if (unknown.length) stop(`${plural(unknown.length, "baseline case")} could not be checked: ${unknown.map(item => item.caseName).join(", ")}. There is nothing to compare with.`);
    [baseline] = earlier.experimentIds;
  }
  const batch = await runBatch(daemon, request(plan.agent, plan.runs, plan.needs), plan.agent, signal);
  return decide(daemon, { experimentIds: batch.experimentIds, baseline, policy, format: plan.format, output: plan.output, compared: () => sayWhichBaseline(daemon, flags.file, datasetId, plan.baselineAgent ? `${plan.baselineAgent}, run by this command` : plan.baseline, file), confirm: async () => {
    if (earlier) await assertNoLateSteps(daemon, earlier.id, plan);
    await assertNoLateSteps(daemon, batch.id, plan);
  } });
}

/** Never starts a daemon: a pipeline must decide itself what runs on its machine. */
export async function cmdEval(args: string[], defaultUrl: string): Promise<number> {
  const [verb, ...rest] = args;
  if (verb === "prove") return (await import("./cli-prove")).proveFromTerminal(rest, defaultUrl);
  // Everything after -- belongs to the person's own command, also a --help.
  if (verb === "exec") return (await import("./command-cli")).cmdExec(rest, defaultUrl);
  if (verb === "check") return (await import("./cli-check")).checkEvaluation(rest, "runphantom eval check", defaultUrl);
  if (verb === "play") return (await import("./play-cli")).cmdPlay(rest, defaultUrl);
  if (!verb || verb === "--help" || verb === "-h" || rest.includes("--help")) { console.log(HELP); return verb ? 0 : 2; }
  if (verb === "baseline") return (await import("./cli-baseline")).cmdBaseline(rest, defaultUrl);
  const abort = new AbortController(), cancel = () => abort.abort();
  const signals: NodeJS.EventEmitter = process;
  signals.once("SIGINT", cancel).once("SIGTERM", cancel);
  try {
    if (verb !== "sync" && verb !== "run") stop(`Unknown command: eval ${verb}. See runphantom eval --help.`);
    const flags = parseFlags(rest, verb === "sync" ? SHARED : RUN), daemon = new Daemon(flags.text.get("--url") ?? defaultUrl);
    return await (verb === "sync" ? sync(flags, daemon) : run(flags, daemon, abort.signal));
  } catch (cause) {
    say(cause instanceof Stop || cause instanceof EvaluationError ? cause.message : "The command stopped after an internal error.");
    return 2;
  } finally { signals.off("SIGINT", cancel).off("SIGTERM", cancel); }
}
