import type { NextFunction, Request, RequestHandler, Response } from "express";
import { checkComparison } from "../comparison-checks";
import { PromptRuns } from "../prompt-runs";
import type { CreateExtension } from "./types";

const route = (work: (req: Request) => unknown, status = 200): RequestHandler => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve().then(() => work(req)).then(value => { res.setHeader("Cache-Control", "no-store"); res.status(status).json(value); }).catch(next);
};

export const createGExtension: CreateExtension = ({ database, evaluations, spend, prompts }) => {
  const runs = new PromptRuns({ database, evaluations, spend, host: prompts });
  return {
    mount(router) {
      router.post("/prompt-runs/preview", route(req => runs.preview(req.body)));
      router.post("/prompt-runs", route(req => runs.start(req.body), 202));
      router.get("/prompt-runs", route(req => runs.list(req.query.promptId)));
      router.get("/prompt-runs/:id", route(req => runs.get(req.params.id)));
      router.post("/prompt-runs/:id/cancel", route(req => runs.cancel(req.params.id)));
      router.post("/comparison-checks", route(req => checkComparison(req.body, id => prompts.comparison(id))));
    },
    beginClear: () => runs.stop(),
    finishClear() { runs.resume(); },
    close: () => runs.stop(),
  };
};
