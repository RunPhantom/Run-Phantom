import type { NextFunction, Request, Response } from "express";
import { previewChecks } from "../check-preview";
import { findGoodRuns } from "../good-runs";
import { fields, parseId } from "../validation-primitives";
import type { CreateExtension } from "./types";

const answer = (read: (req: Request) => unknown) => (req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(read(req));
  } catch (error) { next(error); }
};

export const createAExtension: CreateExtension = () => ({
  mount(router) {
    router.post("/checks/preview", answer(req => previewChecks(req.body)));
    router.get("/good-runs", answer(req => {
      fields(req.query, ["runId"], "good run query");
      return findGoodRuns(parseId(req.query.runId));
    }));
  },
});
