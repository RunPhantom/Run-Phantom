import { randomUUID } from "node:crypto";
import { NO_ANSWER_RECORDED, summarizeJudgeSpend, unavailableJudgeUsage } from "./judge-usage";
import { decimalSum } from "./decimal";
import { normalizeEvaluationInput, EVALUATION_VERSION, SNAPSHOT_VERSION, EVALUATION_LIMITS as L, type CaseResult, type Rule, type RuleResult, type RubricRule, type Status, type DatasetCase, type DatasetCaseDraft, type DatasetExport, type DatasetFileV2, type DatasetRevision, type Experiment, type Comparison, type GatePolicy, type JudgeConsent, type JudgeUsage, type MissingCase, type Snapshot } from "./protocol";
import { parseDatasetDraft, parseDatasetUpdate, parseRestoreRequest, parseDatasetExport, parseExperimentDraft, parseReviewDraft, parseComparisonPairs, parseId, EvaluationError } from "./validation";
import { sanitizeInput, sanitizeSnapshotText } from "./snapshot";
import { evaluateRule, boundRuleResult, evaluatorVersion } from "./rules";
import { endingUnknown, UNKNOWN_ENDING, withholdPass } from "./run-ending";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION } from "./evaluator-versions";
import { shedUnreadContext } from "./agent-context";
import { evaluateRubric, isNeverAsked } from "./judge";
import { COST_LIMIT_REACHED } from "./judge-consent";
import { carryForJudge } from "./card-records";
import { snapshotTag } from "./candidates";
import { loadSnapshot } from "./loader";
import { copyCaseExtras } from "./case-extras";
import { addDeclared, fitSnapshotExtras } from "./snapshot-extras";
import { assertV1CanCarry } from "./dataset-file";
import { hasAdditions } from "./batch-fold";
import { isSame, restoredCases, revisionChanges } from "./revision-changes";
import { measuredChanges, type MeasuredChanges } from "./measured-change";
import { CHECKS_CHANGED, comparePasses, comparisonProblem, type ComparisonSide, type MeasureCase } from "./compare-new-cases";
import { gateEvidence, type GateEvidence } from "./gate";
import { createEvaluationReport, type EvaluationReport } from "./report";
import { isOutdated } from "./outdated";
import * as store from "./store";

