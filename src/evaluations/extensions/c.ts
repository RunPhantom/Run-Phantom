import type { Request, Response, Router } from "express";
import { approveBaseline, approvalProblem, endBaseline, listBaselines, resolveBaseline, setGate } from "../baselines";
import { caseHistory, datasetHistory, forgetHistory, parseLimit } from "../case-history";
import type { GateEvidence } from "../gate";
import { forgetOverview, overview } from "../overview";
import type { Comparison } from "../protocol";
import { EvaluationRefusal, type RefusalCode } from "../refusal";
import { hasUnfinishedChecks, planRegrade, startRegrade } from "../regrade";
import * as store from "../store";
import { EvaluationError, parseId, parseVersion } from "../validation";
import type { CreateExtension } from "./types";

/** Everything the page needs to show one decision. The page calls `decideGate` with the same evidence as the report and the command. */
export interface ReleaseView {
  candidateId: string;
  /** The experiment that was compared: the approved one or its regrade. Null without a baseline. */
  baselineId: string | null;
  /** Why the approved baseline cannot be used yet. */
  waiting: { code: RefusalCode | null; message: string } | null;
  comparison: Comparison | null; evidence: GateEvidence;
  /** Why this experiment cannot be approved, or null. */
  approval: string | null;
}

export const createCExtension: CreateExtension = ({ evaluations }) => {
  const forget = () => { forgetHistory(); forgetOverview(); };
  const mode = (value: unknown) => { if (value === undefined || value === "rules") return "rules" as const; if (value === "unfinished") return value; throw new EvaluationError("mode must be rules or unfinished"); };
  const version = (value: unknown) => { if (value === undefined) return undefined; if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) throw new EvaluationError("version must be a positive integer"); return parseVersion(Number(value)); };
  function release(id: string, asked: unknown): ReleaseView {
    const candidate = store.getExperiment(id);
    let baselineId: string | null = null, waiting: ReleaseView["waiting"] = null;
    if (asked !== undefined) try { baselineId = resolveBaseline(asked, id); if (baselineId === id) throw new EvaluationError("Choose two different experiments.", 409); }
    catch (cause) {
      if (!(cause instanceof EvaluationError) || cause.status !== 409) throw cause;
      baselineId = null; waiting = { code: cause instanceof EvaluationRefusal ? cause.code : null, message: cause.message };
    }
    return { candidateId: id, baselineId, waiting, ...evaluations.decision(id, baselineId), approval: approvalProblem(candidate) };
  }
  return {
    mount(router: Router) {
      const get = (path: string, read: (req: Request) => unknown) => router.get(path, (req, res, next) => {
        try { const answer = read(req); res.setHeader("Cache-Control", "no-store"); res.json(answer); } catch (cause) { next(cause); }
      });
      const change = (method: "post" | "put" | "delete", path: string, status: number, work: (req: Request) => unknown) => router[method](path, (req: Request, res: Response, next) => {
        try { const answer = work(req); if (status === 204) res.status(204).end(); else res.status(status).json(answer); } catch (cause) { next(cause); }
      });
      const id = (req: Request) => parseId(req.params.id);
      get("/overview", () => overview(evaluations));
      get("/experiments/:id/regrade-plan", req => ({ ...planRegrade(id(req), version(req.query.version), mode(req.query.mode)), unfinished: hasUnfinishedChecks(store.getExperiment(id(req))) }));
      change("post", "/experiments/:id/regrade", 202, req => startRegrade(evaluations, id(req), req.body));
      get("/experiments/:id/release", req => release(id(req), req.query.baseline));
      get("/datasets/:id/baselines", req => listBaselines(id(req)));
      change("post", "/datasets/:id/baselines", 201, req => approveBaseline(id(req), req.body));
      change("delete", "/datasets/:id/baselines/current", 204, req => endBaseline(id(req)));
      get("/datasets/:id/gate", req => ({ gate: store.datasetSettings(id(req)).gate }));
      change("put", "/datasets/:id/gate", 200, req => setGate(id(req), req.body));
      // An empty JSON body cannot be `null` here, because the daemon accepts only objects and lists.
      change("delete", "/datasets/:id/gate", 204, req => setGate(id(req), null));
      get("/datasets/:id/history", req => datasetHistory(id(req), parseLimit(req.query.limit, 10)));
      get("/datasets/:id/cases/:caseId/history", req => caseHistory(id(req), parseId(req.params.caseId), parseLimit(req.query.limit, 50)));
    },
    beginClear: async () => forget(),
    finishClear: forget,
    close: async () => forget(),
  };
};
