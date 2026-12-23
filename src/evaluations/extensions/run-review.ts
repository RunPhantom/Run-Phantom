import type { NextFunction, Request, Response } from "express";
import { loadReviewEvidence } from "../run-review/evidence";
import { reviewFacts } from "../run-review/facts";
import { parsePlanRequest, parseReviewRequest, readInTurn, ReviewJobs } from "../run-review/jobs";
import { prepareRun, type ReviewJudge } from "../run-review/judge";
import { readAiReview } from "../run-review/store";
import type { RunReview } from "../run-review/types";
import { EvaluationError, fields, parseId } from "../validation-primitives";
import type { CreateExtension } from "./types";

const MAX_BODY = 64 * 1024;

/** `judge` is absent until a judge can be reached. The facts of a review never need one. */
export const createRunReviewExtension = (connect?: (context: Parameters<CreateExtension>[0]) => ReviewJudge): CreateExtension => context => {
  const jobs = connect ? new ReviewJobs(context.database, connect(context)) : null;
  const need = (): ReviewJobs => { if (!jobs) throw new EvaluationError("AI review is not available yet", 404); return jobs; };
  return {
    mount(router) {
      router.get("/run-reviews/:runId", (req: Request, res: Response, next: NextFunction) => {
        // A selection asks for many runs at once, and other requests must get their turn in between.
        readInTurn((): RunReview => {
          fields(req.query, [], "run review query");
          const runId = parseId(req.params.runId), evidence = loadReviewEvidence(runId), ai = readAiReview(context.database, runId);
          return { ...reviewFacts(evidence), ai, aiStale: ai !== null && prepareRun(evidence).fingerprint !== ai.fingerprint, aiAvailable: jobs !== null, aiBlocked: jobs?.blocked() ?? null, aiJob: jobs?.activeFor(runId) ?? null };
        }).then(review => { res.setHeader("Cache-Control", "no-store"); res.json(review); }).catch(next);
      });
    },
    // These routes can spend money, so they take requests from this machine only.
    mountGuarded(mount) {
      mount("/run-review-jobs", MAX_BODY, ({ router, route, body }) => {
        router.post("/plan", route(req => need().plan(parsePlanRequest(body(req)))));
        router.post("/", route(req => need().start(parseReviewRequest(body(req))), 202));
        router.get("/:id", route(req => need().get(req.params.id)));
        router.post("/:id/cancel", route(req => need().cancel(req.params.id)));
      });
    },
    beginClear: () => jobs?.beginClear() ?? Promise.resolve(),
    finishClear: () => jobs?.finishClear(),
    close: () => jobs?.beginClear() ?? Promise.resolve(),
  };
};