const safeText = (text: string) => sanitizeSnapshotText(text).value ?? "[UNAVAILABLE]";
const fold = (statuses: Status[]): Status => statuses.includes("fail") ? "fail" : !statuses.length || statuses.includes("inconclusive") ? "inconclusive" : "pass";
function portableDataset(name: string, cases: DatasetCase[]): DatasetExport {
  assertPortable(name, cases);
  return { format: "runphantom-evaluations/v1", name,
    cases: cases.map(({ name, input, tags, rules }) => ({ name, ...(input === null ? {} : { input }), tags, rules })) };
}
/** Match the UI download format so every accepted revision fits the same import boundary. */
function assertPortable(name: string, cases: DatasetCase[]): void {
  const portable = { format: "runphantom-evaluations/v1", name,
    cases: cases.map(item => ({ name: item.name, ...(item.input === null ? {} : { input: item.input }), tags: item.tags, rules: item.rules, ...copyCaseExtras(item) })) };
  if (Buffer.byteLength(JSON.stringify(portable, null, 2)) > L.MAX_REQUEST) {
    throw new EvaluationError("Dataset portable export exceeds the import size limit; use fewer or smaller cases", 413);
  }
}
const NOT_STARTED = "Pending evaluation";
function pending(rule: Rule, reason = NOT_STARTED): RuleResult {
  return boundRuleResult({ status: "inconclusive", source: rule.kind === "rubric" ? "llm" : "code",
    evaluatorVersion: evaluatorVersion(rule), score: null, reason,
    actual: null, expected: rule, spanIds: [], redacted: false, truncated: false });
}
/** Why the input of a run says nothing about its case, and what to do about it. */
function unmatched({ inputMatch, case: item }: CaseResult): string {
  return inputMatch === "mismatch" ? "The run recorded another input than this case has."
    : item.input === null ? "This case has no input, so no run can be compared with it. Edit the case and write what the agent is asked."
      : "It is not clear what the run was asked. Record the input and the reply on one step around your agent.";
}
export function aggregate(experiment: Experiment): void {
  for (const result of experiment.results) result.status = fold(result.checks.map((check) => check.status));
  // A case without a result is unknown. Leaving it out of the counts would make the rest look like a full pass.
  const missing = experiment.partial?.missing.length ?? 0;
  const counts = { total: experiment.results.length + missing, pass: 0, fail: 0, inconclusive: missing, passRate: 0 };
  for (const result of experiment.results) counts[result.status]++;
  counts.passRate = counts.total ? counts.pass / counts.total : 0;
  const judgeSpend = summarizeJudgeSpend(experiment.results);
  experiment.summary = judgeSpend ? { ...counts, judgeSpend } : counts;
  experiment.verdict = experiment.status === "queued" || experiment.status === "running" ? null : fold(experiment.results.map((result) => result.status));
  // It proves nothing about the agent, or not about every case.
  if (experiment.verdict === "pass" && (missing || experiment.origin === "promptRun")) experiment.verdict = "inconclusive";
}
/** Every place that pairs saved evidence with a case builds the row here, so that a changed input is never overlooked. */
export function pendingCase(item: DatasetCase, runId: string, snapshot: Snapshot): CaseResult {
  addDeclared(snapshot, item.rules.some(rule => rule.kind === "toolInput"));
  const inputMatch = item.input === null || snapshot.input === null ? "unavailable" as const :
    normalizeEvaluationInput(item.input) === normalizeEvaluationInput(snapshot.input) ? "match" as const : "mismatch" as const;
  return { caseId: item.id, caseName: item.name, runId, inputMatch, status: "inconclusive",
    checks: item.rules.map((rule) => pending(rule)), snapshot, case: item };
}
const measureCase: MeasureCase = (left, right) => {
  const delta = (metric: "totalTokens" | "durationMs" | "costUsd") => {
    const a = left.snapshot.metrics[metric], b = right.snapshot.metrics[metric];
    return left.inputMatch === "match" && right.inputMatch === "match" && left.snapshot.complete && right.snapshot.complete && a !== null && b !== null && Number.isFinite(b - a) ? decimalSum([b, -a]) : null;
  };
  const costUsd = delta("costUsd"), before = left.snapshot.metrics.costEstimated, after = right.snapshot.metrics.costEstimated;
  return { totalTokens: delta("totalTokens"), durationMs: delta("durationMs"), costUsd,
    ...(costUsd !== null && (before || after) ? { costEstimated: before && after ? "both" as const : before ? "baseline" as const : "candidate" as const } : {}) };
};
/** A request that already left was paid for, whatever stopped the check. */
const stopped = (rule: Rule, reason: string, { sent, usage }: RuleResult): RuleResult => boundRuleResult({ ...pending(rule, reason),
  ...(sent ? { sent } : {}), ...(sent && usage ? { usage: unavailableJudgeUsage(usage.provider, usage.model, NO_ANSWER_RECORDED) } : {}) });
/** Judges answer in any order, so a count cannot say which checks are done. A check that waits, or whose request is still out, keeps this reason. */
const unfinished = ({ status, reason }: RuleResult): boolean => status === "inconclusive" && reason === NOT_STARTED;
function finishUnstarted(experiment: Experiment, reason: string, cancelled: boolean): void {
  for (const result of experiment.results) result.checks = result.checks.map((check, position) =>
    unfinished(check) ? stopped(result.case.rules[position], reason, check) : check);
  experiment.status = cancelled ? "cancelled" : "completed";
  experiment.completedAt = Date.now(); experiment.error = reason; aggregate(experiment);
}
export type Judge = typeof evaluateRubric;
interface Job { token: string; generation: number; abort: AbortController; judge: Judge; reuse: boolean; carried: Array<(saved: Snapshot) => void>; timer?: ReturnType<typeof setTimeout>; frozenCaseIds?: ReadonlySet<string>; finishedChecks?: PreparedExperiment["finishedChecks"] }
export interface EvaluationHooks {
  /** Called before anything is stored. The passes of one batch share an operation, because the limits cover all of them. Throws to refuse, or returns a judge that keeps to the limits. While it is absent, every request with a judge limit is refused. */
  consent?(consent: JudgeConsent, operationId: string, rules: readonly RubricRule[]): Judge;
  /** A saved answer to exactly the same question, or null. While it is absent, a request to reuse results is refused. */
  reuse?(rule: RubricRule, result: CaseResult): RuleResult | null;
}
export interface EvaluationServiceOptions { judge?: Judge; hooks?: EvaluationHooks }
export interface JudgeChoice { judgeConsent?: JudgeConsent; reuseJudgeResults?: true; allowModelJudges?: boolean }
/** An experiment that the daemon starts itself. `origin` lists what kind it is, and one of the three is always set. */
export interface PreparedExperiment extends JudgeChoice {
  name: string; revision: DatasetRevision; results: CaseResult[];
  missing?: MissingCase[];
  /** Cases whose evidence comes from an earlier experiment. Tool checks on them need evidence that was searched for missing tool steps. */
  frozenCaseIds?: Iterable<string>;
  /** Judge answers that an earlier experiment already paid for, by case and check position. They are kept, not asked again. */
  finishedChecks?: ReadonlyMap<string, ReadonlyArray<RuleResult | null>>;
  origin: Pick<Experiment, "batch" | "derivedFrom" | "origin">;
  /** The gate that several experiments share, so a change between them cannot split them. Without it the dataset's own gate is used. */
  gate?: GatePolicy | null;
  /** The earliest time it may carry, for an experiment that has to come after another one. */
  notBefore?: number;
}
const MAX_QUEUED = 20;
const JUDGES_AT_ONCE = 4;

