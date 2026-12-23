import type express from "express";
import type { ExecutionRuntime } from "./execution-runtime";
import { createGuardedRouter, invalidRequest } from "./guarded-router";
import { fields, object, parseId, parseVersion } from "./validation";

function historyRevision(query: URLSearchParams): [string, number, string] {
  const id = parseId(query.get("datasetId")), version = query.get("version"), hash = query.get("datasetHash");
  if (Array.from(query).length !== 3 || Buffer.byteLength(id) > 128 ||
      !version || !/^[1-9]\d*$/.test(version) || !hash || !/^[a-f0-9]{64}$/.test(hash)) throw invalidRequest();
  return [id, parseVersion(Number(version)), hash];
}

export function createExecutionRouter(runtime: ExecutionRuntime): express.Router {
  return createGuardedRouter(runtime, { base: "/api/evaluations/executions", bodyLimit: 4096, tooLarge: "Execution request exceeds 4096 bytes",
    register({ router, route, body }) {
      router.get("/capabilities", route(() => runtime.capabilities()));
      router.get("/", route(req => runtime.history(...historyRevision(new URL(req.originalUrl, "http://localhost").searchParams))));
      router.post("/", route((req, generation) => runtime.start(body(req), generation), 202));
      router.get("/:id", route(req => runtime.get(parseId(req.params.id))));
      router.post("/:id/cancel", route((req, generation) => {
        fields(object(body(req)), []);
        return runtime.cancel(parseId(req.params.id), generation);
      }));
    } });
}
