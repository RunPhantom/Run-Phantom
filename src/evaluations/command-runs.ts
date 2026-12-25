import { createHash, randomUUID } from "node:crypto";
import { newCallId } from "../call-id";
import type { Database } from "bun:sqlite";
import { getDbPath } from "../db";
import { getReplayTraces, setReplayTrace } from "../replay-map";
import { readRunWindow } from "../stats/run-facts";
import { MAX_PASSES } from "./batch-fold";
import { COMMAND_LIMITS as C, RESOURCE_RUN_ID, type CommandEnd, type CommandSession, type CommandSessionRequest, type CommandTrace } from "./command-run-protocol";
import { parseCodeVersion } from "./code-change";
import { saveRunCode } from "./code-version-store";
import { stopOr, type BatchRecord } from "./execution-batches";
import { settleTraces } from "./execution-coordinator";
import { EXECUTION_LIMITS as L } from "./execution-protocol";
import type { ExecutionRuntime } from "./execution-runtime";
import type { MountGuarded } from "./extensions/types";
import { namesAnotherCall } from "./turn-evidence";
import { changedSince, claimsOf, traceState, type GradedTrace } from "./late-steps";
import { NOT_STARTED } from "./case-history";
import type { GradedCase, LateStepWatch } from "./late-watch";
import { COST_LIMIT_REACHED } from "./judge-consent";
import { loadSnapshot } from "./loader";
import type { DatasetCase, DatasetRevision, GatePolicy, MissingCase, Snapshot } from "./protocol";
import { evaluateRule } from "./rules";
import { pendingCase, type EvaluationService } from "./service";
import { datasetSettings, getExperiment } from "./store";
import type { WaitForTraces } from "./trace-wait";
import { boundedText, EvaluationError, fields, object, parseId, parseJudgeConsent, parseVersion } from "./validation";

export interface CommandRunsContext { database: Database; evaluations: EvaluationService; executions: ExecutionRuntime; waitForTraces: WaitForTraces }
type Capture = { snapshot: Snapshot; graded: GradedTrace; runId: string } | { reason: string; runId: string | null };
interface Run {
  id: string; case: DatasetCase; pass: number; startedAt: number;
  /** The newest row before this run began. A captured run at or before it cannot be new. */
  lastRow: number;
  end: CommandEnd | null; looking: boolean; trace: CommandTrace | null;
  /** The trace as it was once it had been quiet, so that grading need not wait for it again. */
  settled: GradedTrace | null;
  /** Every trace that ever claimed this run. The shared list of claims forgets old ones when many arrive. */
  claims: Set<string>;
}
interface Session {
  id: string; generation: symbol; request: CommandSessionRequest; revision: DatasetRevision; gate: GatePolicy | null; chosen: DatasetCase[]; name: string;
  status: CommandSession["status"]; problem: string | null; seenAt: number; abort: AbortController;
  runs: Map<string, Run>; experimentIds: string[]; grading: string | true | null; judgeCalls: number;
}

