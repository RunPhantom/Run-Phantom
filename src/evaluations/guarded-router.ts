import express, { type Request, type RequestHandler, type Response, type NextFunction } from "express";
import { isLoopbackRemoteAddress } from "../local-access";
import { decodeExecutionJson } from "./execution-endpoint";
import { EvaluationError } from "./validation";

const MAX_URL_BYTES = 4096;
export const invalidRequest = () => new EvaluationError("Invalid dataset execution request");

/** Changes whenever the workspace is cleared or its owner is lost. */
export interface GenerationAuthority { capture(): symbol; assertCurrent(generation: symbol): void }
export interface GuardedRoutes {
  readonly router: express.Router;
  /** Refuses when the workspace changed after the request began, also while `work` ran. */
  readonly route: (work: (req: Request, generation: symbol) => unknown, status?: number) => RequestHandler;
  readonly body: (req: Request) => unknown;
}
export interface GuardedRouterOptions { base: string; bodyLimit: number; tooLarge?: string; register: (routes: GuardedRoutes) => void }

/** For routes that can reach the user's agent or spend money: loopback only, exact paths, bounded JSON and one workspace generation. */
export function createGuardedRouter(authority: GenerationAuthority, { base, bodyLimit, tooLarge = `Request exceeds ${bodyLimit} bytes`, register }: GuardedRouterOptions): express.Router {
  const router = express.Router({ strict: true, caseSensitive: true });
  const generations = new WeakMap<Request, symbol>();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress) || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host ?? "")) {
      throw new EvaluationError("Execution requires a local connection", 403);
    }
    if (Buffer.byteLength(req.originalUrl) > MAX_URL_BYTES || !["GET", "POST"].includes(req.method) ||
        req.originalUrl.split("?")[0] !== base + (req.path === "/" ? "" : req.path) ||
        /[%\\#]/.test(req.path) || req.originalUrl.includes("#") ||
        (req.method !== "GET" || req.path !== "/") && req.originalUrl.includes("?")) throw invalidRequest();
    if (req.method === "GET" && (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > 0)) throw invalidRequest();
    if (req.method === "POST" && (!/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(req.headers["content-type"] ?? "") ||
        ![undefined, "identity"].includes(req.headers["content-encoding"]))) throw new EvaluationError("Send uncompressed UTF-8 JSON", 415);
    // A body may still be arriving while the workspace is cleared.
    generations.set(req, authority.capture());
    next();
  });
  router.use(express.raw({ type: "application/json", limit: bodyLimit, inflate: false }));
  register({
    router,
    // Express 4 does not see a rejected handler, so every failure goes to `next`.
    route: (work, status = 200) => (req, res, next) => {
      const generation = generations.get(req)!;
      Promise.resolve().then(() => { authority.assertCurrent(generation); return work(req, generation); }).then(result => {
        authority.assertCurrent(generation);
        res.status(status).json(result);
      }).catch(next);
    },
    body(req) {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw invalidRequest();
      return decodeExecutionJson(req.body);
    },
  });
  router.use(() => { throw new EvaluationError("Execution route not found", 404); });
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof EvaluationError) { res.status(error.status).json({ error: error.message }); return; }
    const code = error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
    const status = [400, 413, 415].includes(code) ? code : 500;
    res.status(status).json({ error: status === 413 ? tooLarge : "Dataset execution unavailable" });
  });
  return router;
}