export class EvaluationService {
  private jobs = new Map<string, Job>();
  private generation = 0;
  private closed = false;
  private judge: Judge;
  private hooks: EvaluationHooks;
  private queue: Array<{ id: string; finished: () => void }> = [];
  private draining = false;
  constructor(options: EvaluationServiceOptions = {}) {
    this.judge = options.judge ?? evaluateRubric;
    this.hooks = options.hooks ?? {};
    // Recover persisted work without repeating a possibly paid provider request.
    for (const { id } of store.activeExperiments()) {
      const record = store.getExperimentRecord(id);
      finishUnstarted(record.experiment, "Interrupted by daemon restart", false);
      store.updateExperiment(record.experiment, record.token, record.completedChecks);
    }
  }
  /** The judge extension needs this service to exist first, so it connects its hooks here. */
  useJudgeHooks(hooks: EvaluationHooks): void { this.hooks = { ...this.hooks, ...hooks }; }
  createDataset(body: unknown) {
    const draft = parseDatasetDraft(body), name = safeText(draft.name), cases = this.freezeCases(draft.cases);
    assertPortable(name, cases);
    return store.createDataset(name, cases);
  }
  private freezeCases(drafts: DatasetCaseDraft[], prior: DatasetCase[] = [], imported = false): DatasetCase[] {
    const cases = drafts.map((draft) => {
      const existing = prior.find((item) => item.id === draft.id);
      const sourceRunId = draft.sourceRunId ?? null, sourceSpanId = draft.sourceSpanId ?? null;
      let frozen: Pick<DatasetCase, "sourceOutput" | "sourceCapturedAt" | "sourceRedacted" | "sourceTruncated" | "sourceSnapshotVersion"> = {
        sourceOutput: null, sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null,
      };
      let input: string | null = null;
      if (sourceRunId) {
        // An unchanged reference keeps its immutable source evidence, even after source deletion.
        if (existing && existing.sourceRunId === sourceRunId && existing.sourceSpanId === sourceSpanId) {
          const { sourceOutput, sourceCapturedAt, sourceRedacted, sourceTruncated, sourceSnapshotVersion } = existing;
          frozen = { sourceOutput, sourceCapturedAt, sourceRedacted, sourceTruncated, sourceSnapshotVersion }; input = existing.input;
        } else {
          const snapshot = loadSnapshot(sourceRunId, sourceSpanId ?? undefined);
          frozen = { sourceOutput: snapshot.output.value, sourceCapturedAt: snapshot.capturedAt, sourceRedacted: snapshot.redacted,
            sourceTruncated: snapshot.truncated, sourceSnapshotVersion: snapshot.version }; input = snapshot.input;
        }
      }
      if (draft.input !== undefined) {
        const safe = sanitizeSnapshotText(draft.input); input = sanitizeInput(draft.input);
        // Saving a case without the input someone wrote would leave a case that can never be graded.
        if (input === null && !imported) throw new EvaluationError(safe.redacted ? `The input of ${JSON.stringify(draft.name)} looks like it holds a credential, which is never saved. Remove it from the input.`
          : `The input of ${JSON.stringify(draft.name)} is longer than ${L.MAX_TEXT_BYTES / 1024} KiB or was already shortened. Use a shorter input.`);
        frozen.sourceRedacted ||= safe.redacted; frozen.sourceTruncated ||= safe.truncated;
      }
      return { id: draft.id ?? randomUUID(), name: safeText(draft.name), input, sourceRunId, sourceSpanId, ...frozen,
        tags: (draft.tags ?? []).map(safeText), rules: draft.rules, ...copyCaseExtras(draft, existing) };
    });
    for (const { name, rules, expectedAnswer } of cases) if (!expectedAnswer && rules.some(rule => rule.kind === "rubric" && rule.evidence?.expectedAnswer)) {
      throw new EvaluationError(`A judge check of "${name}" compares with an expected answer, and this case has none`);
    }
    const keys = cases.flatMap(item => item.key ?? []);
    if (new Set(keys).size !== keys.length) throw new EvaluationError("duplicate case key");
    return cases;
  }
  updateDataset(id: string, body: unknown) {
    parseId(id); const draft = parseDatasetUpdate(body), prior = store.getRevision(id);
    if (prior.version !== draft.expectedVersion) throw new EvaluationError("Dataset changed; reload before saving", 409);
    const cases = this.freezeCases(draft.cases, prior.cases);
    assertPortable(prior.datasetName, cases);
    return store.appendRevision(id, draft.expectedVersion, cases);
  }
  /** Copies the frozen cases, so their source evidence comes back even when the source run is gone. Revisions in between stay. */
  restoreRevision(id: string, body: unknown): DatasetRevision {
    parseId(id); const { version, expectedVersion, caseIds } = parseRestoreRequest(body), latest = store.getRevision(id);
    if (latest.version !== expectedVersion) throw new EvaluationError("The dataset was saved elsewhere, so nothing was restored. Look at the changes again", 409);
    const older = store.getRevision(id, version);
    if (caseIds?.some(caseId => !older.cases.some(item => item.id === caseId))) throw new EvaluationError(`A chosen case is not in revision ${version}`, 404);
    const cases = restoredCases(older.cases, latest.cases, caseIds);
    if (cases.length > L.MAX_CASES) throw new EvaluationError(`A dataset holds ${L.MAX_CASES} cases. Remove some before you bring these back`, 409);
    if (isSame(revisionChanges(latest.cases, cases))) throw new EvaluationError("The latest revision already has these cases as they were", 409);
    assertPortable(latest.datasetName, cases);
    return store.appendRevision(id, expectedVersion, cases);
  }
  importDataset(body: unknown) {
    const draft = parseDatasetExport(body);
    const name = safeText(draft.name), cases = this.freezeCases(draft.cases, [], true);
    assertPortable(name, cases);
    return store.createDataset(name, cases);
  }
  /** For a v2 file, whose cases bring their own keys. */
  createFromFile({ name, key, gate, cases }: DatasetFileV2): DatasetRevision {
    const frozen = this.freezeCases(cases);
    assertPortable(name, frozen);
    return store.createDataset(safeText(name), frozen, { key, gate });
  }
  exportDataset(id: string, version?: number): DatasetExport {
    const revision = store.getRevision(parseId(id), version);
    assertV1CanCarry(revision.cases);
    return portableDataset(revision.datasetName, revision.cases);
  }
  getExperiment(id: string) { return store.getExperiment(parseId(id)); }
  start(body: unknown): Experiment {
    if (this.closed) throw new EvaluationError("Evaluation service is closed", 409);
    const draft = parseExperimentDraft(body), revision = store.getRevision(draft.datasetId, draft.version);
    const assigned = new Map(draft.assignments.map(assignment => [assignment.caseId, assignment]));
    const chosen = draft.caseIds && new Set(draft.caseIds);
    if (!revision.cases.length || !draft.allowMissing && (draft.assignments.length !== revision.cases.length || revision.cases.some((item) => !assigned.has(item.id)))) {
      throw new EvaluationError("Assign exactly one candidate run to every dataset case", 400);
    }
    const known = new Set(revision.cases.map(item => item.id));
    if ([...assigned.keys(), ...chosen ?? []].some(id => !known.has(id))) throw new EvaluationError("A chosen case is not in this dataset revision", 400);
    if (chosen && [...assigned.keys()].some(id => !chosen.has(id))) throw new EvaluationError("Assign runs only to the chosen cases", 400);
    const id = randomUUID(), covered = revision.cases.filter(item => assigned.has(item.id));
    const missing = revision.cases.filter(item => !assigned.has(item.id)).map(item => ({ caseId: item.id, caseName: item.name,
      reason: chosen && !chosen.has(item.id) ? "notSelected" as const : "noRun" as const }));
    const judge = this.chooseJudge(id, covered, draft);
    if (store.activeStarts() >= L.MAX_ACTIVE_JOBS) throw new EvaluationError("Two experiments are already queued or running", 409);
    const results = covered.map((item) => {
      const assignment = assigned.get(item.id)!;
      const snapshot = loadSnapshot(assignment.runId, assignment.outputSpanId, undefined, assignment.expectedUpdatedAt);
      if (snapshot.origin === "promptRun") throw new EvaluationError("A prompt run cannot stand in for a run of your agent", 409);
      if (assignment.expectedSnapshotTag !== undefined && snapshotTag(snapshot) !== assignment.expectedSnapshotTag) {
        throw new EvaluationError("Selected evidence changed. Preview the run again before starting.", 409);
      }
      return pendingCase(item, assignment.runId, snapshot);
    });
    const { experiment, job } = this.insert(id, { name: draft.name, revision, results, missing, reuseJudgeResults: draft.reuseJudgeResults, origin: {} }, judge);
    job.timer = setTimeout(() => { void this.run(experiment.id); }, 0);
    return structuredClone(experiment);
  }
  /**
   * For regrades, batch passes and prompt runs. They wait in one queue and run one at a time, so they never take a
   * place that a person's own start needs. `finished` resolves when nothing more will be written for the experiment.
   */
  enqueue(prepared: PreparedExperiment): { experiment: Experiment; finished: Promise<void> } {
    if (this.closed) throw new EvaluationError("Evaluation service is closed", 409);
    const { batch, derivedFrom, origin } = prepared.origin;
    if (!batch && !derivedFrom && !origin) throw new EvaluationError("A queued experiment needs its origin");
    this.assertRoom(1);
    const id = randomUUID(), kept = prepared.finishedChecks;
    const judge = this.chooseJudge(batch?.id ?? id, prepared.results.map(({ caseId, inputMatch, case: item, snapshot }) => ({ ...item, rules: inputMatch === "match" ? item.rules.filter((rule, index) => !kept?.get(caseId)?.[index] && !isNeverAsked(rule, snapshot, item)) : [] })), prepared);
    const { experiment, job } = this.insert(id, prepared, judge);
    job.frozenCaseIds = new Set(prepared.frozenCaseIds); job.finishedChecks = kept;
    const finished = new Promise<void>(resolve => { this.queue.push({ id: experiment.id, finished: resolve }); });
    void this.drain();
    return { experiment: structuredClone(experiment), finished };
  }
  /** For work that needs several places or none. */
  assertRoom(count: number): void {
    if (this.closed) throw new EvaluationError("Evaluation service is closed", 409);
    if (this.queue.length + count > MAX_QUEUED) throw new EvaluationError("Too many experiments are waiting. Wait for one to finish.", 409);
  }
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      await Promise.resolve();
      for (let next = this.queue.shift(); next; next = this.queue.shift()) { await this.run(next.id); next.finished(); }
    } finally { this.draining = false; }
  }
  /** Throws when the judge checks of these cases may not run, so a caller can find out before it does anything else. */
  chooseJudge(operationId: string, cases: DatasetCase[], { judgeConsent, reuseJudgeResults, allowModelJudges }: JudgeChoice): Judge {
    const rubrics = cases.flatMap(item => item.rules.filter(rule => rule.kind === "rubric"));
    if (reuseJudgeResults && !this.hooks.reuse) throw new EvaluationError("Reusing judge results is not available yet", 400);
    if (judgeConsent) {
      if (!this.hooks.consent) throw new EvaluationError("Judge limits are not available yet", 400);
      return this.hooks.consent(judgeConsent, operationId, rubrics);
    }
    if (rubrics.some(rule => evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION)) throw new EvaluationError("This judge check needs judgeConsent with a call and a cost limit", 400);
    if (rubrics.length && allowModelJudges !== true) throw new EvaluationError("Model judge rules require explicit allowModelJudges=true", 400);
    return this.judge;
  }
  private insert(id: string, { name, revision, results, missing = [], origin, reuseJudgeResults, judgeConsent, ...prepared }: PreparedExperiment, judge: Judge): { experiment: Experiment; job: Job } {
    const tooLarge = () => Buffer.byteLength(JSON.stringify(results.map((result) => ({ case: result.case, snapshot: result.snapshot })))) > L.MAX_FROZEN_EXPERIMENT;
    fitSnapshotExtras(results, L.MAX_FROZEN_EXPERIMENT, () => shedUnreadContext(results, result => result.case.rules.some(rule => evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION)));
    if (tooLarge()) {
      throw new EvaluationError("Frozen dataset and candidate snapshots exceed the experiment limit", 413);
    }
    const gate = prepared.gate === undefined ? store.datasetSettings(revision.datasetId).gate : prepared.gate;
    const experiment: Experiment = { evaluationVersion: EVALUATION_VERSION, snapshotVersion: SNAPSHOT_VERSION, id,
      name: safeText(name), datasetId: revision.datasetId, datasetName: revision.datasetName,
      datasetVersion: revision.version, datasetHash: revision.hash, status: "queued", verdict: null, createdAt: Math.max(Date.now(), prepared.notBefore ?? 0), completedAt: null,
      results, summary: { total: results.length + missing.length, pass: 0, fail: 0, inconclusive: results.length + missing.length, passRate: 0 }, error: null,
      ...origin, ...(missing.length ? { partial: { missing } } : {}), ...(gate ? { gate } : {}), ...(judgeConsent ? { judgeConsent } : {}) };
    const token = randomUUID(); store.insertExperiment(experiment, token);
    const job: Job = { token, generation: this.generation, abort: new AbortController(), judge, reuse: reuseJudgeResults === true, carried: results.map(({ snapshot }) => carryForJudge(snapshot)) };
    this.jobs.set(experiment.id, job);
    return { experiment, job };
  }
  private valid(id: string, job: Job): boolean {
    return !this.closed && !job.abort.signal.aborted && job.generation === this.generation && this.jobs.get(id) === job;
  }
  private async run(id: string): Promise<void> {
    const job = this.jobs.get(id); if (!job || !this.valid(id, job)) return;
    let completedChecks = 0;
    try {
      const experiment = store.getExperiment(id); experiment.status = "running";
      experiment.results.forEach(({ snapshot }, index) => job.carried[index]?.(snapshot));
      if (!store.updateExperiment(experiment, job.token, completedChecks)) return;
      const waiting = experiment.results.flatMap(result => result.case.rules.map((rule, i) => ({ result, rule, i }))), asking = new Set<Promise<RuleResult>>();
      const work = async (): Promise<void> => { for (let next = waiting.shift(); next; next = waiting.shift()) {
        if (!this.valid(id, job)) return;
        const { result, rule, i } = next;
        let check: RuleResult;
        const kept = job.finishedChecks?.get(result.caseId)?.[i];
        if (result.inputMatch !== "match") check = pending(rule, unmatched(result));
        else if (kept) check = kept;
        // No answer about this run could count as a pass, so nobody pays for one.
        else if (rule.kind === "rubric" && job.frozenCaseIds?.has(result.caseId) && endingUnknown(result.snapshot)) check = pending(rule, UNKNOWN_ENDING);
        else if (rule.kind === "rubric") {
          const onSend = (usage?: JudgeUsage) => {
            const before = result.checks[i];
            result.checks[i] = { ...before, sent: true, ...(usage ? { usage } : {}) };
            let stored = false;
            try { stored = this.valid(id, job) && store.updateExperiment(experiment, job.token, completedChecks); }
            finally { if (!stored) result.checks[i] = before; }
            if (!stored) throw new EvaluationError("This experiment has ended");
          };
          const ask = async (): Promise<RuleResult> => {
            const asked = job.judge(rule, result.snapshot, result.case.input, { signal: job.abort.signal, onSend, ...(result.case.expectedAnswer ? { expectedAnswer: result.case.expectedAnswer } : {}) });
            asking.add(asked);
            try { return await asked; } finally { asking.delete(asked); }
          };
          try {
            check = (job.reuse ? this.hooks.reuse?.(rule, result) : null) ?? await ask();
            // Every request that is out holds the most it can cost. Its real cost is far lower, so there may be room again once it is known.
            while (check.reason === COST_LIMIT_REACHED && !check.sent && asking.size && this.valid(id, job)) { await Promise.race([...asking].map(other => other.catch(() => null))); check = await ask(); }
          }
          catch { check = stopped(rule, "Model judge could not produce a usable result", result.checks[i]); }
        } else check = evaluateRule(rule, result.snapshot, job.frozenCaseIds?.has(result.caseId) ? { frozenEvidence: true } : {});
        if (!this.valid(id, job)) return;
        result.checks[i] = boundRuleResult(withholdPass(check, result.snapshot, job.frozenCaseIds?.has(result.caseId))); completedChecks++; aggregate(experiment);
        // A regrade can finish within a second, and writing megabytes after every check would take most of it. A paid answer is saved at once.
        if ((!job.frozenCaseIds || rule.kind === "rubric") && !store.updateExperiment(experiment, job.token, completedChecks)) return;
        // Yield between persisted checks so cancellation and other daemon requests remain responsive.
        await new Promise<void>((resolve) => setImmediate(resolve));
      } };
      // A local model answers one question at a time, and the others would only run into their time limit.
      const local = waiting.some(({ rule }) => rule.kind === "rubric" && rule.provider === "local");
      await Promise.all(Array.from({ length: local ? 1 : JUDGES_AT_ONCE }, work));
      if (!this.valid(id, job)) return;
      experiment.status = "completed"; experiment.completedAt = Date.now(); aggregate(experiment);
      store.updateExperiment(experiment, job.token, completedChecks);
    } catch {
      if (this.valid(id, job)) {
        job.abort.abort();
        try {
          const record = store.getExperimentRecord(id);
          finishUnstarted(record.experiment, "Evaluation interrupted by an internal error", false);
          store.updateExperiment(record.experiment, job.token, record.completedChecks);
        } catch { /* A clear may have removed the row. Never recreate it. */ }
      }
    } finally { if (this.jobs.get(id) === job) this.jobs.delete(id); }
  }
  cancel(id: string): Experiment {
    parseId(id); const record = store.getExperimentRecord(id);
    if (record.experiment.status === "completed" || record.experiment.status === "cancelled") return record.experiment;
    const job = this.jobs.get(id);
    if (job) { clearTimeout(job.timer); job.abort.abort(); this.jobs.delete(id); }
    finishUnstarted(record.experiment, "Cancelled before all checks completed", true);
    store.updateExperiment(record.experiment, record.token, record.completedChecks);
    return record.experiment;
  }
  reset(): void {
    this.generation++;
    for (const job of this.jobs.values()) { clearTimeout(job.timer); job.abort.abort(); }
    this.jobs.clear();
    for (const { finished } of this.queue.splice(0)) finished();
  }
  close(): void {
    if (this.closed) return;
    for (const id of this.jobs.keys()) this.cancel(id);
    this.reset(); this.closed = true;
  }
  addReview(id: string, body: unknown) {
    const draft = parseReviewDraft(body);
    return store.addReview(parseId(id), { ...draft, note: safeText(draft.note) });
  }
  /** `resolve` turns a name for a baseline into the experiment that stands for it. */
  compareSummaries(value: unknown, resolve: (baseline: string, candidate: string) => string = baseline => baseline) {
    // Newest first. Adjacent rows usually share one experiment. Keep just that
    // baseline, not an entire page of potentially multi-megabyte snapshots.
    let previous: Experiment | undefined;
    return parseComparisonPairs(value).map(({ baseline, candidate }) => {
      try {
        const before = resolve(baseline, candidate);
        const right = previous?.id === candidate ? previous : store.getExperiment(candidate);
        previous = store.getExperiment(before);
        return this.compareResults(previous, right).summary;
      } catch (cause) {
        if (cause instanceof EvaluationError && [404, 409].includes(cause.status)) return null;
        throw cause;
      }
    });
  }
  compare(baselineId: string, candidateId: string): Comparison {
    // An experiment always matches itself, so a mistyped baseline would read as a clean regression check.
    if (baselineId === candidateId) throw new EvaluationError("Choose two different experiments to compare", 409);
    return this.compareResults(store.getExperiment(parseId(baselineId)), store.getExperiment(parseId(candidateId)));
  }
  /** Every pass of its batch, because one pass alone never decides a case. */
  private side(experiment: Experiment): ComparisonSide {
    return { id: experiment.id, passes: experiment.batch ? store.batchPasses(experiment.batch.id) : [experiment] };
  }
  /** Two named experiments are history, and their report never changes. The approved baseline asks about the dataset as it is now. */
  private candidate(experiment: Experiment, againstApproved: boolean): ComparisonSide {
    return { ...this.side(experiment), ...(againstApproved && isOutdated(experiment) ? { outdated: true } : {}) };
  }
  /** The facts that the page and the report decide from. `comparison` is null when the two cannot be compared, and the evidence says why. */
  decision(id: string, baselineId: string | null, againstApproved = false): { evidence: GateEvidence; comparison: Comparison | null; measured: MeasuredChanges | null } {
    const experiment = store.getExperiment(parseId(id)), baseline = baselineId === null ? null : store.getExperiment(parseId(baselineId));
    const candidate = this.candidate(experiment, againstApproved), before = baseline && this.side(baseline);
    const compared = before && comparisonProblem(before, candidate) === null ? before : null, comparison = compared && comparePasses(compared, candidate, measureCase);
    return { evidence: gateEvidence(candidate, before, measureCase), comparison,
      measured: compared && comparison && measuredChanges(compared, candidate, comparison.cases.map(item => item.caseId), comparison.newCases?.length ?? 0) };
  }
  /** Cases without a run are collected last, but a reader counts positions in the dataset. */
  report(id: string, baselineId?: string, detailed = false, againstApproved = false): EvaluationReport {
    return this.inDatasetOrder(id, this.createReport(id, baselineId, detailed, againstApproved));
  }
  /** For a baseline that is not one of the saved experiments. It is judged like the approved one. */
  reportWith(id: string, baseline: ComparisonSide): EvaluationReport {
    const experiment = store.getExperiment(parseId(id)), candidate = this.candidate(experiment, true);
    const comparison = comparisonProblem(baseline, candidate) === null ? comparePasses(baseline, candidate, measureCase) : undefined;
    return this.inDatasetOrder(id, createEvaluationReport(experiment, comparison, undefined, { candidate, baseline, measure: measureCase }));
  }
  private inDatasetOrder(id: string, report: EvaluationReport): EvaluationReport {
    if (!report.evidence) return report;
    const { datasetId, datasetVersion } = store.getExperiment(id);
    let order: Map<string, number>;
    try { order = new Map(store.getRevision(datasetId, datasetVersion).cases.map((item, index) => [item.id, index])); }
    catch (cause) { if (cause instanceof EvaluationError) return report; throw cause; }
    const at = (caseId: string) => order.get(caseId) ?? order.size;
    return { ...report, evidence: { ...report.evidence, cases: [...report.evidence.cases].sort((a, b) => at(a.caseId) - at(b.caseId)) } };
  }
  private createReport(id: string, baselineId: string | undefined, detailed: boolean, againstApproved: boolean): EvaluationReport {
    const experiment = store.getExperiment(parseId(id));
    if (baselineId === undefined) return createEvaluationReport(experiment, undefined, undefined, { candidate: this.side(experiment), baseline: null, measure: measureCase });
    if (baselineId === id) throw new EvaluationError("Choose two different experiments to compare", 409);
    const baseline = store.getExperiment(parseId(baselineId));
    const evidence = { candidate: this.candidate(experiment, againstApproved), baseline: this.side(baseline), measure: measureCase };
    if (!hasAdditions(experiment) && !hasAdditions(baseline)) {
      return createEvaluationReport(experiment, this.compareResults(baseline, experiment), detailed ? baseline : undefined, evidence);
    }
    let comparison: Comparison | undefined;
    // The gate states why two experiments cannot be compared, so a refusal is an answer here and not an error.
    try { comparison = this.compareResults(baseline, experiment); }
    catch (cause) { if (!(cause instanceof EvaluationError)) throw cause; }
    return createEvaluationReport(experiment, comparison, undefined, evidence);
  }
  private compareResults(baseline: Experiment, candidate: Experiment): Comparison {
    const byCase = new Map(candidate.results.map(result => [result.caseId, result]));
    // One captured run on both sides proves no change, which only the shared comparison knows.
    const sameRun = baseline.id !== candidate.id && baseline.results.some(result => byCase.get(result.caseId)?.runId === result.runId);
    if (sameRun || hasAdditions(baseline) || hasAdditions(candidate)) return comparePasses(this.side(baseline), this.side(candidate), measureCase);
    const baselineId = baseline.id, candidateId = candidate.id;
    let sameChecks = true;
    const compatible = baseline.status === "completed" && candidate.status === "completed" &&
      baseline.evaluationVersion === candidate.evaluationVersion && baseline.snapshotVersion === candidate.snapshotVersion &&
      baseline.datasetId === candidate.datasetId && baseline.datasetVersion === candidate.datasetVersion && baseline.datasetHash === candidate.datasetHash &&
      baseline.results.length === candidate.results.length && baseline.results.every((left) => {
        const right = byCase.get(left.caseId);
        if (!right || left.checks.length !== right.checks.length) return false;
        sameChecks &&= left.checks.every((check, index) => check.evaluatorVersion === right.checks[index].evaluatorVersion);
        return true;
      });
    if (!compatible) throw new EvaluationError("Comparison requires completed experiments with identical dataset revisions and evaluator versions", 409);
    if (!sameChecks) throw new EvaluationError(CHECKS_CHANGED, 409);
    const summary = { regressions: 0, improvements: 0, unchanged: 0, inconclusive: 0 };
    const cases = baseline.results.map((left) => {
      const right = byCase.get(left.caseId)!;
      const change = left.status === "inconclusive" || right.status === "inconclusive" ? "inconclusive" as const :
        left.status === right.status ? "unchanged" as const : left.status === "pass" ? "regression" as const : "improvement" as const;
      summary[change === "regression" ? "regressions" : change === "improvement" ? "improvements" : change]++;
      return { caseId: left.caseId, caseName: left.caseName, baseline: left.status, candidate: right.status, change,
        deltas: measureCase(left, right) };
    });
    return { baselineId, candidateId, datasetHash: baseline.datasetHash, summary, cases };
  }
}
export function createEvaluationService(options?: EvaluationServiceOptions) { return new EvaluationService(options); }
