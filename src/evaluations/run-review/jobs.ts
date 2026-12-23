import type { Database } from "bun:sqlite";
import { EVALUATION_LIMITS, type JudgeConsent } from "../protocol";
import { array, boundedText, EvaluationError, fields, number, object, parseId } from "../validation-primitives";
import { JUDGE_MODEL } from "./checks";
import { loadReviewEvidence } from "./evidence";
import { planRun, prepareRun, readAnswers, type ReviewJudge } from "./judge";
import { readAiReview, saveAiReview } from "./store";
import { RUN_REVIEW_LIMITS as L, type AiReviewJob, type AiReviewPlan, type AiReviewRequest } from "./types";

function parseRunIds(value: unknown): string[] {
  const ids = array(value, "runIds", L.runs, 1).map(parseId);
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
  fields(body, ["runIds", "operationKey", "consent"], "run review");
  const operationKey = boundedText(body.operationKey, "operationKey", 64);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(operationKey)) throw new EvaluationError("operationKey must be a UUID");
  const consent = object(body.consent, "consent");
  fields(consent, ["maxCalls", "maxCostUsd"], "consent");
  const limits: JudgeConsent = { maxCalls: number(consent.maxCalls, "maxCalls", true), maxCostUsd: number(consent.maxCostUsd, "maxCostUsd") };
  if (limits.maxCalls < 1 || limits.maxCalls > EVALUATION_LIMITS.MAX_JUDGE_CALLS || limits.maxCostUsd > EVALUATION_LIMITS.MAX_JUDGE_COST_USD) {
    throw new EvaluationError(`Allow 1 to ${EVALUATION_LIMITS.MAX_JUDGE_CALLS} calls and at most ${EVALUATION_LIMITS.MAX_JUDGE_COST_USD} USD`);
  }
  return { runIds: parseRunIds(body.runIds), operationKey, consent: limits };
}

interface Job { view: AiReviewJob; request: string; abort: AbortController; work: Promise<void> }

/** Reviews that call a model. Nothing starts without a call limit and a cost limit, and the same request never starts twice. */
export class ReviewJobs {
  private readonly jobs = new Map<string, Job>();
  private admitting = true;
  constructor(private readonly db: Database, private readonly judge: ReviewJudge, private readonly now: () => number = Date.now) {}

  /** Reads the runs and works out the price. Sends nothing. */
  plan(runIds: readonly string[]): AiReviewPlan {
    const plan: AiReviewPlan = { unavailable: this.judge.unavailable(), model: JUDGE_MODEL, calls: 0, maximumCostUsd: 0, runs: [] };
    for (const runId of runIds) {
      const row = { runId, runName: runId.slice(0, 12), reason: null as string | null, seesInstructions: false, seesTools: "none" as const, reviewed: false };
      try {
        const evidence = loadReviewEvidence(runId, this.now()), found = planRun(this.judge, prepareRun(evidence)), saved = readAiReview(this.db, runId);
        const common = { ...row, runName: evidence.snapshot.runName, reviewed: saved?.runUpdatedAt === evidence.updatedAt };
        if (found.reason !== null) { plan.runs.push({ ...common, reason: found.reason }); continue; }
        plan.runs.push({ ...common, seesInstructions: found.seesInstructions, seesTools: found.sees });
        plan.calls++;
        plan.maximumCostUsd = plan.maximumCostUsd === null || found.ceilingUsd === null ? null : plan.maximumCostUsd + found.ceilingUsd;
      } catch (error) {
        if (!(error instanceof EvaluationError)) throw error;
        plan.runs.push({ ...row, reason: error.status === 404 ? "This run was deleted." : error.message });
      }
    }
    return plan;
  }

  start({ runIds, operationKey, consent }: AiReviewRequest): AiReviewJob {
    const request = JSON.stringify([runIds, consent]), known = this.jobs.get(operationKey);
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
    const job: Job = { request, abort: new AbortController(), work: Promise.resolve(),
      view: { id: operationKey, status: "running", createdAt: this.now(), runs: runIds.map(runId => ({ runId, status: "waiting", reason: null })), costUsd: 0, unknownCostCalls: 0 } };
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
    // The caller gets its answer before the first run is read.
    await new Promise<void>(resolve => setImmediate(resolve));
    const ask = this.judge.open(job.view.id, consent), waiting = [...job.view.runs];
    const worker = async () => {
      for (let run = waiting.shift(); run; run = waiting.shift()) {
        if (job.abort.signal.aborted) return;
        run.status = "running";
        let reason: string | null;
        try { reason = await this.review(run.runId, ask, job.abort.signal); }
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
  private async review(runId: string, ask: ReturnType<ReviewJudge["open"]>, signal: AbortSignal): Promise<string | null> {
    const evidence = loadReviewEvidence(runId, this.now()), run = prepareRun(evidence), plan = planRun(this.judge, run);
    if (plan.reason !== null) return plan.reason;
    const result = await ask(plan.rule, run.view, signal);
    // After a stop or a clear, nothing may be written.
    if (signal.aborted) return "Stopped before this run was reviewed.";
    const answer = readAnswers(result, run, plan, { runId, runUpdatedAt: evidence.updatedAt, reviewedAt: this.now() });
    if ("reason" in answer) return answer.reason;
    return saveAiReview(this.db, answer) ? null : "This run was deleted.";
  }
}