/** Every attribute of a step that Run Phantom reads the name of a run from. */
const SPAN_RUN_IDS = [RESOURCE_RUN_ID, "ai.telemetry.metadata.runphantom.eventId", "traceloop.association.properties.event_id"];
const FIELDS = ["datasetId", "version", "datasetHash", "label", "runsPerCase", "minPassing", "traceWaitMs", "traceWaitFull", "caseIds", "judgeConsent", "codeVersion", "proves"];
function whole(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new EvaluationError(`${label} must be a whole number from ${min} to ${max}`);
  return value;
}
function parseSessionRequest(body: unknown): CommandSessionRequest {
  const value = object(body, "Command run");
  fields(value, FIELDS, "Command run");
  const { datasetHash, traceWaitFull, caseIds, judgeConsent, codeVersion, proves } = value, runsPerCase = whole(value.runsPerCase, "Runs per case", 1, MAX_PASSES);
  if (typeof datasetHash !== "string" || !/^[a-f0-9]{64}$/.test(datasetHash)) throw new EvaluationError("Dataset hash is invalid");
  if (caseIds !== undefined && (!Array.isArray(caseIds) || !caseIds.length || caseIds.length > L.MAX_CASES || new Set(caseIds).size !== caseIds.length)) throw new EvaluationError(`Choose 1 to ${L.MAX_CASES} different cases`);
  if (traceWaitFull !== undefined && traceWaitFull !== true) throw new EvaluationError("traceWaitFull must be true");
  return { datasetId: parseId(value.datasetId), version: parseVersion(value.version), datasetHash, label: boundedText(value.label, "Command", C.MAX_LABEL), runsPerCase,
    minPassing: whole(value.minPassing, "Runs that must pass", 1, runsPerCase), traceWaitMs: whole(value.traceWaitMs, "Time to wait for traces in milliseconds", 0, L.MAX_TRACE_WAIT_MS), ...(traceWaitFull ? { traceWaitFull } : {}),
    ...(caseIds === undefined ? {} : { caseIds: (caseIds as unknown[]).map(parseId) }), ...(judgeConsent === undefined ? {} : { judgeConsent: parseJudgeConsent(judgeConsent) }), ...(codeVersion === undefined ? {} : { codeVersion: parseCodeVersion(codeVersion) }), ...(proves === undefined ? {} : { proves: parseProof(proves) }) };
}
function parseProof(value: unknown): NonNullable<CommandSessionRequest["proves"]> {
  const proof = object(value, "Proof");
  fields(proof, ["experimentId", "caseId"], "Proof");
  return { experimentId: parseId(proof.experimentId), caseId: parseId(proof.caseId) };
}
function parseEnd(body: unknown): CommandEnd {
  const { outcome, exitCode, signal, sameCode, ...rest } = object(body, "End of a run");
  fields(rest, [], "End of a run");
  if (outcome !== "exited" && outcome !== "timedOut" || sameCode !== undefined && sameCode !== true || exitCode !== null && !Number.isSafeInteger(exitCode) || signal !== null && (typeof signal !== "string" || !/^SIG[A-Z0-9]{1,12}$/.test(signal))) {
    throw new EvaluationError("End of a run is invalid");
  }
  return { outcome, exitCode: exitCode as number | null, signal, ...(sameCode ? { sameCode } : {}) };
}
/** Null when the command itself says that all went well. */
function endProblem({ outcome, exitCode, signal, sameCode }: CommandEnd, versioned: boolean): string | null {
  if (outcome === "timedOut") return "The command was stopped at its time limit.";
  if (signal !== null) return `The command was ended by ${signal}.`;
  if (exitCode !== 0) return `The command ended with exit code ${exitCode ?? "unknown"}.`;
  return versioned && !sameCode ? "Your code was not the same before and after this run." : null;
}
/** The wait is for a trace to arrive. The quiet time that shows it is whole comes on top, or a short wait could never succeed. */
const SETTLE_MS = L.TRACE_QUIET_MS + 500, SWEEP_MS = 30_000;
const hasRubric = (cases: readonly DatasetCase[]) => cases.some(item => item.rules.some(rule => rule.kind === "rubric"));
const when = () => new Date().toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).replace(",", "");

/**
 * Grades the runs of a command that a person's own terminal starts. The daemon never starts anything: it hands out a
 * one-time ID before each start, waits for the trace that carries it and saves each pass over the cases as an experiment.
 * A session lives only in memory, so one that was left behind saves nothing and its batch stays visibly incomplete.
 */
