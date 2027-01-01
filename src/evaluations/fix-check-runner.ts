import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { canStartAgent, discoverReplayAgents, ensureAgentEndpointDetailed, getAgentEndpoint } from "../agents-config";
import { deleteRun, getRunWithSpans } from "../db";
import { promoteLocalReplayRun, runReplay, type ReplaySink } from "../replay";
import { getReplayTraces } from "../replay-map";
import { changedSince } from "./late-steps";
import { idsNamedIn, namesAnotherCall } from "./turn-evidence";
import type { BatchRecord } from "./execution-batches";
import { PROGRAM_IN_PROJECT } from "../source-paths";
import { observationReplayUnavailable } from "../spans/normalized";
import { compareCode, type CodeVersion } from "./code-change";
import { recordCodeVersion, rewrittenFiles, type RecordedCode } from "./code-version";
import { codeChangeView, readRunCode, saveRunCode } from "./code-version-store";
import type { ExtensionContext } from "./extensions/types";
import { comparisonProblem, fixCheck, LATE_STEPS, NOT_FAILED, PENDING, stable, withLateRuns, withoutProof, type Repeat } from "./fix-check";
import { FIX_CHECK_LIMITS as L, noResultOf, resultOf, YOUR_COMMAND, type CheckSource, type CommandFixCheckRequest, type FixCheck, type FixCheckPlan, type FixCheckRepeat, type FixCheckRequest, type FixCheckSource, type FixCheckView, type FixLoopOverview, type GradedCheck, type JudgeLimit, type SaveCaseRequest } from "./fix-loop-protocol";
import { callCeiling } from "./judge-consent";
import { missingKey, planCheck } from "./judge-estimate";
import { scoreGap } from "./judge";
import { readLocalJudge } from "./judge-local";
import { judgeEvidence, judgeInputs, requirementsRequest, scoreRequest } from "./judge-request";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION } from "./evaluator-versions";
import { summarizeJudgeSpend } from "./judge-usage";
import { loadSnapshot } from "./loader";
import { ownCommandOf } from "./own-command";
import { isEmptyReply } from "./empty-reply";
import { EVALUATION_LIMITS, type CaseResult, type DatasetCase, type DatasetCaseDraft, type RubricRule, type RuleResult, type Snapshot, type Status } from "./protocol";
import { boundRuleResult, evaluateRule, evaluatorVersion } from "./rules";
import { endingGap, withholdPass } from "./run-ending";
import { readRunFailure } from "./run-error";
import { pendingCase, type Judge } from "./service";
import { sanitizeSnapshotText } from "./snapshot";
import { getExperiment, getRevision } from "./store";
import { boundedText, EvaluationError, fields, object, parseId, parseJudgeConsent, parseRule } from "./validation";

interface Row { id: string; operation_key: string; request_digest: string; status: FixCheckView["status"]; run_id: string | null; record: string | null; created_at: number }
/** Everything that a clear must remove. */
interface CheckRecord extends Omit<FixCheckView, "id" | "status" | "createdAt" | "result" | "progress"> {
  /** So that a failure rate is not taken over from another question. */
  expected: string | null;
  result: FixCheck;
  progress: { step: NonNullable<FixCheckView["progress"]>["step"]; repeat: number; startedAt: number } | null;
  /** What each graded run looked like and the ID it was given, so that later steps and a second trace are noticed. */
  evidence: Record<string, { state: string; eventId: string }>;
  outputSpanId: string | null;
  /** True when the repeats are known to have run one version of the code. */
  oneVersion: boolean;
}
export interface RunnerTiming { waitMs: number; quietMs: number; lateMs: number; callMs: number; errorWaitMs: number }
/** A trace exporter may hold steps back for five seconds, so the last repeat is looked at once more after that. A model judge waits as long, because its answer is paid for once. */
const TIMING: RunnerTiming = { waitMs: 30_000, quietMs: 2_000, lateMs: 6_000, callMs: L.CALL_MS, errorWaitMs: 5_000 };
const DEFAULT_PORT = 5947;
/** `gen_ai.agent.name` is not enough: a run can hold several agents, and only this attribute says which one to start again. */
const UNNAMED_AGENT = "This run does not name its agent, so Run Phantom cannot run it again. Set the attribute runphantom.event.name on the first step of a run to the agent's name in .runphantom/agents.yaml. Then record the failure again.";
const SETUP_HELP = "Run `runphantom replay register` in the repository of this agent. If it has no .runphantom/agents.yaml yet, open it in your coding agent and run /setup-agent-replay first. Then try again.";

function runCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > L.MAX_RUNS) throw new EvaluationError(`Choose 1 to ${L.MAX_RUNS} runs`);
  return value;
}
export function parseFixCheckSource(value: unknown): FixCheckSource {
  const source = object(value, "Check source");
  if (source.kind === "experiment") {
    fields(source, ["kind", "experimentId", "caseId"], "Check source");
    return { kind: "experiment", experimentId: parseId(source.experimentId), caseId: parseId(source.caseId) };
  }
  if (source.kind === "case") {
    fields(source, ["kind", "runId", "datasetId", "caseId"], "Check source");
    return { kind: "case", runId: parseId(source.runId), datasetId: parseId(source.datasetId), caseId: parseId(source.caseId) };
  }
  if (source.kind !== "rules") throw new EvaluationError("Choose which checks decide");
  fields(source, ["kind", "runId", "rules"], "Check source");
  if (!Array.isArray(source.rules) || source.rules.length > EVALUATION_LIMITS.MAX_RULES) throw new EvaluationError(`Use at most ${EVALUATION_LIMITS.MAX_RULES} checks`);
  return { kind: "rules", runId: parseId(source.runId), rules: source.rules.map(parseRule) };
}
export function parseFixCheckRequest(body: unknown): FixCheckRequest {
  const value = object(body, "Fix check");
  fields(value, ["source", "runs", "operationKey", "allowSideEffects", "allowModelJudges", "judgeConsent"], "Fix check");
  if (value.allowSideEffects !== true) throw new EvaluationError("A fix check runs your agent, which may call paid models and change real data. Confirm that first with allowSideEffects.");
  if (value.allowModelJudges !== undefined && value.allowModelJudges !== true) throw new EvaluationError("allowModelJudges must be true or left out");
  return { source: parseFixCheckSource(value.source), runs: runCount(value.runs), operationKey: parseId(value.operationKey), allowSideEffects: true,
    ...(value.allowModelJudges ? { allowModelJudges: true as const } : {}), ...(value.judgeConsent === undefined ? {} : { judgeConsent: parseJudgeConsent(value.judgeConsent) }) };
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Read from the stored steps and not from a snapshot, whose form can change with the next version of Run Phantom. Null when the run is gone. */
function traceState(database: Database, runId: string): string | null {
  const hash = createHash("sha256");
  let steps = 0;
  for (const row of database.query("SELECT id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,input_payload,output_payload,attributes,otlp_evidence FROM spans WHERE run_id=? ORDER BY id").iterate(runId)) { hash.update(JSON.stringify(row)); steps++; }
  return steps ? hash.digest("hex") : null;
}
const isRubric = (rule: { kind: string }) => rule.kind === "rubric";
const fold = (checks: readonly RuleResult[]): Status => checks.some(check => check.status === "fail") ? "fail" : !checks.length || checks.some(check => check.status !== "pass") ? "inconclusive" : "pass";
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }, timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
  if (signal.aborted) done();
});
/** The same words as in the trigger of migration 0019, which does this for a check that has ended. */
export const RUN_DELETED = "This run was deleted, and what its checks read was deleted with it.";
/** Leaves the verdict and the numbers, and removes every text that came from the run. */
function forget(repeat: FixCheckRepeat): void { repeat.checks = []; repeat.problem = RUN_DELETED; }
const FOREIGN_AGENT = "Run Phantom did not start this agent, so it cannot tell whether the agent had loaded the code on disk. If it does not reload changes, restart it and check again.";
/** Files that differ between two records, or that were written although they read the same. */
const writtenBetween = (before: RecordedCode, after: RecordedCode): string[] => {
  const change = compareCode(before.version, after.version);
  return (change.status === "changed" ? change.files.map(file => file.path) : rewrittenFiles(before, after)).slice(0, 200);
};
/** For work that cannot be stopped itself. What it still does after that is finding an agent, never running one. */
const untilStopped = <T>(work: Promise<T>, signal: AbortSignal) => new Promise<T>((resolve, reject) => {
  const stop = () => reject(signal.reason as Error);
  if (signal.aborted) { stop(); return; }
  signal.addEventListener("abort", stop, { once: true });
  work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
});
const shown = (text: unknown) => (sanitizeSnapshotText(text).value ?? "The agent gave a reason that cannot be shown.").slice(0, EVALUATION_LIMITS.MAX_REASON);
/** The runs list names a run by what was asked. Its recorded name is often that of a library call. */
const requestLine = (input: string | null): string | null => {
  const line = input?.trim().split("\n", 1)[0].trim() ?? "", letters = [...line.slice(0, 400)];
  return line ? letters.length > 100 ? `${letters.slice(0, 99).join("").trimEnd()}…` : line : null;
};

