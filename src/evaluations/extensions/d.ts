import { adoptDatasetKeys, syncFile } from "../dataset-file-store";
import { BATCH_LIMITS, BatchRunner } from "../execution-batches";
import { CommandRuns, mountCommandRuns } from "../command-runs";
import { invalidRequest } from "../guarded-router";
import { fields, object, parseId } from "../validation";
import type { CreateExtension } from "./types";

export const createDExtension: CreateExtension = context => {
  const batches = new BatchRunner(context), commands = new CommandRuns(context, batches.watch), { evaluations } = context;
  return {
    mount(router) {
      router.post("/datasets/sync", (req, res, next) => { try { res.json(syncFile(evaluations, req.body)); } catch (error) { next(error); } });
      router.post("/datasets/:id/adopt-keys", (req, res, next) => { try { res.status(201).json(adoptDatasetKeys(evaluations, parseId(req.params.id), req.body)); } catch (error) { next(error); } });
    },
    mountGuarded(mount) {
      mount("/executions/batches", BATCH_LIMITS.BODY_BYTES, ({ router, route, body }) => {
        router.get("/", route(req => {
          const query = [...new URL(req.originalUrl, "http://localhost").searchParams];
          if (query.length !== 1 || query[0][0] !== "datasetId") throw invalidRequest();
          return batches.list(parseId(query[0][1]));
        }));
        router.post("/", route((req, generation) => batches.start(body(req), generation), 202));
        router.get("/:id", route(req => batches.get(parseId(req.params.id))));
        router.post("/:id/cancel", route((req, generation) => { fields(object(body(req)), []); return batches.cancel(parseId(req.params.id), generation); }));
      });
      mountCommandRuns(mount, commands);
    },
    runsUpdated: runIds => { commands.runsUpdated(runIds); batches.runsUpdated(runIds); },
    beginClear: async () => { await Promise.all([commands.drain(), batches.beginClear()]); },
    finishClear: () => batches.finishClear(),
    close: async () => { await commands.drain(); await batches.close(); },
  };
};