export class CommandRuns {
  readonly #sessions = new Map<string, Session>();
  readonly #work = new Set<Promise<void>>();
  constructor(private readonly context: CommandRunsContext, private readonly watch: LateStepWatch) {
    setInterval(() => { this.#sweep(); }, SWEEP_MS).unref();
  }
  /** One that has ended is kept for a while, because its own command still has to read the result. */
  #sweep(): void {
    for (const session of this.#sessions.values()) if (Date.now() - session.seenAt > C.ABANDONED_MS) { this.#end(session, "cancelled"); this.#sessions.delete(session.id); }
  }
  /**
   * Called after ingest. A run keeps only one name of its trace, and the last one wins. Here every step counts that
   * names a run of a command, or a second trace could hide behind another name.
   */
  runsUpdated(traceIds: readonly string[]): void {
    const issued = new Map([...this.#sessions.values()].flatMap(session => [...session.runs]));
    if (!issued.size) return;
    const names = this.context.database.query(`SELECT event_id id FROM runs WHERE id=?1 UNION ${SPAN_RUN_IDS.map(key => `SELECT json_extract(attributes,'$."${key}"') FROM spans WHERE run_id=?1 AND json_valid(attributes)`).join(" UNION ")}`);
    for (const traceId of traceIds) for (const { id } of names.all(traceId) as Array<{ id: unknown }>) if (typeof id === "string" && issued.has(id)) setReplayTrace(id, traceId);
    for (const run of issued.values()) for (const id of getReplayTraces(run.id)) run.claims.add(id);
  }

  #find(id: string): Session {
    const session = this.#sessions.get(id);
    if (!session) throw new EvaluationError("This command run is no longer known. Run Phantom may have restarted, or the workspace was cleared.", 404);
    this.context.executions.assertCurrent(session.generation);
    session.seenAt = Date.now();
    return session;
  }
  #running(id: string): Session {
    const session = this.#find(id);
    if (session.status !== "running") throw new EvaluationError(session.problem ?? "This command run has ended", 409);
    return session;
  }

  start(body: unknown, generation: symbol): CommandSession {
    const { evaluations, executions } = this.context;
    executions.assertCurrent(generation);
    const request = parseSessionRequest(body), revision = executions.revision(request);
    this.#sweep();
    if ([...this.#sessions.values()].filter(session => session.status === "running").length >= C.MAX_SESSIONS) throw new EvaluationError(`${C.MAX_SESSIONS} commands are already running their cases. Wait for one to finish.`, 409);
    const wanted = request.caseIds && new Set(request.caseIds), chosen = wanted ? revision.cases.filter(item => wanted.has(item.id)) : revision.cases;
    if (!chosen.length || wanted && chosen.length !== wanted.size) throw new EvaluationError("A chosen case is not in this dataset revision");
    if (request.proves) {
      const { experimentId, caseId } = request.proves, failed = getExperiment(experimentId);
      if (failed.datasetId !== revision.datasetId || failed.datasetVersion !== revision.version || chosen.length !== 1 || chosen[0].id !== caseId || !failed.results.some(item => item.caseId === caseId)) throw new EvaluationError("These runs are not about the failed case");
    }
    const id = randomUUID();
    // The judge comes last, but a refusal must come before the command has done anything.
    if (hasRubric(chosen)) {
      if (!request.judgeConsent) throw new EvaluationError("Some chosen cases use a model judge. Set a limit for its calls and cost first.");
      evaluations.chooseJudge(id, chosen, { judgeConsent: request.judgeConsent });
    }
    const session: Session = { id, generation, request, revision, chosen, gate: datasetSettings(revision.datasetId).gate, name: `${request.label} · ${when()}`, status: "running", problem: null, seenAt: Date.now(),
      abort: new AbortController(), runs: new Map(), experimentIds: [], grading: null, judgeCalls: 0 };
    this.#insert(session);
    this.#sessions.set(id, session);
    return this.get(id);
  }

  /** Call it right before the command starts. */
  begin(id: string, body: unknown): { runId: string; input: string } {
    const session = this.#running(id), value = object(body, "Run");
    fields(value, ["caseId"], "Run");
    const caseId = parseId(value.caseId), item = session.chosen.find(item => item.id === caseId), pass = session.experimentIds.length + 1;
    if (!item || item.input === null) throw new EvaluationError("This case cannot be run");
    if (session.grading !== null || pass > session.request.runsPerCase) throw new EvaluationError("This pass is already being graded", 409);
    for (const run of session.runs.values()) {
      if (run.end === null) throw new EvaluationError("Another run of this command has not ended", 409);
      if (run.pass === pass && run.case.id === caseId) throw new EvaluationError("This case already ran in this pass", 409);
    }
    const { lastRow } = this.context.database.query("SELECT coalesce(max(rowid),0) lastRow FROM runs").get() as { lastRow: number };
    const run: Run = { id: newCallId(), case: item, pass, startedAt: Date.now(), lastRow, end: null, looking: false, trace: null, settled: null, claims: new Set() };
    session.runs.set(run.id, run);
    return { runId: run.id, input: item.input };
  }

  end(id: string, runId: string, body: unknown): CommandSession {
    const session = this.#running(id), run = this.#run(session, runId), end = parseEnd(body);
    if (run.end) throw new EvaluationError("This run has already ended", 409);
    run.end = end;
    return this.get(id);
  }
  #run(session: Session, runId: string): Run {
    const run = session.runs.get(parseId(runId));
    if (!run) throw new EvaluationError("Run not found", 404);
    return run;
  }

  /** Waits for the trace of one run, for its cost or to find out early that no trace arrives at all. */
  look(id: string, runId: string): CommandSession {
    const session = this.#running(id), run = this.#run(session, runId);
    if (!run.end) throw new EvaluationError("This run has not ended", 409);
    if (!run.looking) {
      run.looking = true;
      this.#track(session, async () => { await this.#captureAll(session, [run]); });
    }
    return this.get(id);
  }

  /** Ends a pass: saves what its runs left behind as one experiment. `stop` ends the session with this pass. */
  grade(id: string, body: unknown): CommandSession {
    const session = this.#running(id), value = object(body, "Grading");
    fields(value, ["stop"], "Grading");
    if (value.stop !== undefined && value.stop !== true) throw new EvaluationError("stop must be true");
    const pass = session.experimentIds.length + 1, runs = [...session.runs.values()].filter(run => run.pass === pass);
    if (session.grading !== null) throw new EvaluationError("This pass is already being graded", 409);
    if (runs.some(run => run.end === null)) throw new EvaluationError("A run of this command has not ended", 409);
    session.grading = true;
    this.#track(session, async () => {
      await this.#save(session, pass, runs, value.stop === true);
      session.grading = null;
      if (value.stop === true || session.experimentIds.length === session.request.runsPerCase) this.#end(session, "completed");
    });
    return this.get(id);
  }

  #track(session: Session, work: () => Promise<void>): void {
    const done: Promise<void> = work().catch((cause: unknown) => {
      if (session.abort.signal.aborted) return;
      session.problem = cause instanceof EvaluationError ? cause.message : "Grading stopped after an internal error";
      this.#end(session, "cancelled");
    }).finally(() => { this.#work.delete(done); });
    this.#work.add(done);
  }

  /** From the end of the wait to the return nothing else runs, so no step can arrive between looking and deciding. */
  async #captureAll(session: Session, runs: readonly Run[], full = false): Promise<Map<string, Capture>> {
    const { database, executions, waitForTraces } = this.context, { signal } = session.abort, current = () => { signal.throwIfAborted(); executions.assertCurrent(session.generation); };
    // A trace that was quiet before and has not changed since need not be waited for again.
    const open = runs.filter(run => full || !run.settled || changedSince(database, run.settled));
    const settled = open.length ? await settleTraces(open.map(run => run.id), { waitMs: session.request.traceWaitMs + SETTLE_MS, waitForTraces, full }, signal, current) : null;
    current();
    const captures = new Map<string, Capture>();
    for (const run of runs) {
      let capture: Capture;
      try { capture = this.#capture(session, run, settled?.claims.get(run.id) ?? [], settled?.conflicting.has(run.id) ?? false, settled?.growing.has(run.id) ?? false); }
      catch (cause) { if (!(cause instanceof EvaluationError)) throw cause; capture = { reason: `The trace could not be read. ${cause.message}`, runId: null }; }
      captures.set(run.id, capture);
      run.settled = "snapshot" in capture ? capture.graded : null;
      if ("snapshot" in capture && run.end?.sameCode && session.request.codeVersion) saveRunCode(database, capture.runId, session.request.codeVersion);
      const problem = endProblem(run.end!, !!session.request.codeVersion);
      // A command that failed can never pass. What it provably did wrong still counts, because that says more than "unknown".
      const proven = "snapshot" in capture && (!problem || this.#failed(run.case, capture.runId, capture.snapshot));
      run.trace = { usable: proven, reason: proven ? null : [problem, "reason" in capture ? capture.reason : null].filter(Boolean).join(" "), runId: capture.runId,
        inputMatches: "snapshot" in capture && pendingCase(run.case, capture.runId, capture.snapshot).inputMatch === "match", costUsd: "snapshot" in capture ? this.#cost(capture.runId) : null };
    }
    return captures;
  }

  #failed(item: DatasetCase, runId: string, snapshot: Snapshot): boolean {
    return pendingCase(item, runId, snapshot).inputMatch === "match" && item.rules.some(rule => rule.kind !== "rubric" && evaluateRule(rule, snapshot).status === "fail");
  }
  /** Accepts a trace only when it is new, the only one and about nothing but this run. */
  #capture(session: Session, run: Run, seen: Iterable<string>, conflicting: boolean, growing: boolean): Capture {
    const { database: db } = this.context, claims = new Set([...claimsOf(db, run.id), ...run.claims, ...seen]);
    if (claims.size > 1) return { reason: "More than one trace arrived for this run. The command must send one trace each time.", runId: null };
    const [runId] = claims;
    if (runId === undefined) return { reason: this.#whyMissing(session, run), runId: null };
    const row = db.query("SELECT rowid number FROM runs WHERE id=?").get(runId) as { number: number } | null, state = traceState(db, runId);
    if (!row || !state) return { reason: "The trace was deleted before it was graded.", runId: null };
    // A trace that several runs share holds the steps of all of them, although it can keep the name of only one.
    if (conflicting || this.#shared(run.id, runId)) return { reason: "The trace also belongs to another run. The command must start a new trace each time.", runId };
    const { startedAt } = db.query("SELECT min(start_time_ms) startedAt FROM spans WHERE run_id=?").get(runId) as { startedAt: number | null };
    if (row.number <= run.lastRow || startedAt === null || startedAt < run.startedAt) return { reason: "The trace holds steps from before the command started, so it is not only about this run.", runId };
    // A command is never given a replay ID, so one that it reports is its own.
    if (namesAnotherCall(db, runId, run.id, { ownReplays: true })) return { reason: "Some steps in this trace name another run. The command must put only the steps of its own run in a trace.", runId };
    if (growing) return { reason: "Steps were still arriving when the wait ended. Try a longer --trace-wait.", runId };
    return { snapshot: loadSnapshot(runId), graded: { runId, attemptId: run.id, ...state }, runId };
  }
  #shared(id: string, traceId: string): boolean {
    return [...this.#sessions.values()].some(session => [...session.runs.values()].some(run => run.id !== id && run.claims.has(traceId)));
  }
  #whyMissing(session: Session, run: Run): string {
    const { database: db } = this.context;
    const others = db.query("SELECT count(*) n FROM runs WHERE rowid>? AND event_id IS NULL AND started_at>=?").get(run.lastRow, run.startedAt) as { n: number };
    const waited = `No trace arrived within ${session.request.traceWaitMs / 1000} s.`;
    return others.n ? `${waited} Another trace came in without this run's name, so it cannot be counted. Let your agent read OTEL_RESOURCE_ATTRIBUTES, or set runphantom.event.id to the value of RUNPHANTOM_RUN_ID.` : waited;
  }
  #cost(runId: string): number | null {
    const [row] = readRunWindow(this.context.database, getDbPath(), "r.id=?", [runId]);
    return row?.facts.finished ? row.facts.costUsd : null;
  }

  /** Saves one pass as an experiment and waits for its checks. The judge counts the calls and the cost of all passes together. */
  async #save(session: Session, pass: number, runs: readonly Run[], stop: boolean): Promise<void> {
    const { database, evaluations } = this.context, { request, revision, chosen, gate } = session, consent = request.judgeConsent;
    const captures = await this.#captureAll(session, runs, request.traceWaitFull), judged = hasRubric(chosen), byCase = new Map(runs.map(run => [run.case.id, run])), selected = new Set(chosen.map(item => item.id));
    const used: GradedCase[] = [];
    const { experiment, finished } = database.transaction(() => {
      const results = chosen.flatMap(item => {
        const run = byCase.get(item.id), capture = run && captures.get(run.id);
        if (!run?.trace?.usable || !capture || !("snapshot" in capture)) return [];
        used.push({ pass, caseId: item.id, ...capture.graded });
        return [pendingCase(item, capture.runId, capture.snapshot)];
      });
      const graded = new Set(results.map(result => result.caseId));
      const queued = evaluations.enqueue({ name: request.runsPerCase > 1 ? `${session.name} · run ${pass} of ${request.runsPerCase}` : session.name, revision, gate, results,
        // A case that never started because the whole command was stopped was left out. In a later pass it is a lost run
        // instead, because all passes of one batch must be about the same cases.
        missing: revision.cases.filter(item => !graded.has(item.id)).map((item): MissingCase => {
          const left = !selected.has(item.id) || stop && pass === 1 && !byCase.has(item.id);
          return { caseId: item.id, caseName: item.name, ...(left ? { reason: "notSelected", ...(selected.has(item.id) ? { detail: NOT_STARTED } : {}) } : { reason: "noRun", detail: byCase.get(item.id)?.trace?.reason ?? (item.input === null ? "This case has no input to give to the command." : "The command was stopped before this run.") }) };
        }),
        // One limit covers every pass, because the judge counts all of them under the ID of the batch.
        origin: { batch: { id: session.id, pass, passes: request.runsPerCase, minPassing: request.minPassing, ...(request.proves ? { proof: true as const } : {}) } }, ...(judged && consent ? { judgeConsent: consent } : {}) });
      this.#record(session, queued.experiment.id, used);
      return queued;
    }).immediate();
    session.grading = experiment.id;
    this.watch.follow(session.id, used);
    // Steps can arrive while the checks still run, and the result can be read as soon as they end.
    void finished.then(() => { if (!session.abort.signal.aborted) this.watch.settle(session.id); });
    await stopOr(session.abort.signal, finished);
    session.experimentIds.push(experiment.id);
    if (!judged || !consent) return;
    const checks = getExperiment(experiment.id).results.flatMap(result => result.checks), last = stop || pass === request.runsPerCase;
    session.judgeCalls += checks.filter(check => check.sent || check.usage).length;
    if (!last && checks.some(check => check.reason === COST_LIMIT_REACHED)) throw new EvaluationError("The cost limit for the judge was reached before the last run", 409);
    if (!last && session.judgeCalls >= consent.maxCalls) throw new EvaluationError("The limit for judge calls was reached before the last run", 409);
  }

  /**
   * The passes share a row with the batches of registered agents. It keeps the dataset from being deleted while the
   * command runs, and a trace that changes later takes these results back as well.
   */
  #insert({ id, request, revision, chosen, gate, name }: Session): void {
    const record: BatchRecord = { datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash, endpointName: request.label, runsPerCase: request.runsPerCase, minPassing: request.minPassing,
      mustPassTags: gate?.mustPassTags ?? [], name, omittedCases: revision.cases.length - chosen.length, rerunOf: null, completedAt: null, problem: null, cases: chosen.map(({ id, name, tags }) => ({ id, name, tags })), ownCommand: true, ...(request.proves ? { proves: request.proves } : {}), graded: [] };
    this.context.database.query("INSERT INTO dataset_execution_batches VALUES(?,?,?,'running','[]','[]',?,?)").run(id, id, createHash("sha256").update(JSON.stringify(request)).digest("hex"), JSON.stringify(record), Date.now());
  }
  #record({ id }: Session, experimentId: string, graded: readonly GradedCase[]): void {
    this.context.database.query(`UPDATE dataset_execution_batches SET experiment_ids=json_insert(experiment_ids,'$[#]',?),
      record=json_set(record,'$.graded',json(?)) WHERE id=?`).run(experimentId, JSON.stringify([...this.#graded(id), ...graded]), id);
  }
  #graded(id: string): GradedCase[] {
    const row = this.context.database.query("SELECT json_extract(record,'$.graded') graded FROM dataset_execution_batches WHERE id=? AND record IS NOT NULL").get(id) as { graded: string } | null;
    return row ? JSON.parse(row.graded) as GradedCase[] : [];
  }

  #end(session: Session, status: "completed" | "cancelled"): void {
    if (session.status !== "running") return;
    session.status = status;
    session.abort.abort();
    // An experiment that is still being checked is recorded as cancelled, so it can never read as a finished one.
    if (status === "cancelled" && typeof session.grading === "string") try { this.context.evaluations.cancel(session.grading); } catch { /* A clear has removed it. */ }
    session.grading = null;
    // After a clear or a lost owner nothing may be written. The next start marks the row as interrupted.
    try {
      this.context.executions.assertCurrent(session.generation);
      this.context.database.query("UPDATE dataset_execution_batches SET status=?,record=json_set(record,'$.completedAt',?) WHERE id=? AND status='running' AND record IS NOT NULL").run(status, Date.now(), session.id);
    } catch { /* See above. */ }
  }
  cancel(id: string): CommandSession { const session = this.#find(id); this.#end(session, "cancelled"); return this.get(id); }
  get(id: string): CommandSession {
    const { status, problem, runs, experimentIds, chosen } = this.#find(id), late = new Set<string>();
    if (experimentIds.length) {
      this.watch.settle(id);
      for (const item of this.#graded(id)) if (item.late || this.watch.changed(item.runId)) late.add(item.caseId);
    }
    return { id, status, problem, experimentIds: [...experimentIds], lateCases: chosen.filter(item => late.has(item.id)).map(item => item.name),
      runs: [...runs.values()].map(run => ({ id: run.id, caseId: run.case.id, pass: run.pass, ended: run.end !== null, trace: run.trace })) };
  }
  /** For a clear and for the end of the daemon. Resolves once nothing here can write any more. */
  async drain(): Promise<void> {
    for (const session of this.#sessions.values()) this.#end(session, "cancelled");
    this.#sessions.clear();
    await Promise.allSettled(this.#work);
  }
}

/** The names and fingerprints of every file of a large repository. */
const BODY_BYTES = 8 * 1024 * 1024;
/** For `runphantom eval exec`, which starts the command itself. Nothing here reaches an agent. */
export function mountCommandRuns(mount: MountGuarded, commands: CommandRuns): void {
  mount("/command-runs", BODY_BYTES, ({ router, route, body }) => {
    const empty = (value: unknown) => fields(object(value), []);
    router.post("/", route((req, generation) => commands.start(body(req), generation), 202));
    router.get("/:id", route(req => commands.get(req.params.id)));
    router.post("/:id/runs", route(req => commands.begin(req.params.id, body(req)), 201));
    router.post("/:id/runs/:runId/end", route(req => commands.end(req.params.id, req.params.runId, body(req))));
    router.post("/:id/runs/:runId/look", route(req => { empty(body(req)); return commands.look(req.params.id, req.params.runId); }, 202));
    router.post("/:id/grade", route(req => commands.grade(req.params.id, body(req)), 202));
    router.post("/:id/cancel", route(req => { empty(body(req)); return commands.cancel(req.params.id); }));
  });
}
