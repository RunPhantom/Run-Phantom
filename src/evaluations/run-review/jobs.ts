import type { Database } from "bun:sqlite";
import { EVALUATION_LIMITS, type JudgeConsent } from "../protocol";
import { array, boundedText, EvaluationError, fields, number, object, parseId } from "../validation-primitives";
import { JUDGE_MODEL } from "./checks";
import { loadReviewEvidence } from "./evidence";
import { confirmed, planRun, prepareRun, readAnswers, reportsProblem, type ReviewJudge } from "./judge";
import { readAiReview, saveAiReview } from "./store";
import { RUN_REVIEW_LIMITS as L, type AiReviewJob, type AiReviewPlan, type AiReviewRequest } from "./types";

function parseRunIds(value: unknown): string[] {
  return different(array(value, "runIds", L.runs, 1).map(parseId));
}
function different(ids: string[]): string[] {
  if (new Set(ids).size !== ids.length) throw new EvaluationError("Each run can be chosen once");
  return ids;
}
export function parsePlanRequest(value: unknown): string[] {
  const body = object(value, "review plan");
  fields(body, ["runIds"], "review plan");
  return parseRunIds(body.runIds);
}
export function parseReviewRequest(value: unknown): AiReviewRequest {
  const body = object(value, "run review");
  fields(body, ["runs", "operationKey", "consent"], "run review");
  const operationKey = boundedText(body.operationKey, "operationKey", 64).toLowerCase();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operationKey)) throw new EvaluationError("operationKey must be a UUID");
  const consent = object(body.consent, "consent");
  fields(consent, ["maxCalls", "maxCostUsd"], "consent");
  const limits: JudgeConsent = { maxCalls: number(consent.maxCalls, "maxCalls", true), maxCostUsd: number(consent.maxCostUsd, "maxCostUsd") };
  if (limits.maxCalls < 1 || limits.maxCalls > EVALUATION_LIMITS.MAX_JUDGE_CALLS || limits.maxCostUsd > EVALUATION_LIMITS.MAX_JUDGE_COST_USD) {
    throw new EvaluationError(`Allow 1 to ${EVALUATION_LIMITS.MAX_JUDGE_CALLS} calls and at most ${EVALUATION_LIMITS.MAX_JUDGE_COST_USD} USD`);
  }
  const runs = array(body.runs, "runs", L.runs, 1).map(item => {
    const run = object(item, "run"), fingerprint = boundedText(run.fingerprint, "fingerprint", 32);
    fields(run, ["runId", "fingerprint", "again"], "run");
    if (typeof run.again !== "boolean") throw new EvaluationError("again must be true or false");
    if (!/^[0-9a-f]{32}$/.test(fingerprint)) throw new EvaluationError("fingerprint must come from a plan");
    return { runId: parseId(run.runId), fingerprint, again: run.again };
  });
  different(runs.map(run => run.runId));
  return { runs, operationKey, consent: limits };
}

/** Lets other requests through, because reading a large trace takes a while. */
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 0));
let reading: Promise<unknown> = Promise.resolve();
/** One trace at a time, with a pause after each, however many runs are open. */
export function readInTurn<T>(read: () => T): Promise<T> {
  const turn = reading.then(read);
  reading = turn.then(pause, pause);
  return turn;
}

interface Job { view: AiReviewJob; request: string; fingerprints: ReadonlyMap<string, string>; abort: AbortController; work: Promise<void> }

/** Reviews that call a model. Nothing starts without a call limit and a cost limit, and the same request never starts twice. */
export class ReviewJobs {
  private readonly jobs = new Map<string, Job>();
  private admitting = true;
  constructor(private readonly db: Database, private readonly judge: ReviewJudge, private readonly now: () => number = Date.now) {}

