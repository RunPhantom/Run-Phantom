import { createComparisonProviderClient } from "../../prompts/providers";
import { getEffectiveSecret } from "../../secret-store";
import { ConversationRuntime } from "../conversation-runtime";
import { invalidRequest } from "../guarded-router";
import { ScenarioStore } from "../scenario-store";
import { fields, object, parseId, parseVersion } from "../validation";
import type { CreateExtension } from "./types";

/** Two lists of checks with long expected texts still fit. */
const REQUEST_BYTES = 128 * 1024;

export const createEExtension: CreateExtension = ({ database, authority, spend, waitForTraces }) => {
  const scenarios = new ScenarioStore(database);
  const runtime = new ConversationRuntime({ database, authority, scenarios, spend, waitForTraces,
    playerClient: createComparisonProviderClient({ resolveCredential: provider => getEffectiveSecret(provider) }) });
  return {
    mount(router) {
      router.use("/scenarios", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
      router.get("/scenarios", (_req, res) => { res.json(scenarios.list(id => runtime.lastRun(id))); });
      router.post("/scenarios", (req, res) => { res.status(201).json(scenarios.create(req.body)); });
      router.get("/scenarios/:id", (req, res) => {
        const { version } = req.query;
        if (version !== undefined && (typeof version !== "string" || !/^[1-9]\d*$/.test(version))) throw invalidRequest();
        res.json(scenarios.get(parseId(req.params.id), version === undefined ? undefined : parseVersion(Number(version))));
      });
      router.put("/scenarios/:id", (req, res) => { res.json(scenarios.update(parseId(req.params.id), req.body)); });
      router.delete("/scenarios/:id", (req, res) => { scenarios.delete(parseId(req.params.id)); res.status(204).end(); });
    },
    mountGuarded(mount) {
      mount("/conversations", REQUEST_BYTES, ({ router, route, body }) => {
        router.get("/", route(req => {
          const query = [...new URL(req.originalUrl, "http://localhost").searchParams];
          if (!query.length) return runtime.history();
          const [name, value] = query[0];
          if (query.length > 1 || name !== "scenarioId" && !(name === "kind" && value === "played")) throw invalidRequest();
          return runtime.history(name === "kind" ? { kind: "played" } : { scenarioId: parseId(value) });
        }));
        router.post("/", route((req, generation) => runtime.start(body(req), generation), 202));
        router.post("/played", route((req, generation) => runtime.startPlayed(body(req), generation), 202));
        router.get("/:id", route(req => runtime.get(parseId(req.params.id))));
        router.post("/:id/cancel", route((req, generation) => {
          fields(object(body(req)), []);
          return runtime.cancel(parseId(req.params.id), generation);
        }));
      });
    },
    runsUpdated(runIds) { runtime.runsUpdated(runIds); },
    runsDeleting(runIds) { runtime.runsDeleting(runIds); },
    beginClear: () => runtime.beginClear(),
    finishClear() { runtime.finishClear(); },
    close: () => runtime.close(),
  };
};
