import express, { type Request, type Response, type NextFunction } from "express";
import { isLoopbackRemoteAddress } from "../local-access";
import { decodeExecutionJson } from "./execution-endpoint";
import type { ExecutionRuntime } from "./execution-runtime";
import { EvaluationError, fields, object, parseId, parseVersion } from "./validation";

const base = "/api/evaluations/executions";
const requestLimit = 4096;
const invalid = () => new EvaluationError("Invalid dataset execution request");

function historyRevision(query: URLSearchParams): [string, number, string] {
  const id = parseId(query.get("datasetId")), version = query.get("version"), hash = query.get("datasetHash");
  if (Array.from(query).length !== 3 || Buffer.byteLength(id) > 128 ||
      !version || !/^[1-9]\d*$/.test(version) || !hash || !/^[a-f0-9]{64}$/.test(hash)) throw invalid();
  return [id, parseVersion(Number(version)), hash];
}

export function createExecutionRouter(runtime: ExecutionRuntime): express.Router {
  const router = express.Router({ strict: true, caseSensitive: true });
  const generations = new WeakMap<Request, symbol>();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress) || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host ?? "")) {
      throw new EvaluationError("Execution requires a local connection", 403);
    }
    if (Buffer.byteLength(req.originalUrl) > requestLimit || !["GET", "POST"].includes(req.method) ||
        req.originalUrl.split("?")[0] !== base + (req.path === "/" ? "" : req.path) ||
        /[%\\#]/.test(req.path) || req.originalUrl.includes("#") ||
        (req.method !== "GET" || req.path !== "/") && req.originalUrl.includes("?")) throw invalid();
    if (req.method === "GET" && (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > 0)) throw invalid();
    if (req.method === "POST" && (!/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(req.headers["content-type"] ?? "") ||
        ![undefined, "identity"].includes(req.headers["content-encoding"]))) throw new EvaluationError("Send uncompressed UTF-8 JSON", 415);
    // A body may still be arriving while the workspace is cleared.
    generations.set(req, runtime.capture());
    next();
  });
  router.use(express.raw({ type: "application/json", limit: requestLimit, inflate: false }));
  const route = (work: (req: Request, generation: symbol) => unknown, status = 200) => (req: Request, res: Response) => {
    const generation = generations.get(req)!;
    runtime.assertCurrent(generation);
    const result = work(req, generation);
    runtime.assertCurrent(generation);
    res.status(status).json(result);
  };
  const body = (req: Request) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw invalid();
    return decodeExecutionJson(req.body);
  };
  router.get("/capabilities", route(() => runtime.capabilities()));
  router.get("/", route(req => runtime.history(...historyRevision(new URL(req.originalUrl, "http://localhost").searchParams))));
  router.post("/", route((req, generation) => runtime.start(body(req), generation), 202));
  router.get("/:id", route(req => runtime.get(parseId(req.params.id))));
  router.post("/:id/cancel", route((req, generation) => {
    fields(object(body(req)), []);
    return runtime.cancel(parseId(req.params.id), generation);
  }));
  router.use(() => { throw new EvaluationError("Execution route not found", 404); });
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof EvaluationError) { res.status(error.status).json({ error: error.message }); return; }
    const code = error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
    const status = [400, 413, 415].includes(code) ? code : 500;
    res.status(status).json({ error: status === 413 ? "Execution request exceeds 4096 bytes" : "Dataset execution unavailable" });
  });
  return router;
}