  /** What is missing before anything can start, or null. */
  blocked(): string | null { return this.judge.unavailable(); }
  /** The review that has this run waiting or open. */
  activeFor(runId: string): string | null {
    for (const { view } of this.jobs.values()) if (view.status === "running" && view.runs.some(run => run.runId === runId && (run.status === "waiting" || run.status === "running"))) return view.id;
    return null;
  }

  /** Reads the runs and works out the price. Sends nothing. */
  async plan(runIds: readonly string[]): Promise<AiReviewPlan> {
    const plan: AiReviewPlan = { unavailable: this.judge.unavailable(), model: JUDGE_MODEL, preview: null, runs: [] };
    for (const [index, runId] of runIds.entries()) {
      if (index) await pause();
      const row: AiReviewPlan["runs"][number] = { runId, runName: runId.slice(0, 12), reason: null, seesInstructions: false, seesTools: "none", reviewed: false, ceilingUsd: null, fingerprint: null };
      plan.runs.push(row);
      try {
        const evidence = loadReviewEvidence(runId, this.now()), run = prepareRun(evidence), found = planRun(this.judge, run);
        row.runName = evidence.snapshot.runName;
        row.reviewed = readAiReview(this.db, runId)?.fingerprint === run.fingerprint;
        if (found.reason !== null) { row.reason = found.reason; continue; }
        if (this.activeFor(runId)) { row.reason = "A model is already reading this run."; continue; }
        Object.assign(row, { seesInstructions: found.seesInstructions, seesTools: found.sees, ceilingUsd: found.ceilingUsd, fingerprint: run.fingerprint });
        if (runIds.length === 1) plan.preview = found.text;
      } catch (error) {
        if (!(error instanceof EvaluationError)) throw error;
        row.reason = error.status === 404 ? "This run was deleted." : error.message;
      }
    }
    return plan;
  }

  start({ runs, operationKey, consent }: AiReviewRequest): AiReviewJob {
    const request = JSON.stringify([runs, consent]), known = this.jobs.get(operationKey);
    if (known) {
      if (known.request !== request) throw new EvaluationError("This operation key was used for another review", 409);
      return this.show(known);
    }
    if (!this.admitting) throw new EvaluationError("The workspace is being cleared", 409);
    const missing = this.judge.unavailable();
    if (missing) throw new EvaluationError(missing, 409);
    // The spending record outlives a restart, so a request that was sent before one is not sent again.
    if (this.judge.spent(operationKey).calls) throw new EvaluationError("This review was started before Run Phantom restarted. Start a new one.", 409);
    if ([...this.jobs.values()].filter(job => job.view.status === "running").length >= L.jobs) throw new EvaluationError("Two reviews are already running. Wait for one to finish.", 409);
    // Two windows can ask at the same moment, and the same run must not be paid for twice.
    if (runs.some(run => this.activeFor(run.runId))) throw new EvaluationError(runs.length === 1 ? "A model is already reading this run." : "A model is already reading one of these runs. Wait until it has finished.", 409);
    // Another window may have asked and been answered in the meantime.
    if (runs.some(run => !run.again && readAiReview(this.db, run.runId)?.fingerprint === run.fingerprint)) throw new EvaluationError(runs.length === 1 ? "This run has an answer already. Nothing was sent." : "One of these runs has an answer by now. Nothing was sent. Look again at what would be sent.", 409);
    const job: Job = { request, fingerprints: new Map(runs.map(run => [run.runId, run.fingerprint])), abort: new AbortController(), work: Promise.resolve(),
      view: { id: operationKey, status: "running", createdAt: this.now(), runs: runs.map(({ runId }) => ({ runId, status: "waiting", reason: null })), costUsd: 0, unknownCostCalls: 0 } };
    for (const [id, old] of this.jobs) if (this.jobs.size >= L.keptJobs && old.view.status !== "running") this.jobs.delete(id);
    this.jobs.set(operationKey, job);
    job.work = this.run(job, consent);
    return this.show(job);
  }