const NOTHING: FixCheckRepeat = { runId: null, status: "inconclusive", failure: null, problem: null, checks: [], durationMs: null, totalTokens: null, costUsd: null };
interface Original { result: CaseResult; runName: string; agent: string; outputSpanId: string | null; /** Judge checks that have no answer yet. */ unanswered: number[]; judge: FixCheckPlan["judge"]; /** What must be left of a limit to grade one new run. */ runUsd: number; minimumUsd: number; problem: string | null; terminalProblem: string | null }
interface Job { id: string; abort: AbortController; stopAs: "cancelled" | "interrupted"; done: Promise<void>; spent: () => FixCheckView["judgeSpend"] }
type Ask = (index: number, snapshot: Snapshot) => Promise<RuleResult>;
const FOREIGN_STEPS = "Some steps in the trace name another run. The agent must put only the steps of one run in a trace.";
/** `placeholder` is the ID that the agent was given. `error` stays also when a trace was found. `mark` separates the runs that existed before the call. */
interface ReplayOutcome { placeholder: string | null; runId: string | null; error: { code: string; message: string; status?: number } | null; mark: number }
/** `open` means that a step had not ended when the wait was over. */
interface Graded { repeat: Repeat; detail: FixCheckRepeat; state: string | null; open?: boolean }
/** The agent gave no complete answer in these cases, so it may still be at work. */
const UNANSWERED: ReadonlySet<string | undefined> = new Set(["agent_timeout", "agent_unreachable", "agent_bad_response"]);
/** What a gateway says when it gives up on an agent that goes on. */
const STILL_WORKING: ReadonlySet<number | undefined> = new Set([408, 502, 503, 504]);
/** A judge check without an answer. When a run lacks the evidence for it but failed another check, that failure still counts and the repeats go on. */
function silentJudge({ case: { rules, input, expectedAnswer }, checks, snapshot, inputMatch }: CaseResult): RuleResult | undefined {
  // It was never asked about a run with another input.
  if (inputMatch !== "match") return undefined;
  return checks.find((check, index) => {
    const rule = rules[index];
    if (rule.kind !== "rubric" || check.status !== "inconclusive" || check.requirements || check.score !== null || check.reason === PENDING) return false;
    return !checks.some(item => item.status === "fail") || (evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION ? judgeEvidence(rule, snapshot, input, expectedAnswer).gap : scoreGap(snapshot, input)) === null;
  });
}
/** Rounded up, so that a limit made from it is enough. */
const price = (usd: number) => `$${(Math.ceil(usd * 10_000 - 1e-9) / 10_000).toFixed(4)}`;
const sentence = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;
/** Before a judge has read the original run, nobody can say that it did not fail. */
const unread = (result: FixCheck, waiting: boolean): FixCheck => waiting ? { ...result, notes: result.notes.filter(note => note !== NOT_FAILED) } : result;

const TWO_TRACES = "Two traces claim this run, so neither can be trusted.";
const none = (problem: string, code: CodeVersion | null): Graded => ({ repeat: { result: null, signature: null, code }, detail: { ...NOTHING, problem }, state: null });

