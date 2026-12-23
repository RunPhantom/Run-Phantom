import { compareExperimentCode } from "../code-version-store";
import { readFixBrief } from "../fix-brief-source";
import { FixCheckRunner, parseFixCheckSource, type RunnerTiming } from "../fix-check-runner";
import { FIX_CHECK_LIMITS } from "../fix-loop-protocol";
import { invalidRequest } from "../guarded-router";
import { getExperiment } from "../store";
import { fields, object, parseId } from "../validation";
import type { CreateExtension } from "./types";

/** Fix check, what changed in the code, and the fix brief. They cross the lanes, so they are a unit of their own. */
export const createFixLoop = (timing?: Partial<RunnerTiming>): CreateExtension => context => {
  const checks = new FixCheckRunner(context, timing), { database } = context;
  return {
    mount(router) {
      router.get("/experiments/:id/cases/:caseId/fix-brief", (req, res, next) => {
        try { res.setHeader("Cache-Control", "no-store"); res.json({ text: readFixBrief(database, parseId(req.params.id), parseId(req.params.caseId), req.socket.localPort) }); } catch (error) { next(error); }
      });
      router.get("/code-changes", (req, res, next) => {
        try { res.setHeader("Cache-Control", "no-store"); res.json(compareExperimentCode(database, getExperiment(parseId(req.query.baseline)), getExperiment(parseId(req.query.candidate)))); } catch (error) { next(error); }
      });
    },
    mountGuarded(mount) {
      mount("/fix-checks", FIX_CHECK_LIMITS.BODY_BYTES, ({ router, route, body }) => {
        router.get("/", route(req => {
          const query = [...new URL(req.originalUrl, "http://localhost").searchParams];
          if (query.length !== 1 || query[0][0] !== "runId") throw invalidRequest();
          return checks.overview(parseId(query[0][1]));
        }));
        router.post("/", route((req, generation) => checks.start(body(req), generation), 202));
        router.post("/plan", route(req => { const value = object(body(req), "Fix check"); fields(value, ["source"], "Fix check"); return checks.plan(parseFixCheckSource(value.source), req.socket.localPort); }));
        router.post("/command", route((req, generation) => checks.fromCommand(body(req), generation), 201));
        router.get("/:id", route(req => checks.get(parseId(req.params.id))));
        router.post("/:id/cancel", route(req => { fields(object(body(req)), []); return checks.cancel(parseId(req.params.id)); }));
        router.post("/:id/case", route(req => checks.saveCase(parseId(req.params.id), body(req)), 201));
      });
    },
    runsUpdated: runIds => checks.runsUpdated(runIds),
    beginClear: () => checks.beginClear(),
    close: () => checks.close(),
  };
};
export const createFixLoopExtension = createFixLoop();