  get(id: string): AiReviewJob {
    const job = this.jobs.get(id);
    if (!job) throw new EvaluationError("Review not found", 404);
    return this.show(job);
  }
  cancel(id: string): AiReviewJob {
    const job = this.jobs.get(id);
    if (!job) throw new EvaluationError("Review not found", 404);
    this.stop(job);
    return this.show(job);
  }

  async beginClear(): Promise<void> {
    this.admitting = false;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) this.stop(job);
    await Promise.all(jobs.map(job => job.work));
    this.jobs.clear();
  }
  finishClear(): void { this.admitting = true; }

  private stop(job: Job): void {
    if (job.view.status !== "running") return;
    job.view.status = "cancelled";
    for (const run of job.view.runs) if (run.status === "waiting" || run.status === "running") { run.status = "notReviewed"; run.reason = "Stopped before this run was reviewed."; }
    job.abort.abort();
  }
  private show(job: Job): AiReviewJob {
    const { costUsd, unknownCostCalls } = this.judge.spent(job.view.id);
    return structuredClone({ ...job.view, costUsd, unknownCostCalls });
  }

  private async run(job: Job, consent: JudgeConsent): Promise<void> {
    const ask = this.judge.open(job.view.id, consent), waiting = [...job.view.runs];
    const worker = async () => {
      for (let run = waiting.shift(); run; run = waiting.shift()) {
        // The caller gets its answer before the first run is read.
        await pause();
        if (job.abort.signal.aborted) return;
        run.status = "running";
        let reason: string | null;
        try { reason = await this.review(run.runId, job.fingerprints.get(run.runId)!, ask, job.abort.signal); }
        catch (error) {
          reason = error instanceof EvaluationError ? error.message : "The review of this run stopped because of an internal error.";
          if (!(error instanceof EvaluationError)) console.error("[runphantom] A run review failed.", error);
        }
        if (job.abort.signal.aborted) return;
        run.status = reason === null ? "done" : "notReviewed"; run.reason = reason;
      }
    };
    await Promise.all(Array.from({ length: L.concurrency }, worker));
    if (job.view.status === "running") job.view.status = "completed";
  }
  private async review(runId: string, agreed: string, ask: ReturnType<ReviewJudge["open"]>, signal: AbortSignal): Promise<string | null> {
    const { evidence, run, plan } = await readInTurn(() => { const evidence = loadReviewEvidence(runId, this.now()), run = prepareRun(evidence); return { evidence, run, plan: planRun(this.judge, run) }; });
    if (signal.aborted) return "Stopped before this run was reviewed.";
    if (run.fingerprint !== agreed) return "This run changed after you looked at what would be sent. Nothing was sent for it.";
    if (plan.reason !== null) return plan.reason;
    const first = await ask(plan.rule, run.view, signal);
    if (signal.aborted) return "Stopped before this run was reviewed.";
    const { result, unconfirmed } = reportsProblem(first) ? confirmed(first, await ask(plan.rule, run.view, signal)) : { result: first, unconfirmed: false };
    // After a stop or a clear, nothing may be written.
    if (signal.aborted) return "Stopped before this run was reviewed.";
    const answer = readAnswers(result, run, plan, { runId, runUpdatedAt: evidence.updatedAt, fingerprint: run.fingerprint, reviewedAt: this.now() });
    if ("reason" in answer) return answer.reason;
    if (unconfirmed && answer.findings.length) answer.unconfirmed = true;
    return readInTurn(() => {
      if (signal.aborted) return "Stopped before this run was reviewed.";
      // Nothing else runs between this look and the write, so the answer always belongs to the run that is stored.
      let now: string | null;
      try { now = prepareRun(loadReviewEvidence(runId, this.now())).fingerprint; } catch (error) { if (!(error instanceof EvaluationError)) throw error; now = null; }
      if (now === null) return "This run was deleted.";
      if (now !== run.fingerprint) return "This run changed while the model was reading it, so the answer was not kept.";
      return saveAiReview(this.db, answer) ? null : "The answer was too long to keep.";
    });
  }
}
