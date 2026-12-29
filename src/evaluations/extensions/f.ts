import type { Request, RequestHandler, Response } from "express";
import { canonicalTimeZone } from "../../stats/time-buckets";
import { FailurePatternReader } from "../failure-patterns";
import type { Judge } from "../judge-consent";
import type { FailureReport } from "../protocol";
import { FAILURE_DAYS, STANDING_LIMITS } from "../standing-protocol";
import { StandingRuntime, type StandingClock } from "../standing-runtime";
import { EvaluationError, fields, object } from "../validation-primitives";
import type { EvaluationExtension, ExtensionContext } from "./types";

function query(req: Request, allowed: readonly string[]): Record<string, unknown> {
  if (Object.keys(req.query).some(key => !allowed.includes(key))) throw new EvaluationError("Unsupported query parameter");
  return req.query;
}
function wholeDays(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const days = typeof value === "string" && /^[1-9]\d?$/.test(value) ? Number(value) : 0;
  if (days < 1 || days > STANDING_LIMITS.MAX_DAYS) throw new EvaluationError(`days must be a whole number from 1 to ${STANDING_LIMITS.MAX_DAYS}`);
  return days;
}
function zone(value: unknown): string {
  if (value === undefined) return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const name = typeof value === "string" ? canonicalTimeZone(value) : null;
  if (name === null) throw new EvaluationError("timeZone must be an IANA name such as Europe/Berlin");
  return name;
}

export const createFExtension = ({ database, spend }: Pick<ExtensionContext, "database" | "spend">, clock?: StandingClock, judge?: Judge): EvaluationExtension => {
  const runtime = new StandingRuntime(database, spend, clock, judge), patterns = new FailurePatternReader(database, runtime.store, clock?.now), { store } = runtime;
  const route = (handler: (req: Request, res: Response) => unknown, status = 200): RequestHandler => (req, res, next) => {
    Promise.resolve().then(() => { runtime.assertOpen(); return handler(req, res); }).then(value => {
      if (res.destroyed) return;
      res.setHeader("Cache-Control", "no-store");
      if (value === undefined) res.status(204).end(); else res.status(status).json(value);
    }).catch(next);
  };
  const mark = (resolved: boolean) => route(req => { fields(object(req.body ?? {}, "request"), [], "request"); return patterns.mark(req.params.key as string, resolved); });
  return {
    mount(router) {
      router.get("/standing-checks", route(() => store.list()));
      router.post("/standing-checks", route(req => store.create(req.body), 201));
      router.post("/standing-checks/preview", route(async (req, res) => {
        const abort = new AbortController();
        res.on("close", () => { abort.abort(); });
        return runtime.preview(req.body, abort.signal);
      }));
      router.put("/standing-checks/:id", route(req => store.update(req.params.id as string, req.body)));
      router.delete("/standing-checks/:id", route(req => { store.delete(req.params.id as string); }));
      router.get("/standing-checks/:id/trend", route(req => { const { days, timeZone } = query(req, ["days", "timeZone"]); return runtime.trend(req.params.id as string, wholeDays(days, 7), zone(timeZone)); }));
      router.get("/failures", route(req => {
        const asked = query(req, ["days", "messages"]), days = wholeDays(asked.days, 7);
        if (!(FAILURE_DAYS as readonly number[]).includes(days)) throw new EvaluationError("days must be 1, 7 or 30");
        if (asked.messages !== undefined && asked.messages !== "1") throw new EvaluationError("messages must be 1 or left out");
        return patterns.report(days as FailureReport["days"], asked.messages === "1");
      }));
      router.post("/failures/:key/resolve", mark(true));
      router.post("/failures/:key/reopen", mark(false));
    },
    runsUpdated(ids) { for (const id of ids) patterns.forgetRun(id); runtime.runsUpdated(ids); },
    beginClear: () => runtime.beginClear(),
    finishClear() { patterns.forget(); runtime.finishClear(); },
    close: () => runtime.close(),
  };
};