/** Repeats one failed input against the code on disk and lets the checks decide. One check runs at a time, one repeat at a time. */
export class FixCheckRunner {
  readonly #context: ExtensionContext; readonly #db: Database; readonly #timing: RunnerTiming;
  #job: Job | null = null;
  /** Hashing a long trace takes time, and the overview is read often. Every arrival of steps removes its entry. */
  readonly #states = new Map<string, string | null>();
  constructor(context: ExtensionContext, timing: Partial<RunnerTiming> = {}) {
    this.#context = context; this.#db = context.database; this.#timing = { ...TIMING, ...timing };
    // The agent may have acted, so nothing is sent again.
    for (const row of this.#db.query("SELECT * FROM evaluation_fix_checks WHERE status='running'").all() as Row[]) {
      this.#write(row.id, "interrupted", record => { record.problem = "Run Phantom restarted during this check. Nothing was sent again.";
        // A call may have left just before the end, and nobody was there to write it down.
        const { calls } = this.#db.query("SELECT count(*) calls FROM provider_spend WHERE operation_id=? AND purpose='judge' AND NOT (status='settled' AND cost_known=1 AND charged_microusd=0)").get(row.id) as { calls: number };
        if (calls > (record.judgeSpend?.calls ?? 0)) record.judgeSpend = { calls, costUsd: null }; });
    }
  }

  #row(id: string): Row {
    const row = this.#db.query("SELECT * FROM evaluation_fix_checks WHERE id=?").get(id) as Row | null;
    if (!row) throw new EvaluationError("Fix check not found", 404);
    return row;
  }
  #record(row: Row): CheckRecord {
    if (row.record === null) throw new EvaluationError("The results of this fix check were removed. Start a new one.", 410);
    return JSON.parse(row.record) as CheckRecord;
  }
  /** Writes nothing once the check has ended or was cleared. */
  #write(id: string, status: FixCheckView["status"], change: (record: CheckRecord) => void): void {
    this.#db.transaction(() => {
      const row = this.#row(id);
      if (row.status !== "running" || row.record === null) return;
      const record = this.#record(row);
      change(record);
      // The job still holds what it read, so a run that was deleted in the meantime would come back with the next write.
      for (const repeat of record.repeats) if (repeat.runId !== null && !this.#exists(repeat.runId)) { forget(repeat); for (const item of record.result.repeats) if (item.runId === repeat.runId && item.problem !== null) item.problem = RUN_DELETED; }
      if (status !== "running") {
        // The agent had the input, so leaving this run out would hide that it may have acted.
        if (status !== "completed" && record.progress?.step === "repeat" && record.repeats.length < record.progress.repeat) record.repeats.push({ ...NOTHING, problem: "Stopped before it finished. It may have changed data." });
        record.progress = null; record.completedAt = Date.now();
      }
      if (status !== "running" && !this.#exists(record.runId)) { this.#db.query("UPDATE evaluation_fix_checks SET status=?,record=NULL,run_id=NULL WHERE id=?").run(status, id); return; }
      this.#db.query("UPDATE evaluation_fix_checks SET status=?,record=? WHERE id=?").run(status, JSON.stringify(record), id);
    }).immediate();
  }

  #exists(runId: string): boolean { return !!this.#db.query("SELECT 1 FROM runs WHERE id=?").get(runId); }

  #load(source: FixCheckSource): Original {
    if (source.kind === "experiment") {
      const experiment = getExperiment(source.experimentId);
      if (experiment.status !== "completed") throw new EvaluationError("That experiment has not finished", 409);
      const saved = resultOf(experiment.results, source.caseId);
      if (!saved) throw new EvaluationError(noResultOf(source.caseId), 404);
      // Checked by an older version of a check, its answer cannot be compared with a new one. The saved evidence can be read again.
      const checks = saved.case.rules.map((rule, index) => saved.checks[index]?.evaluatorVersion === evaluatorVersion(rule) ? saved.checks[index]
        : isRubric(rule) ? null : saved.inputMatch === "match" ? evaluateRule(rule, saved.snapshot, { frozenEvidence: true }) : saved.checks[index]);
      return this.#describe(saved, checks, saved.snapshot.output.source === "selected" ? saved.snapshot.output.spanId : null);
    }
    let item: DatasetCase, outputSpanId: string | null = null;
    if (source.kind === "case") {
      const found = getRevision(source.datasetId).cases.find(entry => entry.id === source.caseId);
      if (!found) throw new EvaluationError("That case is no longer in its dataset", 404);
      item = found;
      if (item.sourceRunId === source.runId) outputSpanId = item.sourceSpanId;
    } else item = { id: "fix-check", name: "Fix check", input: null, sourceRunId: source.runId, sourceSpanId: null, sourceOutput: null, tags: [], rules: source.rules,
      sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null };
    const snapshot = loadSnapshot(source.runId, outputSpanId ?? undefined);
    if (source.kind === "rules") item.input = snapshot.input;
    const result = pendingCase(item, source.runId, snapshot);
    return this.#describe(result, item.rules.map(rule => isRubric(rule) || result.inputMatch !== "match" ? null : evaluateRule(rule, snapshot)), outputSpanId);
  }
  #describe(base: CaseResult, checks: Array<RuleResult | null>, outputSpanId: string | null): Original {
    const unanswered = base.inputMatch === "match" ? checks.flatMap((check, index) => check ? [] : [index]) : [];
    const graded = checks.map((check, index) => check ?? (base.inputMatch === "match" || base.checks[index].reason !== PENDING ? base.checks[index] : { ...base.checks[index], reason: "Not checked, because the input of this run cannot be compared." })), judge = judgePlan(base, unanswered, checks.some(check => check?.status === "fail"));
    const result: CaseResult = { ...base, checks: graded, status: fold(graded) };
    const run = this.#db.query("SELECT name,display_name,event_name FROM runs WHERE id=?").get(base.runId) as { name: string | null; display_name: string | null; event_name: string | null } | null;
    const agent = (run?.event_name ?? "").replace(/^replay:/, "");
    return { result, outputSpanId, unanswered, agent, judge: judge.plan, runUsd: judge.runUsd, minimumUsd: judge.minimumUsd, runName: shown(run?.display_name ?? requestLine(base.snapshot.input) ?? run?.name ?? base.snapshot.runName), problem: this.#problem(result, !!run, unanswered, outputSpanId) ?? judge.problem,
      terminalProblem: comparisonProblem(result) && !unanswered.length ? comparisonProblem(result) : !run ? "The original run was deleted, so new runs cannot be compared with it." : this.#chosenStep(result, outputSpanId)
        ?? (unanswered.length ? "The model judge has not read the original run with this version of its check. Regrade the experiment first." : judge.problem) };
  }
  #problem(result: CaseResult, exists: boolean, unanswered: number[], outputSpanId: string | null): string | null {
    // A judge check without an answer may still turn out to be the one that failed.
    const failed = result.checks.some(check => check.status === "fail"), problem = comparisonProblem(result);
    if (problem && !(unanswered.length && !failed && result.inputMatch === "match" && result.snapshot.origin !== "promptRun")) return problem;
    if (!exists) return "The original run was deleted, so its input cannot be sent again.";
    const { spans } = getRunWithSpans(result.runId);
    if (spans.some(span => observationReplayUnavailable(span.normalized.capture))) return "This run was only partly observed, so its input cannot be sent again.";
    if (!spans.some(span => span.span_type?.includes("LLM"))) return "This run has no recorded model call, so Run Phantom does not know what to send.";
    return this.#chosenStep(result, outputSpanId);
  }
  #chosenStep(result: CaseResult, outputSpanId: string | null): string | null {
    if (outputSpanId !== null && result.case.rules.some(rule => !["tools", "toolCount", "toolArgument", "budget", "errors", "calls", "limit", "toolInput", "reported"].includes(rule.kind))) {
      let own: string | null = null;
      try { own = loadSnapshot(result.runId).output.spanId; } catch { /* Then it is not the same step either. */ }
      if (own !== outputSpanId) return "The response of this run was chosen by hand. Run Phantom cannot find the same step in a new run.";
    }
    return null;
  }

  async plan(source: FixCheckSource, port = DEFAULT_PORT): Promise<FixCheckPlan> {
    const original = this.#load(source), known = getAgentEndpoint(original.agent);
    const ready = !!(known?.url || known?.command) || !!original.agent && !!(await discoverReplayAgents())[original.agent];
    const label = ownCommandOf(this.#db, original.result.runId), terminal = source.kind === "experiment" && original.terminalProblem === null
      ? { command: `${PROGRAM_IN_PROJECT} eval prove --experiment ${source.experimentId} --case ${original.result.caseId}${port === DEFAULT_PORT ? "" : ` --url http://127.0.0.1:${port}`} -- ${YOUR_COMMAND}`, own: label !== null } : null;
    const unknown = label !== null ? `Your own command (${shown(label)}) made this run, so only you can start it again. ${terminal ? "Run it from your terminal." : "Choose a failed case from an experiment to get the command for your terminal."}`
      : `Run Phantom does not know how to run ${shown(original.agent)}. ${SETUP_HELP}${terminal ? " Or run your agent from your terminal." : ""}`;
    return { terminal, terminalProblem: original.terminalProblem, runId: original.result.runId, runName: original.runName, agent: shown(original.agent), agentReady: ready, checks: gradedChecks(original.result),
      judge: original.judge,
      busy: this.#busy(), problem: original.problem ?? (ready ? null : original.agent || label !== null ? unknown : `${UNNAMED_AGENT}${terminal ? " You can run your agent from your terminal." : ""}`) };
  }

  #busy(): FixCheckPlan["busy"] {
    if (!this.#job) return null;
    const { id, run_id: runId, record } = this.#row(this.#job.id);
    return record === null || runId === null ? null : { id, runId, runName: (JSON.parse(record) as CheckRecord).runName };
  }
  start(body: unknown, generation: symbol): FixCheckView {
    this.#context.authority.assertCurrent(generation);
    const request = parseFixCheckRequest(body), requestDigest = digest(request);
    const prior = this.#db.query("SELECT * FROM evaluation_fix_checks WHERE operation_key=?").get(request.operationKey) as Row | null;
    if (prior) {
      if (prior.request_digest !== requestDigest) throw new EvaluationError("This request was already used for another fix check", 409);
      return this.#view(prior);
    }
    if (this.#job) throw new EvaluationError(`A fix check of ${this.#busy()?.runName ?? "another run"} is running. Wait for it to finish, or stop it.`, 409);
    const original = this.#load(request.source);
    if (original.problem) throw new EvaluationError(original.problem, 409);
    if (!original.agent) throw new EvaluationError(UNNAMED_AGENT, 409);
    const id = randomUUID();
    // A refusal must come before the agent has done anything.
    const calls = original.judge.perRun * request.runs + original.judge.original;
    if (request.judgeConsent && request.judgeConsent.maxCalls < calls) throw new EvaluationError(`This check needs up to ${calls} judge calls, and the limit allows ${request.judgeConsent.maxCalls}.`);
    const minimum = original.minimumUsd;
    if (request.judgeConsent && request.judgeConsent.maxCostUsd < minimum) throw new EvaluationError(`Allow at least ${price(minimum)} for the model judge. ${original.judge.original ? "It reads the original run first, and grading" : "Grading"} a new run needs at least ${price(original.runUsd)}.`);
    const judge = original.result.case.rules.some(isRubric) ? this.#context.evaluations.chooseJudge(id, [original.result.case], request) : null;
    const { result } = original, before = this.#failedBefore(result);
    const record: CheckRecord = { completedAt: null, runId: result.runId, runName: original.runName, agent: shown(original.agent), source: request.source.kind === "experiment" ? { ...request.source, caseId: result.caseId } : request.source, planned: request.runs, caseName: request.source.kind === "rules" ? null : result.caseName, checks: gradedChecks(result),
      progress: { step: original.unanswered.length ? "original" : "agent", repeat: 0, startedAt: Date.now() }, repeats: [], result: unread(fixCheck({ original: { result, signature: null, code: null }, planned: request.runs, repeats: [], before }), original.unanswered.length > 0),
      code: null, codeProblem: null, changedDuring: [], judgeSpend: null, problem: null, savedCase: null, evidence: {}, outputSpanId: original.outputSpanId, oneVersion: false, expected: expectedOf(result) };
    this.#db.transaction(() => {
      this.#insert(id, request.operationKey, requestDigest, "running", record);
    }).immediate();
    const job: Job = { id, abort: new AbortController(), stopAs: "cancelled", done: Promise.resolve(), spent: () => null };
    this.#job = job;
    job.done = this.#run(job, original, request, before, judge, generation).catch(error => {
      if (!job.abort.signal.aborted) console.error("[runphantom] A fix check stopped.", error);
      this.#write(id, job.abort.signal.aborted ? job.stopAs : "interrupted", record => {
        // The call that was cut off was sent, so it counts too.
        record.judgeSpend = job.spent() ?? record.judgeSpend;
        record.problem ??= !job.abort.signal.aborted ? "Run Phantom could not finish this check." : job.stopAs === "cancelled" ? "Stopped by you. A run that had started may still have changed data." : "Run Phantom closed during this check. Nothing was sent again.";
      });
    }).finally(() => { if (this.#job === job) this.#job = null; });
    return this.#view(this.#row(id));
  }

  #insert(id: string, operationKey: string, requestDigest: string, status: "running" | "completed", record: CheckRecord): void {
    this.#db.query(`UPDATE evaluation_fix_checks SET record=NULL,run_id=NULL WHERE id IN (SELECT id FROM evaluation_fix_checks WHERE record IS NOT NULL AND status<>'running' ORDER BY created_at DESC,id LIMIT -1 OFFSET ?)`).run(L.RECORDS - 1);
    this.#db.query("INSERT INTO evaluation_fix_checks(id,operation_key,request_digest,status,run_id,record,created_at) VALUES(?,?,?,?,?,?,?)").run(id, operationKey, requestDigest, status, record.runId, JSON.stringify(record), Date.now());
  }
  async #run(job: Job, original: Original, { runs: planned, judgeConsent }: FixCheckRequest, before: { runs: number; failed: number } | null, judge: Judge | null, generation: symbol): Promise<void> {
    const { signal } = job.abort, { result } = original, caseItem = result.case;
    /** Why the next run could not be graded any more, so that the agent does not act for nothing. */
    const spentUp = (): string | null => {
      if (!judgeConsent || !original.runUsd) return null;
      const { chargedMicrousd, heldMicrousd } = this.#context.spend.operation(job.id), left = judgeConsent.maxCostUsd - (chargedMicrousd + heldMicrousd) / 1_000_000;
      return left < original.runUsd ? `The cost limit has $${Math.max(0, left).toFixed(4)} left, and grading another run needs at least ${price(original.runUsd)}.` : null;
    };
    const current = () => { signal.throwIfAborted(); this.#context.authority.assertCurrent(generation); };
    const save = (change: (record: CheckRecord) => void) => { current(); this.#write(job.id, "running", change); };
    const end = (change: (record: CheckRecord) => void) => { current(); this.#write(job.id, "completed", change); };
    const ask: Ask = async (index, snapshot) => { const answer = boundRuleResult(withholdPass(await judge!(caseItem.rules[index] as RubricRule, snapshot, caseItem.input, { signal, ...(caseItem.expectedAnswer ? { expectedAnswer: caseItem.expectedAnswer } : {}) }), snapshot)); answers.push(answer); return answer; };

    /** Every answer that was paid for, also one that a later grade replaced. */
    const answers: RuleResult[] = [], spent = () => { const spend = summarizeJudgeSpend([{ ...result, checks: answers }]); return spend ? { calls: spend.calls, costUsd: spend.costUnavailableCalls ? null : spend.costUsd } : null; };
    job.spent = spent;
    for (const index of original.unanswered) { result.checks[index] = await ask(index, result.snapshot); current(); }
    result.status = fold(result.checks);
    const code = readRunCode(this.#db, result.runId), first: Repeat = { result, signature: readRunFailure(this.#db, result.runId, original.agent), code };
    const problem = comparisonProblem(result), silent = original.unanswered.length ? silentJudge(result) ?? (problem ? original.unanswered.map(index => result.checks[index]).find(check => check.status === "inconclusive") : undefined) : undefined;
    if (problem || silent) { end(record => { record.checks = gradedChecks(result); record.judgeSpend = spent(); record.problem = silent ? `The model judge could not decide about the original run. ${sentence(silent.reason)}` : problem; record.result = unread(fixCheck({ original: first, planned, repeats: [], before }), !!silent); }); return; }
    save(record => { record.checks = gradedChecks(result); record.progress = { step: "agent", repeat: 0, startedAt: Date.now() }; });

    const empty = spentUp();
    if (empty) { end(record => { record.judgeSpend = spent(); record.problem = empty; }); return; }
    // The folder of the agent is known only once it answers. This may start it, which the person has agreed to.
    // An agent that Run Phantom started earlier still holds the code of that time, so it is started again.
    const home = getAgentEndpoint(original.agent)?.cwd, version = (folder: string | undefined): Promise<RecordedCode> | RecordedCode => folder ? recordCodeVersion(folder, { signal }) : { version: null, stamps: null, problem: "The agent did not say which folder it runs in." };
    const start = async () => {
      const before = await version(home), endpoint = await untilStopped(ensureAgentEndpointDetailed(original.agent, { restart: true }), signal), folder = endpoint.config?.cwd ?? endpoint.cwd, code = await version(folder);
      current();
      return { endpoint, folder, code, written: endpoint.attemptedStart ? writtenBetween(before, code) : [] };
    };
    let started = await start();
    // A first start may leave files behind, such as compiled modules. A second one must not.
    if (started.written.length) started = await start();
    const { endpoint, folder, written } = started;
    if (!endpoint.config?.url) {
      end(record => { record.problem = endpoint.registered ? `Run Phantom could not start ${record.agent}.${endpoint.logPath ? ` Its log is ${endpoint.logPath}.` : ""}` : `Run Phantom does not know how to run ${record.agent}. ${SETUP_HELP}`; });
      return;
    }
    if (written.length) { end(record => { record.changedDuring = written; record.problem = `Files changed while ${record.agent} was starting, so its code is not known. Check again. A file that the agent writes itself belongs in .gitignore.`; }); return; }
    const foreign = !endpoint.attemptedStart;
    if (foreign && canStartAgent(original.agent)) {
      end(record => { record.problem = `${record.agent} was already running and Run Phantom cannot restart it, so it may still use older code. Stop the process at ${new URL(endpoint.config!.url!).host}, then check again. Run Phantom then starts it with the code on disk.`; });
      return;
    }
    const read = () => version(folder);
    const repeats: Repeat[] = [], details: FixCheckRepeat[] = [], evidence: CheckRecord["evidence"] = {}, ids: string[] = [];
    let recorded: RecordedCode = started.code, changedDuring: string[] = [], stopped: string | null = null, lastEnd = 0;
    const fill = (record: CheckRecord) => {
      const { version } = recorded, folded = fixCheck({ original: first, planned, repeats, before, codeAfter: version, rewritten: changedDuring.length > 0 });
      record.result = foreign ? { ...folded, notes: [FOREIGN_AGENT, ...folded.notes] } : folded;
      record.repeats = details.map((item, index) => ({ ...item, status: folded.repeats[index].status, failure: folded.repeats[index].failure, problem: item.problem ?? folded.repeats[index].problem }));
      record.judgeSpend = spent(); record.evidence = evidence; record.changedDuring = changedDuring; record.problem = stopped;
      record.code = codeChangeView(compareCode(code, version), code, version); record.codeProblem = recorded.problem;
      record.oneVersion = repeats.every(item => item.code) && !changedDuring.length;
    };
    const keep = (index: number, { repeat, detail, state }: Graded) => {
      repeats[index] = repeat; details[index] = detail;
      if (repeat.result && state) evidence[repeat.result.runId] = { state, eventId: ids[index] };
    };

    for (let index = 0; index < planned && !stopped; index++) {
      save(record => { fill(record); record.progress = { step: "repeat", repeat: index + 1, startedAt: Date.now() }; });
      const used: RecordedCode = recorded, outcome = await this.#replay(result.runId, original, signal);
      current();
      ids[index] = outcome.placeholder ?? "";
      const graded = await this.#grade(outcome, original, ask, used.version, signal, current);
      keep(index, graded); lastEnd = Date.now();
      // A version that cannot be saved is only a missing version. The agent has run, and its result still counts.
      if (graded.repeat.result && used.version) try { saveRunCode(this.#db, graded.repeat.result.runId, used.version); } catch (error) { console.error("[runphantom] The code version of a run could not be saved.", error); }
      const next = await read();
      current();
      const change = compareCode(used.version, next.version), last = index + 1 === planned;
      changedDuring = writtenBetween(used, next);
      // The same version again keeps its object, so that it is not compared with itself for every pair of runs.
      recorded = change.status === "same" ? { ...next, version: used.version } as RecordedCode : next;
      // Once a repeat left no trace, another would only act on real data again without telling us more. One that has not ended may still be at work.
      // Without this answer the fix cannot be proven any more, so another run would act on real data for nothing.
      const refused = graded.repeat.result && silentJudge(graded.repeat.result);
      if (!last && (graded.open || STILL_WORKING.has(outcome.error?.status) || outcome.error?.code === "agent_timeout" || graded.repeat.result && UNANSWERED.has(outcome.error?.code))) stopped = `Stopped after ${index + 1} of ${planned}, because the agent may still be working on that run.`;
      else if (!graded.repeat.result && !last) stopped = `Stopped after ${index + 1} of ${planned}, because a run without a trace proves nothing.`;
      else if (refused && !last) stopped = `Stopped after ${index + 1} of ${planned}, because the model judge gave no answer. ${sentence(refused.reason)}`;
      else if (changedDuring.length && !last) stopped = `Stopped after ${index + 1} of ${planned}.`;
      if (!last && !stopped) { const empty = spentUp(); if (empty) stopped = `Stopped after ${index + 1} of ${planned}. ${empty}`; }
      save(fill);
    }

    save(record => { record.progress = { step: "late", repeat: repeats.length, startedAt: Date.now() }; });
    if (repeats.some(item => item.result)) await sleep(Math.max(0, lastEnd + this.#timing.lateMs - Date.now()), signal);
    current();
    for (const [index, { result: graded, code: used, unproven }] of repeats.entries()) {
      if (!graded) continue;
      const { runId } = graded, seen = evidence[runId];
      if (this.#hasOther(runId, seen.eventId)) { keep(index, none(TWO_TRACES, used)); continue; }
      if (this.#foreign(runId, seen.eventId, original)) { keep(index, none(FOREIGN_STEPS, used)); continue; }
      const snapshot = traceState(this.#db, runId) === seen.state ? null : this.#snapshot(runId);
      if (!snapshot) continue;
      // The judge has answered once. Asking again would cost more calls than the person agreed to.
      keep(index, caseItem.rules.some(isRubric) ? none("More steps arrived after the model judge had read this run.", used) : await this.#gradeRun(runId, snapshot, original, ask, used, unproven ?? null, current));
    }
    end(fill);
  }

  /**
   * Answers for runs that a person's own command made with `runphantom eval prove … -- command`. The terminal only names the command.
   * Which runs it made, how they were graded and what changed since then all come from this database.
   */
  fromCommand(body: unknown, generation: symbol): FixCheckView {
    this.#context.authority.assertCurrent(generation);
    const value = object(body, "Fix check");
    fields(value, ["source", "commandId"], "Fix check");
    const request: CommandFixCheckRequest = { source: parseFixCheckSource(value.source), commandId: parseId(value.commandId) }, { source, commandId } = request, operationKey = `command:${commandId}`, requestDigest = digest(request);
    if (source.kind !== "experiment") throw new EvaluationError("Name the experiment and the case that failed");
    const prior = this.#db.query("SELECT * FROM evaluation_fix_checks WHERE operation_key=?").get(operationKey) as Row | null;
    if (prior) {
      if (prior.request_digest !== requestDigest) throw new EvaluationError("These runs were already used for another fix check", 409);
      return this.#view(prior);
    }
    const failed = getExperiment(source.experimentId), original = this.#load(source);
    if (original.terminalProblem !== null) throw new EvaluationError(original.terminalProblem, 409);
    const row = this.#db.query("SELECT status,experiment_ids ids,record FROM dataset_execution_batches WHERE id=? AND record IS NOT NULL").get(commandId) as { status: string; ids: string; record: string } | null, batch = row && JSON.parse(row.record) as BatchRecord;
    if (!row || !batch?.ownCommand) throw new EvaluationError("Run Phantom has no record of that command", 404);
    // One that was stopped keeps what it graded, and its missing runs count as unknown.
    if (row.status === "running") throw new EvaluationError("That command has not finished its runs", 409);
    if (batch.proves?.experimentId !== source.experimentId || batch.proves.caseId !== source.caseId) throw new EvaluationError("That command was not started to prove this fix", 409);
    if (batch.datasetId !== failed.datasetId || batch.version !== failed.datasetVersion || batch.cases.length !== 1 || batch.cases[0].id !== source.caseId) throw new EvaluationError("That command ran another case or another revision", 409);

    const { result } = original, code = readRunCode(this.#db, result.runId), evidence: CheckRecord["evidence"] = {}, saved = (JSON.parse(row.ids) as string[]).map(getExperiment);
    const graded = saved.map((experiment, index): Graded => {
      const found = experiment.results.find(item => item.caseId === source.caseId), trace = batch.graded.find(item => item.pass === index + 1 && item.caseId === source.caseId);
      if (experiment.status !== "completed" || !found || trace?.runId !== found.runId) return none(experiment.partial?.missing.find(item => item.caseId === source.caseId)?.detail ?? "This run left nothing to check.", null);
      const used = readRunCode(this.#db, found.runId), state = traceState(this.#db, found.runId);
      if (state === null) return none("This run was deleted before it was counted.", used);
      if (trace.late || changedSince(this.#db, trace)) return none(LATE_STEPS, used);
      evidence[found.runId] = { state, eventId: trace.attemptId };
      return this.#read(found, original, used, this.#brokenOff(found.snapshot), state);
    });
    const repeats = graded.map(item => item.repeat), planned = batch.runsPerCase, before = this.#failedBefore(result), version = repeats.map(item => item.code).filter(item => item !== null).at(-1) ?? null;
    const first: Repeat = { result, signature: readRunFailure(this.#db, result.runId, original.agent), code }, folded = fixCheck({ original: first, planned, repeats, before, codeAfter: version });
    const spend = summarizeJudgeSpend(repeats.flatMap(item => item.result ?? [])), id = randomUUID();
    const record: CheckRecord = { completedAt: Date.now(), runId: result.runId, runName: original.runName, agent: shown(batch.endpointName), source, planned, caseName: result.caseName, checks: gradedChecks(result), progress: null,
      repeats: graded.map(({ detail }, index) => ({ ...detail, status: folded.repeats[index].status, failure: folded.repeats[index].failure, problem: detail.problem ?? folded.repeats[index].problem })), result: folded,
      code: codeChangeView(compareCode(code, version), code, version), codeProblem: version ? null : "The folder of your command is no Git repository, or its files could not be read.", changedDuring: [], judgeSpend: spend ? { calls: spend.calls, costUsd: spend.costUnavailableCalls ? null : spend.costUsd } : null,
      problem: graded.length < planned ? `Stopped after ${graded.length} of ${planned}.` : null, savedCase: null, evidence, outputSpanId: original.outputSpanId, oneVersion: repeats.every(item => item.code), expected: expectedOf(result) };
    this.#db.transaction(() => { this.#insert(id, operationKey, requestDigest, "completed", record); }).immediate();
    return this.#view(this.#row(id));
  }

  /** Whether another trace carries the ID that this run was given. */
  #foreign(runId: string, callId: string, original: Original): boolean {
    return callId !== "" && namesAnotherCall(this.#db, runId, callId, { echoed: idsNamedIn(this.#db, original.result.runId) });
  }
  #hasOther(runId: string, eventId: string): boolean {
    if (!eventId) return false;
    const claims = this.#db.query("SELECT id FROM runs WHERE event_id=? LIMIT 3").all(eventId) as Array<{ id: string }>;
    return [...claims.map(row => row.id), ...getReplayTraces(eventId)].some(id => id !== runId && this.#db.query("SELECT 1 FROM spans WHERE run_id=? LIMIT 1").get(id));
  }
  #snapshot(runId: string): Snapshot | null { try { return loadSnapshot(runId); } catch { return null; } }

  async #replay(sourceRunId: string, original: Original, signal: AbortSignal): Promise<ReplayOutcome> {
    const { mark } = this.#db.query("SELECT coalesce(max(rowid),0) mark FROM runs").get() as { mark: number }, outcome: ReplayOutcome = { placeholder: null, runId: null, error: null, mark };
    const sink: ReplaySink = {
      writableEnded: false, destroyed: false, end() {},
      write(chunk) {
        const event = JSON.parse(chunk.replace(/^data: /, "")) as { type: string; replayRunId?: string; code?: string; message?: string; status?: number };
        if (event.type === "replay_started") outcome.placeholder = event.replayRunId ?? null;
        else if (event.type === "replay_complete") outcome.runId = event.replayRunId ?? null;
        else if (event.type === "error") outcome.error = { code: event.code ?? "unknown", message: shown(event.message), ...(event.status ? { status: event.status } : {}) };
      },
    };
    const late = AbortSignal.timeout(this.#timing.callMs);
    await runReplay({ sourceRunId, mode: "local", currentCode: true, traceTimeoutMs: this.#timing.waitMs }, sink, (event, data) => this.#context.broadcast(event, data), { signal: AbortSignal.any([signal, late]) });
    if (late.aborted && !signal.aborted) outcome.error = { code: "agent_timeout", message: `The agent did not finish within ${Math.round(this.#timing.callMs / 60_000)} minutes.` };
    if (!outcome.runId && outcome.placeholder && outcome.error && !signal.aborted) {
      // An agent that fails often reports the failure and still sends its trace. That trace is the best evidence there is.
      const found = (await this.#context.waitForTraces([outcome.placeholder], { waitMs: this.#timing.errorWaitMs, quietMs: Math.min(this.#timing.quietMs, this.#timing.errorWaitMs / 2), signal, assertCurrent() {} })).get(outcome.placeholder);
      if (found?.runId) {
        outcome.runId = promoteLocalReplayRun({ placeholderRunId: outcome.placeholder, otlpRunId: found.runId, replayName: `Replay of ${original.runName}`,
          replayMetadata: JSON.stringify({ replay: { sourceRunId, mode: "local", model: null, overrides: { model: false, systemPrompt: false } } }) });
        this.#context.broadcast("spans", { runIds: [outcome.runId] });
      }
    }
    if (!outcome.runId && outcome.placeholder) {
      // A replay adds an empty run for the page that waits for it. No page waits here, and it would stay under Runs as a failed run.
      deleteRun(outcome.placeholder);
      this.#context.broadcast("spans", { runIds: [outcome.placeholder] });
    }
    return outcome;
  }

  async #grade(outcome: ReplayOutcome, original: Original, ask: Ask, code: CodeVersion | null, signal: AbortSignal, current: () => void): Promise<Graded> {
    const { placeholder, error } = outcome;
    if (!outcome.runId || !placeholder) return none(error?.message ?? "No trace arrived.", code);
    const deadline = Date.now() + this.#timing.waitMs, quietMs = original.result.case.rules.some(isRubric) ? this.#timing.lateMs : this.#timing.quietMs;
    for (;;) {
      const trace = (await this.#context.waitForTraces([placeholder], { waitMs: Math.max(0, deadline - Date.now()), quietMs, signal, assertCurrent: current })).get(placeholder);
      if (trace?.status === "conflicting") return none(TWO_TRACES, code);
      if (trace?.status !== "settled" || !trace.runId) return trace?.status === "unsettled" ? { ...none("Steps were still arriving when the wait ended.", code), open: true } : none("The trace was removed before it could be graded.", code);
      const row = this.#db.query("SELECT rowid mark FROM runs WHERE id=?").get(trace.runId) as { mark: number } | null;
      if (row && row.mark <= outcome.mark) return none("The agent sent its steps under a run that already existed, so this is not a new run.", code);
      if (this.#foreign(trace.runId, placeholder, original)) return none(FOREIGN_STEPS, code);
      const snapshot = this.#snapshot(trace.runId);
      if (!snapshot) return none("The trace is too large to grade, or it was removed.", code);
      // It is quiet, but a step has not ended. The end may still be on its way.
      if (snapshot.complete || Date.now() + quietMs >= deadline) return { ...await this.#gradeRun(trace.runId, snapshot, original, ask, code, error ? `The agent did not finish this run. ${error.message}` : null, current), open: !snapshot.complete };
      await sleep(500, signal);
      current();
    }
  }
  /** `unproven` keeps a pass from counting. An agent that broke off early passes every check for something that must not happen. */
  async #gradeRun(runId: string, snapshot: Snapshot, original: Original, ask: Ask, code: CodeVersion | null, unproven: string | null, current: () => void): Promise<Graded> {
    // Taken together with the snapshot, before anything else can arrive.
    const state = traceState(this.#db, runId), result = pendingCase(original.result.case, runId, snapshot);
    if (result.inputMatch === "match") for (const [index, rule] of result.case.rules.entries()) {
      result.checks[index] = isRubric(rule) ? snapshot.complete ? await ask(index, snapshot) : result.checks[index] : evaluateRule(rule, snapshot);
      current();
    }
    result.status = fold(result.checks);
    return this.#read(result, original, code, unproven ?? this.#brokenOff(snapshot), state);
  }
  #read(result: CaseResult, original: Original, code: CodeVersion | null, unproven: string | null, state: string | null): Graded {
    const { runId } = result, { durationMs, totalTokens, costUsd, costEstimated } = result.snapshot.metrics;
    return { repeat: { result, signature: readRunFailure(this.#db, runId, original.agent), code, unproven }, state,
      detail: { ...NOTHING, runId, status: result.status, durationMs, totalTokens, costUsd, ...(costEstimated ? { costEstimated } : {}), checks: result.checks.map(({ status, reason, actual, expected, requirements }) => ({ status, reason, actual, expected, ...(requirements ? { requirements } : {}) })) } };
  }

  /** Why the trace itself shows that the agent did not get to its end, or null. An agent may catch its own error and still answer "done". */
  #brokenOff(snapshot: Snapshot): string | null {
    return endingGap(snapshot) ?? (isEmptyReply(snapshot.output.value) ? "The run ended without a reply, so passing its checks proves nothing." : null);
  }

  /** Known only when an earlier check already repeated this input on the code that the original run used. */
  #failedBefore(original: CaseResult): { runs: number; failed: number } | null {
    const parent = this.#parent(original.runId);
    if (!parent) return null;
    const record = this.#record(parent), { counts, headline } = withLateRuns(record.result, this.#lateRuns(parent, record));
    const sameChecks = stable(record.checks.map(check => check.rule)) === stable(original.case.rules);
    return parent.status === "completed" && sameChecks && record.expected === expectedOf(original) && record.oneVersion && headline !== "Could not check" && counts.fail ? { runs: counts.pass + counts.fail, failed: counts.fail } : null;
  }
  #parent(runId: string): Row | null {
    return this.#db.query("SELECT f.* FROM evaluation_fix_checks f,json_each(f.record,'$.repeats') r WHERE f.record IS NOT NULL AND json_extract(r.value,'$.runId')=? ORDER BY f.created_at DESC LIMIT 1").get(runId) as Row | null;
  }

  #lateRuns(row: Row, record: CheckRecord): Set<string> {
    if (row.status === "running") return new Set();
    return new Set(Object.entries(record.evidence).flatMap(([runId, { state, eventId }]) => {
      const now = this.#state(runId);
      return now === null || now === state && !this.#hasOther(runId, eventId) ? [] : [runId];
    }));
  }
  #state(runId: string): string | null {
    let state = this.#states.get(runId);
    if (state === undefined) {
      if (this.#states.size >= 1000) this.#states.clear();
      state = traceState(this.#db, runId);
      // A run without steps was deleted, and nothing announces that its ID is used again.
      if (state !== null) this.#states.set(runId, state);
    }
    return this.#db.query("SELECT 1 FROM runs WHERE id=?").get(runId) ? state : null;
  }
  runsUpdated(runIds: readonly string[]): void { for (const id of runIds) this.#states.delete(id); }
  #view(row: Row): FixCheckView {
    const record = this.#record(row), { evidence: _evidence, outputSpanId: _outputSpanId, oneVersion: _oneVersion, expected: _expected, result: saved, progress, ...rest } = record;
    const settled = withLateRuns(saved, this.#lateRuns(row, record)), result = row.status === "completed" ? settled : withoutProof(settled), { verdict, headline, counts, before, notes } = result;
    return { id: row.id, status: row.status, createdAt: row.created_at, ...rest, progress: progress && { step: progress.step, repeat: progress.repeat, elapsedMs: Math.max(0, Date.now() - progress.startedAt) }, result: { verdict, headline, counts, before, notes },
      repeats: rest.repeats.map((item, index) => ({ ...item, ...(result.repeats[index] !== saved.repeats[index] ? { status: result.repeats[index].status, failure: null, problem: result.repeats[index].problem } : {}) })) };
  }
  get(id: string): FixCheckView { return this.#view(this.#row(id)); }

  overview(runId: string): FixLoopOverview {
    const rows = this.#db.query("SELECT * FROM evaluation_fix_checks WHERE run_id=? AND record IS NOT NULL ORDER BY created_at DESC,id LIMIT 20").all(runId) as Row[], parent = this.#parent(runId);
    return { runId, sources: this.#sources(runId), repeatOf: parent && parent.run_id ? { id: parent.id, runId: parent.run_id } : null,
      checks: rows.map(row => { const { id, status, createdAt, result, planned, source, caseName } = this.#view(row); return { id, status, createdAt, result, planned, source, caseName }; }) };
  }
  /** Failed results of this run first, then cases that were made from it. */
  #sources(runId: string): CheckSource[] {
    const results = this.#db.query(`SELECT i.experiment_id experimentId,i.case_id caseId,json_extract(e.summary,'$.name') experimentName,json_extract(e.summary,'$.datasetName') datasetName,e.created_at createdAt,
      (SELECT json_extract(r.value,'$.caseName') FROM json_each(e.data,'$.results') r WHERE json_extract(r.value,'$.caseId')=i.case_id) caseName
      FROM evaluation_case_index i JOIN evaluation_experiments e ON e.id=i.experiment_id WHERE i.run_id=? AND i.status='fail' AND i.origin='agentRun' ORDER BY e.created_at DESC LIMIT 50`)
      .all(runId) as Array<Omit<Extract<CheckSource, { kind: "experiment" }>, "kind">>;
    const cases = this.#db.query(`SELECT d.id datasetId,d.name datasetName,json_extract(c.value,'$.id') caseId,json_extract(c.value,'$.name') caseName FROM evaluation_datasets d
      JOIN evaluation_revisions v ON v.dataset_id=d.id AND v.version=d.latest_version,json_each(v.cases) c WHERE json_extract(c.value,'$.sourceRunId')=? ORDER BY d.created_at DESC LIMIT 5`)
      .all(runId) as Array<Omit<Extract<CheckSource, { kind: "case" }>, "kind">>;
    return [...results.map(item => ({ kind: "experiment" as const, ...item })), ...cases.map(item => ({ kind: "case" as const, ...item }))];
  }

  async cancel(id: string): Promise<FixCheckView> {
    this.#row(id);
    const job = this.#job;
    if (job?.id === id) { job.abort.abort(); await job.done; }
    return this.get(id);
  }
  async #stop(as: Job["stopAs"]): Promise<void> {
    const job = this.#job;
    if (!job) return;
    job.stopAs = as; job.abort.abort();
    await job.done;
  }
  beginClear(): Promise<void> { this.#states.clear(); return this.#stop("cancelled"); }
  close(): Promise<void> { return this.#stop("interrupted"); }

  saveCase(id: string, body: unknown): FixCheckView {
    const value = object(body, "Case");
    fields(value, ["name", "datasetId", "newDataset"], "Case");
    if ((value.datasetId === undefined) === (value.newDataset === undefined)) throw new EvaluationError("Choose a dataset or name a new one");
    const request: SaveCaseRequest = { name: boundedText(value.name, "Case name"), ...(value.datasetId === undefined ? { newDataset: boundedText(value.newDataset, "Dataset name") } : { datasetId: parseId(value.datasetId) }) };
    this.#db.transaction(() => {
      const row = this.#row(id), record = this.#record(row);
      if (row.status === "running") throw new EvaluationError("Wait for the fix check to finish", 409);
      if (record.source.kind !== "rules") throw new EvaluationError("These checks already belong to a case", 409);
      if (record.savedCase && this.#hasCase(record.savedCase)) throw new EvaluationError("This input is already saved as a case", 409);
      const draft: DatasetCaseDraft = { name: request.name, rules: record.checks.map(check => check.rule), sourceRunId: record.runId, ...(record.outputSpanId === null ? {} : { sourceSpanId: record.outputSpanId }) };
      const { evaluations } = this.#context, target = request.datasetId ?? evaluations.createDataset({ name: request.newDataset! }).datasetId, latest = getRevision(target);
      const others = latest.cases.map((item): DatasetCaseDraft => ({ id: item.id, name: item.name, tags: item.tags, rules: item.rules, ...(item.input === null ? {} : { input: item.input }),
        ...(item.sourceRunId === null ? {} : { sourceRunId: item.sourceRunId }), ...(item.sourceSpanId === null ? {} : { sourceSpanId: item.sourceSpanId }) }));
      const saved = evaluations.updateDataset(target, { expectedVersion: latest.version, cases: [...others, draft] }), added = saved.cases.at(-1)!;
      record.savedCase = { datasetId: target, datasetName: saved.datasetName, caseId: added.id, caseName: added.name };
      this.#db.query("UPDATE evaluation_fix_checks SET record=? WHERE id=?").run(JSON.stringify(record), id);
    }).immediate();
    return this.get(id);
  }
  #hasCase({ datasetId, caseId }: { datasetId: string; caseId: string }): boolean {
    try { return getRevision(datasetId).cases.some(item => item.id === caseId); } catch { return false; }
  }
}

/** Identifies the expected answer that a judge compared with. Null when no check reads one. */
const expectedOf = ({ case: { rules, expectedAnswer } }: CaseResult): string | null => expectedAnswer && rules.some(rule => rule.kind === "rubric" && rule.evidence?.expectedAnswer) ? digest(expectedAnswer) : null;
function gradedChecks({ case: { rules }, checks }: CaseResult): GradedCheck[] {
  return rules.map((rule, index) => { const { status, reason, actual, expected, spanIds, requirements } = checks[index]; return { rule, status, reason, actual, expected, spanIds, ...(requirements ? { requirements } : {}), judge: isRubric(rule) }; });
}

/** A run that a judge cannot read has nothing to measure. A new one is then expected to be about this long. */
const USUAL_PROMPT_BYTES = 32 * 1024;
/** A new answer or tool path can be longer than the original one, and a limit that is reached leaves the whole check undecided. */
const ROOM_FOR_LONGER_RUNS = 2;
/** The reply and the steps of a short run. */
const SHORT_RUN_BYTES = 4 * 1024;
/** The size of the question about a short run, when nothing is known but its input. */
function shortQuestion(rule: RubricRule, input: string): { promptBytes: number; maxOutputTokens: number } {
  const { promptBytes, maxOutputTokens } = evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION ? requirementsRequest(rule, { gap: null, record: { request: input, steps: [], reply: "" }, spans: [], systemPrompt: false, side: false })
    : rule.provider === "local" ? { promptBytes: 1, maxOutputTokens: 1 } : scoreRequest({ ...rule, provider: rule.provider }, input, "");
  return { promptBytes: promptBytes + SHORT_RUN_BYTES, maxOutputTokens };
}
/** What no other run of this agent and case would have either. Lost arguments or results may be the very fault that was fixed. */
function lastingGap(rule: RubricRule, { snapshot, case: { expectedAnswer } }: CaseResult): boolean {
  const prompt = snapshot.context?.systemPrompt, evidence = evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION;
  return rule.provider === "local" && readLocalJudge().config?.model !== rule.model || evidence && (!!rule.evidence?.expectedAnswer && !expectedAnswer || !rule.requirements && snapshot.complete && !(prompt?.status === "available" && prompt.values.length > 0) && !prompt?.status.match(/unreadable|shed/));
}
interface JudgePlan { plan: FixCheckPlan["judge"]; /** What must be left of a limit to grade one new run. */ runUsd: number; /** The lowest limit that lets a check begin and grade one new run. */ minimumUsd: number; problem: string | null }
/**
 * What the judge checks would send and cost, and why asking them would be pointless. `failed` means that a check without a
 * judge already shows the failure, so nobody depends on what the judge says about the original run.
 */
function judgePlan(base: CaseResult, unanswered: readonly number[], failed: boolean): JudgePlan {
  const targets: JudgeLimit["targets"] = [];
  const prices: number[] = [];
  let perRun: number | null = 0, reading = 0, count = 0, limited = false, withoutSystemPrompt = false, problem: string | null = null;
  for (const [index, rule] of base.case.rules.entries()) {
    if (rule.kind !== "rubric") continue;
    const version = evaluatorVersion(rule), planned = planCheck(rule, base), short = shortQuestion(rule, base.case.input ?? "");
    const cost = planned.gap === null ? planned.ceiling : callCeiling(rule, Math.max(short.promptBytes, USUAL_PROMPT_BYTES), short.maxOutputTokens);
    count++; limited ||= version === EVIDENCE_RUBRIC_EVALUATOR_VERSION; withoutSystemPrompt ||= planned.gap === null && planned.evidence && !planned.systemPrompt;
    perRun = perRun === null || cost === null ? null : perRun + cost;
    prices.push(Math.max(planned.gap === null ? planned.ceiling ?? 0 : 0, callCeiling(rule, short.promptBytes, short.maxOutputTokens) ?? 0));
    // The original answer has its real price before the first new run is graded, and that is far below its ceiling.
    if (unanswered.includes(index)) reading += (planned.gap === null ? planned.ceiling ?? 0 : 0) / 2;
    // Every new run would act on real data and still end without an answer.
    problem ??= (missingKey(rule) && `Add your ${rule.provider === "anthropic" ? "Anthropic" : "OpenAI"} key in Settings first. The model judge needs it.`) ?? (planned.gap !== null && (unanswered.includes(index) && !failed || lastingGap(rule, base)) ? `A model judge cannot read the original run. ${sentence(planned.gap)}` : null);
    const known = targets.find(item => item.provider === rule.provider && item.model === rule.model), sends = judgeInputs(rule, version);
    if (known) known.sends = [...new Set([...known.sends, ...sends])]; else targets.push({ provider: rule.provider, model: rule.model, sends });
  }
  // One call after another holds its highest price until its real one is known, so only the dearest needs all of it.
  const dearest = Math.max(0, ...prices), run = (dearest + prices.reduce((sum, price) => sum + price, 0)) / 2, runUsd = run / 1_000_000, minimumUsd = (run + reading) / 1_000_000;
  if (limited && minimumUsd > EVALUATION_LIMITS.MAX_JUDGE_COST_USD) problem ??= `This model judge can cost more than $${EVALUATION_LIMITS.MAX_JUDGE_COST_USD} for one run, the highest limit. Choose a cheaper model in the check.`;
  return { problem, runUsd, minimumUsd, plan: { perRun: count, original: unanswered.length, ...(run ? { minimumUsd: runUsd } : {}),
    ...(limited ? { limit: { perRunUsd: perRun === null ? null : perRun * ROOM_FOR_LONGER_RUNS / 1_000_000, minimumUsd, targets, ...(withoutSystemPrompt ? { withoutSystemPrompt: true as const } : {}) } } : {}) } };
}
