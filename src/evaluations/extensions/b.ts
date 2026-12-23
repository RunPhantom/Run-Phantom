import type { NextFunction, Request, RequestHandler, Response } from "express";
import { assertPriced, callCounter, consentedJudge } from "../judge-consent";
import { estimateExperiment } from "../judge-estimate";
import { readLocalJudge } from "../judge-local";
import { probeLocalJudge } from "../judge-probe";
import { createJudgeReuse } from "../judge-reuse";
import { createJudgeTrials } from "../judge-trials";
import { EvaluationError, fields, object } from "../validation-primitives";
import type { CreateExtension } from "./types";

const route = (work: (req: Request) => unknown, status = 200): RequestHandler => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve().then(() => work(req)).then(value => { res.setHeader("Cache-Control", "no-store"); res.status(status).json(value); }).catch(next);
};

export const createBExtension: CreateExtension = ({ database, evaluations, spend }) => {
  const calls = callCounter(database), trials = createJudgeTrials({ database, spend, calls });
  evaluations.useJudgeHooks({
    consent(consent, operationId, rules) { assertPriced(rules); return consentedJudge({ spend, consent, operationId, purpose: "judge", calls }); },
    reuse: createJudgeReuse(database),
  });
  let probe: { abort: AbortController; done: Promise<unknown> } | null = null, open = true;
  const stopProbe = async () => { probe?.abort.abort(); await probe?.done.catch(() => undefined); };
  return {
    mount(router) {
      router.get("/judges/local", route(() => readLocalJudge().status));
      router.post("/judges/estimate", route(req => estimateExperiment(req.body)));
      router.post("/judge-trials/preview", route(req => trials.preview(req.body)));
      router.post("/judge-trials", route(req => trials.start(req.body), 202));
      router.get("/judge-trials", route(() => trials.list()));
      router.get("/judge-trials/:id", route(req => trials.get(req.params.id)));
      router.post("/judge-trials/:id/cancel", route(req => trials.cancel(req.params.id)));
    },
    mountGuarded(mount) {
      mount("/judges/local/probe", 256, ({ router, route: guarded, body }) => {
        router.post("/", guarded(async req => {
          fields(object(body(req)), []);
          if (probe || !open) throw new EvaluationError("The local judge is already being tested", 409);
          const abort = new AbortController(), done = probeLocalJudge(abort.signal), current = { abort, done };
          probe = current;
          try { return await done; } finally { if (probe === current) probe = null; }
        }));
      });
    },
    async beginClear() { open = false; await Promise.all([trials.beginClear(), stopProbe()]); },
    finishClear() { open = true; trials.finishClear(); },
    async close() { open = false; await Promise.all([trials.close(), stopProbe()]); },
  };
};
