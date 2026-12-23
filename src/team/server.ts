import express, { type Request, type Response, type NextFunction } from "express";
import { createServer as httpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { gunzip } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { resolveBuiltAppDir } from "../ui-assets";
import { parseJsonEvidence } from "../evaluations/json-evidence";
import { hasDuplicateJsonKeys } from "../json-keys";
import { ANALYTICS_LIMITS } from "../pricing/analytics";
import { TeamStore, type SessionContext, type ProjectContext } from "./store";
import { TeamCheckService } from "./checks";
import type { TeamEvidenceRead, TeamEvidenceWrite, TeamEvidenceResponse } from "./evidence";
import type { TeamPromptRead, TeamPromptWrite, TeamPromptResponse } from "./prompts";
import { PROMPT_LIMITS, PromptRegistryError, promptId, promptInteger, promptObject, type PromptCapability, type PromptFence } from "../prompts/protocol";
import { EvidenceError, type EvidenceCapability } from "../evaluations/evidence-protocol";
import { EVIDENCE_HEADER_BYTES, EVIDENCE_IMPORT_CONTENT_TYPE } from "../evaluations/evidence-import";
import { evidenceInteger, evidenceText } from "../evaluations/evidence-validation";
import { strictEvidenceJson } from "../evaluations/evidence-reader/json";
import { readerLimits } from "../evaluations/evidence-reader/limits";
import { normalizeTeamIngest } from "./ingest";
import { TeamError } from "./errors";
import type { TeamComparisonRead, TeamComparisonWrite, TeamComparisonResponse } from "./comparisons";
import type { ComparisonFence } from "../prompts/comparison-store";
import { COMPARISON_LIMITS } from "../prompts/comparison-protocol";
import type { ComparisonRuntimeOptions } from "../prompts/comparison-runtime";
import { EvaluationError, parseVersion } from "../evaluations/validation";
import { REVIEW_LIMITS } from "../review-queues/protocol";
import { exportTeamReviewRevision } from "./review-queues";
import { TEAM_LIMITS as L, type PageQuery, type RunFilters, type Role, type InviteCreate, type KeyCreate, type NoteCreate } from "./protocol";
import { loadTeamConfig, validateTeamConfig, prepareTeamDirectory, loadBootstrapHash, normalizedAddress, loopbackAddress, type TeamConfig } from "./config";
import { TeamAuth, RateBuckets, rawHeader, readSessionSecret, checkCsrf, tokenHash, sessionResponse, setSessionCookie, fields, emailValue, hasControlCharacters } from "./auth";

const INGEST = "/api/team/ingest/v1/traces";
const PUBLIC_POSTS = new Set(["/api/team/setup", "/api/team/login", "/api/team/invites/accept"]);
const ERROR_FIELDS = new Set(["email", "password", "currentPassword", "newPassword", "name", "label", "text", "role", "rules", "referenceRunId", "candidateRunIds"]);
interface RequestState { requestId: string; signal: AbortSignal; session?: SessionContext; secret?: string; release?: () => void }

function pageQuery(req: Request, extras: string[] = []): PageQuery & Record<string, string | number | undefined> {
  const allowed = new Set(["limit", "cursor", ...extras]);
  const out: Record<string, string | number> = {};
  for (const [key, value] of new URL(req.originalUrl, "http://team.invalid").searchParams) {
    if (!allowed.has(key) || Object.hasOwn(out, key)) throw new TeamError("invalid_request", "Query fields are invalid");
    if (key === "limit") {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > L.PAGE_MAX) throw new TeamError("invalid_request", "Page limit must be between 1 and 100");
      out[key] = Number(value);
    } else if (key === "from" || key === "to") {
      if (!value || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > Number.MAX_SAFE_INTEGER) throw new TeamError("invalid_request", "Date filter is invalid");
      out[key] = Number(value);
    } else {
      const max = key === "cursor" ? L.CURSOR_BYTES : key === "filter" ? 8192 : L.FILTER_BYTES;
      if (Buffer.byteLength(value) > max || hasControlCharacters(value) || key !== "cursor" && key !== "filter" && Array.from(value).length > L.FILTER_CHARACTERS) throw new TeamError("invalid_request", "Query value exceeds its bounds");
      out[key] = value;
    }
  }
  if (out.from !== undefined && out.to !== undefined && Number(out.from) >= Number(out.to)) throw new TeamError("invalid_request", "Date range is invalid");
  if (out.status !== undefined && !["running", "completed", "failed"].includes(String(out.status))) throw new TeamError("invalid_request", "Run status is invalid");
  return out as PageQuery & Record<string, string | number | undefined>;
}

function validateIds(req: Request): void {
  for (const [name, id] of Object.entries(req.params)) {
    const valid = name === "runId" ? /^[a-f0-9]{32}$/.test(id) : name === "spanId" ? /^[a-f0-9]{16}$/.test(id) : /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
    if (!valid) throw new TeamError("invalid_request", "Resource identifier is invalid");
  }
}

function readBody(req: Request, limit: number): Promise<Buffer> {
  const length = rawHeader(req, "content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) throw new TeamError("too_large", "Request body is too large");
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => { req.off("data", onData); req.off("end", onEnd); req.off("error", onError); req.off("aborted", onAbort); };
    const fail = (error: TeamError) => { cleanup(); req.pause(); reject(error); };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) { fail(new TeamError("too_large", "Request body is too large")); return; }
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); if (length && size !== Number(length)) reject(new TeamError("invalid_request", "Request body is incomplete")); else resolve(Buffer.concat(chunks, size)); };
    const onError = () => fail(new TeamError("invalid_request", "Request body could not be read"));
    const onAbort = () => fail(new TeamError("invalid_request", "Request body is incomplete"));
    req.on("data", onData); req.once("end", onEnd); req.once("error", onError); req.once("aborted", onAbort);
  });
}

function parseJson(body: Buffer, rejectDuplicateKeys = false): unknown {
  try {
    const text = new TextDecoder("utf8", { fatal: true }).decode(body);
    let depth = 0, quoted = false, escaped = false;
    for (const character of text) {
      if (quoted) { if (escaped) escaped = false; else if (character === "\\") escaped = true; else if (character === '"') quoted = false; }
      else if (character === '"') quoted = true;
      else if (character === "{" || character === "[") { if (++depth > L.INGEST_DEPTH) throw new Error(); }
      else if (character === "}" || character === "]") depth--;
    }
    if (rejectDuplicateKeys && hasDuplicateJsonKeys(text)) throw new Error();
    return parseJsonEvidence(text);
  } catch { throw new TeamError("invalid_request", "JSON request body is invalid or exceeds nesting limits"); }
}

async function expandedBody(body: Buffer, encoding: string): Promise<Buffer> {
  if (encoding === "identity") return body;
  if (encoding !== "gzip") throw new TeamError("unsupported_media_type", "Unsupported request content encoding");
  return new Promise((resolve, reject) => gunzip(body, { maxOutputLength: L.INGEST_EXPANDED_BYTES }, (error, output) => {
    if (error) reject((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
      ? new TeamError("too_large", "Expanded request body is too large") : new TeamError("invalid_request", "Compressed request body is invalid"));
    else if (output.byteLength > L.INGEST_EXPANDED_BYTES) reject(new TeamError("too_large", "Expanded request body is too large"));
    else resolve(output);
  }));
}

export async function createTeamServer(input: TeamConfig = loadTeamConfig(), options: { uiDir?: string; comparisons?: ComparisonRuntimeOptions; refusedUploadMs?: number } = {}) {
  const config = validateTeamConfig(input);
  config.dataDir = prepareTeamDirectory(config.dataDir);
  const bootstrap = loadBootstrapHash(config);
  const dbPath = path.join(config.dataDir, "team.sqlite");
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new TeamError("invalid_request", "Team database files must be regular private files");
  }
  const store = new TeamStore(dbPath, { bootstrapHash: bootstrap.hash });
  await store.startComparisons(options.comparisons);
  if (process.platform !== "win32") for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  const checks = new TeamCheckService(store), auth = new TeamAuth(store);
  const app = express();
  app.disable("x-powered-by"); app.set("query parser", "simple"); app.set("trust proxy", false);
  const server = httpServer({ maxHeaderSize: L.HEADER_BYTES }, app);
  server.headersTimeout = L.REQUEST_TIMEOUT_MS; server.requestTimeout = L.REQUEST_TIMEOUT_MS;
  server.maxConnections = L.REQUEST_CONCURRENCY; server.keepAliveTimeout = 5000;
  server.on("upgrade", (_req, socket) => { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); });
  const states = new WeakMap<Request, RequestState>(), refused = new Set<Request["socket"]>();
  const socketRates = new RateBuckets(L.RATE_SOCKET_IDENTITIES), globalRates = new RateBuckets(1);
  const sessionRates = new RateBuckets(L.ACCOUNTS * L.USER_SESSIONS), keyRates = new RateBuckets(L.PROJECTS * L.PROJECT_KEYS);
  let active = 0;

  const send = (res: Response, body: unknown, status = 200, limit: number = L.API_BYTES) => {
    const json = JSON.stringify(body);
    if (Buffer.byteLength(json) > limit) throw new TeamError("too_large", "Response exceeds its size limit");
    res.status(status).type("application/json").send(json);
  };
  app.use((req, res, next) => {
    const requestId = randomUUID(), controller = new AbortController();
    states.set(req, { requestId, signal: controller.signal });
    res.setHeader("X-Request-ID", requestId); res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    try {
      const peer = normalizedAddress(req.socket.remoteAddress ?? "");
      if (config.trustedProxyIps.length ? !config.trustedProxyIps.includes(peer) : !loopbackAddress(peer)) throw new TeamError("forbidden", "Network peer is not allowed");
      const host = rawHeader(req, "host"), expected = new URL(config.publicOrigin);
      if (!host || /[\s/@?#\\]/.test(host) || new URL(`${expected.protocol}//${host}`).host !== expected.host) throw new TeamError("forbidden", "Request host is not allowed");
      const origin = rawHeader(req, "origin"), site = rawHeader(req, "sec-fetch-site");
      if (req.path.startsWith("/api/") && site !== undefined && site !== "same-origin" && site !== "none") throw new TeamError("forbidden", "Request origin is not allowed");
      const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      if (origin !== undefined && origin !== config.publicOrigin || write && req.path !== INGEST && origin === undefined) throw new TeamError("forbidden", "Request origin is not allowed");
      if (["GET", "HEAD", "DELETE"].includes(req.method) && (Number(rawHeader(req, "content-length") ?? 0) > 0 || rawHeader(req, "transfer-encoding") !== undefined)) throw new TeamError("invalid_request", "This endpoint does not accept a request body");
      if (active >= L.REQUEST_CONCURRENCY) throw new TeamError("busy", "Server request capacity reached", undefined, 1);
      active++;
      let released = false;
      const timer = setTimeout(() => { controller.abort(); req.destroy(); }, L.REQUEST_TIMEOUT_MS);
      timer.unref();
      const release = () => { if (!released) { released = true; active--; clearTimeout(timer); } };
      states.get(req)!.release = release;
      req.once("aborted", () => controller.abort());
      res.once("finish", release);
      res.once("close", () => { if (!res.writableEnded) controller.abort(); release(); });
      next();
    } catch (error) { next(error instanceof TeamError ? error : new TeamError("forbidden", "Request host is not allowed")); }
  });

  function authenticate(req: Request): { context: SessionContext; secret: string } {
    const state = states.get(req)!;
    if (state.session && state.secret) return { context: state.session, secret: state.secret };
    const secret = readSessionSecret(req, config), context = secret ? store.getSession(tokenHash(secret), state.requestId) : null;
    if (!secret || !context) throw new TeamError("unauthenticated", "Sign in to continue");
    sessionRates.take(context.session.id, L.REQUESTS_PER_SESSION, context.session.expiresAt);
    if (!["GET", "HEAD"].includes(req.method)) checkCsrf(req, secret);
    state.session = context; state.secret = secret;
    return { context, secret };
  }
  function scope(req: Request, role?: Role): ProjectContext { return store.projectScope(authenticate(req).context, req.params.projectId, role); }
  async function jsonBody(req: Request, limit: number = L.CONTROL_BYTES, rejectDuplicateKeys = false): Promise<unknown> {
    if (rawHeader(req, "content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || ![undefined, "identity"].includes(rawHeader(req, "content-encoding"))) throw new TeamError("unsupported_media_type", "This endpoint accepts uncompressed JSON only");
    return parseJson(await readBody(req, limit), rejectDuplicateKeys);
  }
  const wrap = (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve().then(() => {
      validateIds(req);
      const route = String(req.route.path);
      let allowed: string[] = [];
      if (req.method === "GET") {
        if (route === "/api/team/projects" || /\/(members|invites|keys|runs|notes|audit|checks)$/.test(route) || route.endsWith("/runs/:runId")) allowed = ["limit", "cursor"];
        if (route.endsWith("/runs")) allowed.push("q", "status", "model", "provider", "from", "to", "filter");
        if (route.endsWith("/search-hits")) allowed = ["q","status","model","provider","from","to","filter","limit","cursor"];
        if (route.endsWith("/search-suggestions")) allowed = ["field","prefix","limit"];
        if (route.endsWith("/metrics")) allowed = ["window"];
      }
      const seen = new Set<string>();
      for (const [key] of new URL(req.originalUrl, "http://team.invalid").searchParams) {
        if (!allowed.includes(key) || seen.has(key)) throw new TeamError("invalid_request", "Query fields are invalid");
        seen.add(key);
      }
      return fn(req, res);
    }).catch(next);
  };
  app.get("/api/team/session", wrap((req, res) => {
    pageQuery(req);
    const secret = readSessionSecret(req, config), context = secret ? store.getSession(tokenHash(secret), states.get(req)!.requestId) : null;
    if (secret && context) { sessionRates.take(context.session.id, L.REQUESTS_PER_SESSION, context.session.expiresAt); send(res, sessionResponse(context, secret)); }
    else { setSessionCookie(res, config, null); send(res, { authenticated: false, setupRequired: store.setupRequired(), user: null, session: null, csrfToken: null }); }
  }));
  for (const endpoint of PUBLIC_POSTS) app.post(endpoint, wrap(async (req, res) => {
    socketRates.take(normalizedAddress(req.socket.remoteAddress ?? ""), L.AUTH_PER_SOCKET); globalRates.take("auth", L.AUTH_GLOBAL);
    const body = await jsonBody(req), requestId = states.get(req)!.requestId;
    if (endpoint.endsWith("/accept")) {
      const result = await auth.accept(body, requestId); setSessionCookie(res, config, result.secret);
      send(res, { session: sessionResponse(result.context, result.secret), project: result.project }, 201);
    } else {
      const result = endpoint.endsWith("/setup") ? await auth.setup(body, requestId) : await auth.login(body, requestId);
      setSessionCookie(res, config, result.secret); send(res, sessionResponse(result.context, result.secret), endpoint.endsWith("/setup") ? 201 : 200);
    }
  }));
  app.post("/api/team/logout", wrap(async (req, res) => { const { context } = authenticate(req); fields(await jsonBody(req), []); store.logout(context); setSessionCookie(res, config, null); res.sendStatus(204); }));
  app.post("/api/team/password", wrap(async (req, res) => { const { context } = authenticate(req); const result = await auth.password(context, await jsonBody(req)); setSessionCookie(res, config, result.secret); send(res, sessionResponse(result.context, result.secret)); }));
  app.get("/api/team/sessions", wrap((req, res) => { send(res, { items: store.listSessions(authenticate(req).context) }); }));
  app.delete("/api/team/sessions/:sessionId", wrap((req, res) => { const { context } = authenticate(req); store.revokeSession(context, req.params.sessionId); if (context.session.id === req.params.sessionId) setSessionCookie(res, config, null); res.sendStatus(204); }));

  app.get("/api/team/projects", wrap((req, res) => send(res, store.listProjects(authenticate(req).context, pageQuery(req)))));
  app.post("/api/team/projects", wrap(async (req, res) => { const { context } = authenticate(req), body = fields(await jsonBody(req), ["name"]); send(res, store.createProject(context, { name: body.name as string }), 201); }));
  const p = "/api/team/projects/:projectId";
  app.get(p, wrap((req, res) => send(res, store.getProject(scope(req)))));
  const reviewRoute = (method: string, role: Role, query: string[], work: (req: Request, context: ProjectContext) => unknown, status = 200) =>
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        if (req.method !== method || req.path.endsWith("/") || req.path.includes("%") || req.originalUrl.includes("#") || req.originalUrl.includes("\\")
          || new URL(req.originalUrl, "http://team.invalid").pathname !== req.originalUrl.split("?")[0]) throw new TeamError("invalid_request", "Project review route is invalid");
        for (const [name, value] of Object.entries(req.params)) {
          const valid = name === "itemId" ? /^[a-f0-9]{64}$/.test(value) : name === "key" ? /^[A-Za-z0-9_-]{1,128}$/.test(value)
            : name === "version" ? /^[1-9][0-9]*$/.test(value) && Number(value) <= 20
            : /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
          if (!valid) throw new TeamError("invalid_request", "Project review identifier is invalid");
        }
        const context = scope(req, role), seen = new Set<string>();
        for (const [key] of new URL(req.originalUrl, "http://team.invalid").searchParams) {
          if (!query.includes(key) || seen.has(key)) throw new TeamError("invalid_request", "Project review query fields are invalid"); seen.add(key);
        }
        if (states.get(req)!.signal.aborted) throw new TeamError("conflict", "Project review request was interrupted");
        const result = await work(req, context);
        store.projectScope(context, context.projectId, role);
        if (states.get(req)!.signal.aborted) throw new TeamError("conflict", "Project review request was interrupted");
        if (status === 204) res.sendStatus(204); else send(res, result, status);
      })().catch(next);
    };
  const reviewBody = async (req: Request) => {
    if (!/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(rawHeader(req, "content-type") ?? "")
      || ![undefined, "identity"].includes(rawHeader(req, "content-encoding"))) throw new TeamError("unsupported_media_type", "Project review controls require uncompressed UTF-8 JSON");
    const body = await readBody(req, REVIEW_LIMITS.MAX_REQUEST_BYTES);
    const value = parseJson(body);
    if (hasDuplicateJsonKeys(body.toString("utf8"))) throw new TeamError("invalid_request", "Project review JSON contains duplicate fields");
    return value;
  };
  const reviewRevision = (value: unknown) => {
    if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) throw new TeamError("invalid_request", "Project review revision is invalid"); return parseVersion(Number(value));
  };
  const queues = `${p}/review-queues`, items = `${queues}/:queueId/items`, datasets = `${p}/review-datasets`;
  app.get(queues, reviewRoute("GET", "viewer", [], (_req, context) => store.listReviewQueues(context)));
  app.post(queues, reviewRoute("POST", "editor", [], async (req, context) => store.createReviewQueue(context, await reviewBody(req)), 201));
  app.delete(`${queues}/:queueId`, reviewRoute("DELETE", "admin", [], (req, context) => store.deleteReviewQueue(context, req.params.queueId), 204));
  app.get(items, reviewRoute("GET", "viewer", ["limit", "cursor"], (req, context) => store.listReviewItems(context, req.params.queueId, pageQuery(req))));
  app.post(items, reviewRoute("POST", "editor", [], async (req, context) => store.insertReviewItem(context, req.params.queueId, await reviewBody(req)), 201));
  app.get(`${queues}/:queueId/window`, reviewRoute("GET", "viewer", ["centerId"], (req, context) => {
    if (typeof req.query.centerId !== "string" || !/^[a-f0-9]{64}$/.test(req.query.centerId)) throw new TeamError("invalid_request", "Project review window identity is invalid");
    return store.reviewWindow(context, req.params.queueId, req.query.centerId);
  }));
  app.put(`${items}/:itemId`, reviewRoute("PUT", "editor", [], async (req, context) => store.mutateReviewItem(context, req.params.queueId, req.params.itemId, "save", await reviewBody(req))));
  for (const kind of ["approve", "reopen"] as const) app.post(`${items}/:itemId/${kind}`, reviewRoute("POST", "editor", [], async (req, context) => store.mutateReviewItem(context, req.params.queueId, req.params.itemId, kind, await reviewBody(req))));
  app.delete(`${items}/:itemId`, reviewRoute("DELETE", "admin", ["expectedRevision"], (req, context) => store.deleteReviewItem(context, req.params.queueId, req.params.itemId, reviewRevision(req.query.expectedRevision)), 204));
  app.post(`${queues}/:queueId/promotions`, reviewRoute("POST", "editor", [], async (req, context) => {
    const body = fields(await reviewBody(req), ["datasetId", "expectedDatasetVersion", "idempotencyKey", "items"]);
    return store.promoteReviewItems(context, {...body, queueId:req.params.queueId});
  }, 201));
  app.get(`${queues}/:queueId/promotions/:key`, reviewRoute("GET", "viewer", [], (req, context) => store.getReviewPromotion(context, req.params.queueId, req.params.key)));
  app.get(datasets, reviewRoute("GET", "viewer", [], (_req, context) => store.listReviewDatasets(context)));
  app.post(datasets, reviewRoute("POST", "editor", [], async (req, context) => store.createReviewDataset(context, await reviewBody(req)), 201));
  app.delete(`${datasets}/:datasetId`, reviewRoute("DELETE", "admin", [], (req, context) => store.deleteReviewDataset(context, req.params.datasetId), 204));
  app.get(`${datasets}/:datasetId/revisions/:version`, reviewRoute("GET", "viewer", [], (req, context) => store.getReviewDatasetRevision(context, req.params.datasetId, Number(req.params.version))));
  app.get(`${datasets}/:datasetId/revisions/:version/export`, reviewRoute("GET", "viewer", [], (req, context) => exportTeamReviewRevision(store.getReviewDatasetRevision(context, req.params.datasetId, Number(req.params.version)))));
  const evidence = `${p}/evidence`;
  const evidenceRoute = (method: string, query: string[], capability: EvidenceCapability, fn: (req: Request, context: ProjectContext, generation: number) => TeamEvidenceResponse | Promise<TeamEvidenceResponse>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        if (req.method !== method || req.path.endsWith("/") || req.originalUrl.includes("#") || req.originalUrl.includes("\\") || new URL(req.originalUrl, "http://team.invalid").pathname !== req.originalUrl.split("?")[0]) throw new TeamError("invalid_request", "Evidence route is invalid");
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.projectId)) throw new TeamError("invalid_request", "Project identifier is invalid");
        for (const [key, id] of Object.entries(req.params)) {
          if (key !== "projectId" && (typeof id !== "string" || id === "." || id === ".." || /[\\/?#]/.test(id))) throw new TeamError("invalid_request", "Evidence identifier is invalid");
          if (key !== "projectId") evidenceText(id, "evidence identifier");
        }
        const seen = new Set<string>();
        for (const [key] of new URL(req.originalUrl, "http://team.invalid").searchParams) {
          if (!query.includes(key) || seen.has(key)) throw new TeamError("invalid_request", "Evidence query fields are invalid");
          seen.add(key);
        }
        const context = scope(req);
        store.evidenceAccess(context, capability);
        if (states.get(req)!.signal.aborted) throw new TeamError("conflict", "Evidence request was interrupted");
        const generation = store.evidenceGeneration(context);
        const pending = fn(req, context, generation);
        const response = pending instanceof Promise ? await pending : pending;
        // This uses the original context and generation after the complete body/operation await.
        store.evidenceAccess(context, capability);
        store.assertEvidenceCurrent(context, response.generation);
        if (states.get(req)!.signal.aborted) throw new TeamError("conflict", "Evidence request was interrupted");
        res.status(response.status).set("Content-Type", response.contentType).send(Buffer.from(response.bytes));
      })().catch(next);
    };
  const evidenceQuery = (req: Request, name: string, required = true): string | undefined => {
    const value = new URL(req.originalUrl, "http://team.invalid").searchParams.get(name);
    if (value === null && !required) return undefined;
    return evidenceText(value, "evidence query", name === "anchor" || name === "attachment" ? 1024 : 128);
  };
  const evidenceRevision = (req: Request, required = false): number | undefined => {
    const value = evidenceQuery(req, "revision", required);
    if (value === undefined) return undefined;
    if (!/^[1-9][0-9]*$/.test(value)) throw new TeamError("invalid_request", "Evidence revision is invalid");
    return evidenceInteger(Number(value), "evidence revision", Number.MAX_SAFE_INTEGER, 1);
  };
  const evidenceAnchorQuery = (req: Request, field: "anchor" | "attachment"): unknown => {
    try { return strictEvidenceJson(evidenceQuery(req, field)!, readerLimits({ maxDepth: 4 })); }
    catch { throw new TeamError("invalid_request", "Evidence anchor query requires strict bounded JSON"); }
  };
  const evidenceJson = async (req: Request): Promise<unknown> => {
    if (rawHeader(req, "content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || ![undefined, "identity"].includes(rawHeader(req, "content-encoding"))) throw new TeamError("unsupported_media_type", "Evidence controls accept uncompressed JSON only");
    const bytes = await readBody(req, EVIDENCE_HEADER_BYTES);
    try { return strictEvidenceJson(new TextDecoder("utf8", { fatal: true }).decode(bytes), readerLimits({ maxDepth: 16 })); }
    catch { throw new TeamError("invalid_request", "Evidence controls require strict bounded UTF-8 JSON"); }
  };
  const readEvidence = (input: (req: Request) => TeamEvidenceRead) => (req: Request, context: ProjectContext) => store.readEvidence(context, input(req));
  const writeEvidence = (input: (req: Request, body: unknown) => TeamEvidenceWrite) => async (req: Request, context: ProjectContext, generation: number) => {
    const body = await evidenceJson(req);
    store.assertEvidenceCurrent(context, generation);
    store.evidenceAccess(context, input(req, body).kind === "inventory" ? "inventory_edit" : "import");
    return store.writeEvidence(context, input(req, body));
  };
  app.get(`${evidence}/capabilities`, evidenceRoute("GET", [], "normalized_read", readEvidence(() => ({ kind: "capabilities" }))));
  app.get(`${evidence}/inventories`, evidenceRoute("GET", ["anchor", "revision"], "normalized_read", readEvidence(req => ({ kind: "inventory", anchor: evidenceAnchorQuery(req, "anchor"), revision: evidenceRevision(req) }))));
  app.put(`${evidence}/inventories`, evidenceRoute("PUT", [], "inventory_edit", writeEvidence((_req, body) => ({ kind: "inventory", value: body }))));
  app.post(`${evidence}/imports`, evidenceRoute("POST", [], "import", (req, context) => {
    if (rawHeader(req, "content-type") !== EVIDENCE_IMPORT_CONTENT_TYPE || ![undefined, "identity"].includes(rawHeader(req, "content-encoding"))) throw new TeamError("unsupported_media_type", "Evidence imports require the identity binary transport");
    return store.receiveEvidence(context, req);
  }));
  app.get(`${evidence}/imports`, evidenceRoute("GET", ["operationKey"], "normalized_read", readEvidence(req => ({ kind: "operation", operationKey: evidenceQuery(req, "operationKey")! }))));
  app.get(`${evidence}/imports/:id`, evidenceRoute("GET", [], "normalized_read", readEvidence(req => ({ kind: "job", id: req.params.id }))));
  app.post(`${evidence}/imports/:id/cancel`, evidenceRoute("POST", [], "import", writeEvidence((req, body) => ({ kind: "cancel", id: req.params.id, value: body }))));
  app.get(`${evidence}/sets`, evidenceRoute("GET", ["attachment"], "normalized_read", readEvidence(req => ({ kind: "sets", attachment: evidenceAnchorQuery(req, "attachment") }))));
  app.get(`${evidence}/sets/:id`, evidenceRoute("GET", ["revision"], "normalized_read", readEvidence(req => ({ kind: "set", id: req.params.id, revision: evidenceRevision(req) }))));
  app.get(`${evidence}/sets/:id/export`, evidenceRoute("GET", ["revision", "format"], "normalized_read", readEvidence(req => {
    const format = evidenceQuery(req, "format")!;
    if (format !== "json" && format !== "junit" && format !== "text") throw new TeamError("invalid_request", "Evidence export format is invalid");
    return { kind: "export", id: req.params.id, revision: evidenceRevision(req, true)!, format };
  })));
  app.get(`${evidence}/sets/:id/raw/:sourceId`, evidenceRoute("GET", ["revision"], "raw_export", readEvidence(req => ({ kind: "raw", id: req.params.id, sourceId: req.params.sourceId, revision: evidenceRevision(req, true)! }))));
  app.post(`${evidence}/sets/:id/reparse`, evidenceRoute("POST", [], "import", writeEvidence((req, body) => ({ kind: "reparse", id: req.params.id, value: body }))));
  for (const target of ["raw", "normalized"] as const) app.delete(`${evidence}/sets/:id/retention/${target}`, evidenceRoute("DELETE", ["revision"], "delete", (req, context) => store.writeEvidence(context, { kind: "retention", id: req.params.id, revision: evidenceRevision(req, true)!, target: target === "raw" ? "raw_removed" : "normalized_removed" })));
  app.delete(`${evidence}/all`, evidenceRoute("DELETE", [], "delete", (_req, context) => store.writeEvidence(context, { kind: "clear" })));

  const prompts = `${p}/prompts`;
  const comparisonPath = `${prompts}/comparisons`;
  const comparisonRoute = (method: string, query: string[], capability: PromptCapability,
    work: (req: Request, context: ProjectContext, fence: ComparisonFence) => TeamComparisonResponse | Promise<TeamComparisonResponse>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        const canonical = `/api/team/projects/${req.params.projectId}/prompts/comparisons${req.params.id ? `/${req.params.id}${req.path.endsWith("/cancel") ? "/cancel" : req.path.endsWith("/export") ? "/export" : ""}` : req.path.endsWith("/capabilities") ? "/capabilities" : req.path.endsWith("/clear") ? "/clear" : ""}`;
        if (req.method !== method || req.originalUrl.split("?")[0] !== canonical || req.originalUrl.includes("#") || req.originalUrl.includes("\\")) throw new TeamError("invalid_request", "Comparison route is invalid");
        promptId(req.params.projectId); if (req.params.id !== undefined) promptId(req.params.id);
        const seen = new Set<string>();
        for (const [key] of new URL(req.originalUrl, "http://team.invalid").searchParams) { if (!query.includes(key) || seen.has(key)) throw new TeamError("invalid_request", "Comparison query fields are invalid"); seen.add(key); }
        const context = scope(req), fence = store.comparisonGeneration(context, capability);
        if (states.get(req)!.signal.aborted) throw new TeamError("conflict", "Comparison request was interrupted");
        const response = await work(req, context, fence), current = store.comparisonGeneration(context, capability), expected = response.fence;
        if (current.comparisonGeneration !== expected.comparisonGeneration || current.promptGeneration !== expected.promptGeneration || current.evidenceGeneration !== expected.evidenceGeneration
          || current.owner.birth !== expected.owner.birth || current.owner.generation !== expected.owner.generation || states.get(req)!.signal.aborted) throw new TeamError("conflict", "Comparison authority changed. Retry with current access.");
        send(res, response.value, response.status, COMPARISON_LIMITS.responseBytes);
      })().catch(next);
    };
  const comparisonBody = async (req: Request): Promise<unknown> => {
    const contentType = rawHeader(req, "content-type"), encoding = rawHeader(req, "content-encoding");
    if (!contentType || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType) || encoding !== undefined && encoding !== "identity") throw new TeamError("unsupported_media_type", "Comparisons require identity UTF-8 JSON");
    try { return strictEvidenceJson(new TextDecoder("utf-8", { fatal: true }).decode(await readBody(req, COMPARISON_LIMITS.requestBytes)), readerLimits({ maxDepth: 8 })); }
    catch (error) { if (error instanceof TeamError) throw error; throw new TeamError("invalid_request", "Comparison JSON is invalid"); }
  };
  const comparisonRead = (input: (req: Request) => TeamComparisonRead) => (req: Request, context: ProjectContext, fence: ComparisonFence) => store.readComparison(context, input(req), fence);
  const comparisonWrite = (input: (req: Request, body: unknown) => TeamComparisonWrite) => async (req: Request, context: ProjectContext, fence: ComparisonFence) => store.writeComparison(context, input(req, await comparisonBody(req)), fence);
  app.get(`${comparisonPath}/capabilities`, comparisonRoute("GET", [], "read", comparisonRead(() => ({ kind: "capabilities" }))));
  app.get(comparisonPath, comparisonRoute("GET", ["cursor"], "read", comparisonRead(req => ({ kind: "list", cursor: req.query.cursor }))));
  app.post(comparisonPath, comparisonRoute("POST", [], "edit", comparisonWrite((_req, value) => ({ kind: "submit", value }))));
  app.post(`${comparisonPath}/clear`, comparisonRoute("POST", [], "delete", comparisonWrite((_req, value) => ({ kind: "clear", value }))));
  app.get(`${comparisonPath}/:id/export`, comparisonRoute("GET", [], "read", comparisonRead(req => ({ kind: "export", id: req.params.id }))));
  app.get(`${comparisonPath}/:id`, comparisonRoute("GET", [], "read", comparisonRead(req => ({ kind: "get", id: req.params.id }))));
  app.post(`${comparisonPath}/:id/cancel`, comparisonRoute("POST", [], "edit", comparisonWrite((req, value) => ({ kind: "cancel", id: req.params.id, value }))));
  const promptRoute = (method: string, query: string[], capability: PromptCapability, work: (req: Request, context: ProjectContext, generation: PromptFence) => TeamPromptResponse | Promise<TeamPromptResponse>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        if (req.method !== method || req.path.endsWith("/") || req.path.includes("%") || req.originalUrl.includes("#") || req.originalUrl.includes("\\") || new URL(req.originalUrl, "http://team.invalid").pathname !== req.originalUrl.split("?")[0]) throw new TeamError("invalid_request", "Prompt route is invalid");
        promptId(req.params.projectId);
        if (req.params.id !== undefined) promptId(req.params.id);
        const seen = new Set<string>();
        for (const [key] of new URL(req.originalUrl, "http://team.invalid").searchParams) {
          if (!query.includes(key) || seen.has(key)) throw new TeamError("invalid_request", "Prompt query fields are invalid");
          seen.add(key);
        }
        const context = scope(req), generation = store.promptGeneration(context, capability);
        if (states.get(req)!.signal.aborted) throw new TeamError("conflict", "Prompt request was interrupted");
        const response = await work(req, context, generation);
        const current = store.promptGeneration(context, capability);
        if (current.promptGeneration !== response.generation || current.evidenceGeneration !== response.evidenceGeneration || states.get(req)!.signal.aborted) throw new TeamError("conflict", "Prompt authority changed. Retry with current access.");
        send(res, response.value, response.status, PROMPT_LIMITS.responseBytes);
      })().catch(next);
    };
  const promptNumber = (value: unknown) => {
    if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) throw new TeamError("invalid_request", "Prompt revision is invalid");
    return promptInteger(Number(value), PROMPT_LIMITS.revisionsPerPrompt);
  };
  const promptBody = async (req: Request): Promise<unknown> => {
    if (rawHeader(req, "content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || ![undefined, "identity"].includes(rawHeader(req, "content-encoding"))) throw new TeamError("unsupported_media_type", "Prompt controls accept uncompressed JSON only");
    const bytes = await readBody(req, PROMPT_LIMITS.requestBytes);
    try { return strictEvidenceJson(new TextDecoder("utf8", { fatal: true }).decode(bytes), readerLimits({ maxDepth: 4 })); }
    catch { throw new TeamError("invalid_request", "Prompt controls require strict bounded UTF-8 JSON"); }
  };
  const promptRead = (input: (req: Request) => TeamPromptRead) => (req: Request, context: ProjectContext, generation: PromptFence) => store.readPrompt(context, input(req), generation);
  const promptWrite = (input: (req: Request, body: unknown) => TeamPromptWrite) => async (req: Request, context: ProjectContext, generation: PromptFence) => store.writePrompt(context, input(req, await promptBody(req)), generation);
  app.get(`${prompts}/capabilities`, promptRoute("GET", [], "read", promptRead(() => ({ kind: "capabilities" }))));
  app.get(prompts, promptRoute("GET", ["cursor"], "read", promptRead(req => ({ kind: "list", cursor: req.query.cursor }))));
  app.post(prompts, promptRoute("POST", [], "edit", promptWrite((_req, body) => ({ kind: "create", value: body }))));
  app.post(`${prompts}/clear`, promptRoute("POST", [], "delete", promptWrite((_req, body) => ({ kind: "clear", value: body }))));
  app.get(`${prompts}/:id/history`, promptRoute("GET", [], "read", promptRead(req => ({ kind: "history", id: req.params.id }))));
  app.get(`${prompts}/:id/revisions/:revision`, promptRoute("GET", [], "read", promptRead(req => ({ kind: "revision", id: req.params.id, revision: promptNumber(req.params.revision) }))));
  app.get(`${prompts}/:id/revisions/:revision/export`, promptRoute("GET", [], "read", promptRead(req => ({ kind: "export", id: req.params.id, revision: promptNumber(req.params.revision) }))));
  app.post(`${prompts}/:id/revisions/:revision/compile`, promptRoute("POST", [], "read", promptWrite((req, body) => ({ kind: "compile", id: req.params.id, revision: promptNumber(req.params.revision), variables: promptObject(body, ["variables"]).variables }))));
  app.post(`${prompts}/:id/revisions`, promptRoute("POST", [], "edit", promptWrite((req, body) => ({ kind: "append", id: req.params.id, value: body }))));
  app.delete(`${prompts}/:id`, promptRoute("DELETE", ["expectedRevision"], "delete", (req, context, generation) => store.writePrompt(context, { kind: "delete", id: req.params.id, expectedRevision: promptNumber(req.query.expectedRevision) }, generation)));
  app.get(`${p}/members`, wrap((req, res) => send(res, store.listMembers(scope(req, "admin"), pageQuery(req)))));
  app.patch(`${p}/members/:userId`, wrap(async (req, res) => { const ctx = scope(req, "admin"), body = fields(await jsonBody(req), ["role"]); send(res, store.changeMemberRole(ctx, req.params.userId, body.role as Role)); }));
  app.delete(`${p}/members/:userId`, wrap((req, res) => { store.removeMember(scope(req, "admin"), req.params.userId); res.sendStatus(204); }));
  app.get(`${p}/invites`, wrap((req, res) => send(res, store.listInvites(scope(req, "admin"), pageQuery(req)))));
  app.post(`${p}/invites`, wrap(async (req, res) => { const ctx = scope(req, "admin"), body = fields(await jsonBody(req), ["email", "role", "expiresInHours"]); send(res, store.createInvite(ctx, { ...body, email: emailValue(body.email) } as InviteCreate), 201); }));
  app.delete(`${p}/invites/:inviteId`, wrap((req, res) => { store.revokeInvite(scope(req, "admin"), req.params.inviteId); res.sendStatus(204); }));
  app.get(`${p}/keys`, wrap((req, res) => send(res, store.listKeys(scope(req, "admin"), pageQuery(req)))));
  app.post(`${p}/keys`, wrap(async (req, res) => { const ctx = scope(req, "admin"), body = fields(await jsonBody(req), ["label", "expiresInDays"]); send(res, store.createKey(ctx, body as unknown as KeyCreate), 201); }));
  app.delete(`${p}/keys/:keyId`, wrap((req, res) => { store.revokeKey(scope(req, "admin"), req.params.keyId); res.sendStatus(204); }));
  app.get(`${p}/runs`, wrap(async (req, res) => { const ctx = scope(req), result = await store.searchRuns(ctx, pageQuery(req, ["q", "status", "model", "provider", "from", "to", "filter"]) as PageQuery & RunFilters, states.get(req)!.signal); store.projectScope(authenticate(req).context, req.params.projectId); send(res, result, 200, L.SEARCH_BYTES); }));
  app.get(`${p}/search-hits`, wrap(async(req,res)=>{const result=await store.searchSpanHits(scope(req),pageQuery(req,["q","status","model","provider","from","to","filter"]) as PageQuery & RunFilters,states.get(req)!.signal);store.projectScope(authenticate(req).context,req.params.projectId);send(res,result,200,120_000);}));
  app.get(`${p}/search-suggestions`, wrap(async(req,res)=>{const result=await store.searchSuggestions(scope(req),pageQuery(req,["field","prefix"]) as {field?:string;prefix?:string;limit?:number},states.get(req)!.signal);store.projectScope(authenticate(req).context,req.params.projectId);send(res,result,200,16_000);}));
  app.get(`${p}/runs/:runId`, wrap((req, res) => send(res, store.getRun(scope(req), req.params.runId, pageQuery(req)))));
  app.delete(`${p}/runs/:runId`, wrap(async (req, res) => {
    const context = scope(req, "admin"); await store.invalidateEvidenceRun(context, req.params.runId);
    store.deleteRun(context, req.params.runId); res.sendStatus(204);
  }));
  app.get(`${p}/runs/:runId/spans/:spanId`, wrap((req, res) => send(res, store.getSpan(scope(req), req.params.runId, req.params.spanId))));
  app.get(`${p}/runs/:runId/notes`, wrap((req, res) => send(res, store.listNotes(scope(req), req.params.runId, pageQuery(req)))));
  app.post(`${p}/runs/:runId/notes`, wrap(async (req, res) => { const ctx = scope(req, "editor"), body = fields(await jsonBody(req), ["spanId", "kind", "text"]); send(res, store.createNote(ctx, req.params.runId, body as unknown as NoteCreate), 201); }));
  app.delete(`${p}/runs/:runId/notes/:noteId`, wrap((req, res) => { store.deleteNote(scope(req, "editor"), req.params.runId, req.params.noteId); res.sendStatus(204); }));
  app.get(`${p}/metrics`, wrap((req, res) => { const query = pageQuery(req, ["window"]); if (query.limit !== undefined || query.cursor !== undefined || query.window !== undefined && !["1h", "24h", "7d", "30d"].includes(String(query.window))) throw new TeamError("invalid_request", "Metrics window is invalid"); send(res, store.metrics(scope(req), query.window as "1h" | "24h" | "7d" | "30d" | undefined)); }));
  app.post(`${p}/pricing/analytics`, wrap(async (req, res) => {
    const context = scope(req);
    const body = await jsonBody(req, ANALYTICS_LIMITS.requestBytes, true);
    send(res, store.pricingAnalytics(context, body));
  }));
  app.get(`${p}/audit`, wrap((req, res) => send(res, store.listAudit(scope(req, "admin"), pageQuery(req)))));
  app.get(`${p}/checks`, wrap((req, res) => send(res, checks.list(scope(req), pageQuery(req)))));
  app.post(`${p}/checks`, wrap(async (req, res) => { const ctx = scope(req, "editor"); send(res, await checks.create(ctx, await jsonBody(req, L.CHECK_REQUEST_BYTES, true), states.get(req)!.signal), 201, L.CHECK_BYTES); }));
  app.get(`${p}/checks/:checkId`, wrap((req, res) => send(res, checks.get(scope(req), req.params.checkId), 200, L.CHECK_BYTES)));
  app.get(`${p}/checks/:checkId/report`, wrap((req, res) => { const report = checks.report(scope(req), req.params.checkId); res.setHeader("Content-Disposition", `attachment; filename="runphantom-check-${req.params.checkId}.json"`); send(res, report, 200, L.CHECK_BYTES); }));

  app.post(INGEST, wrap(async (req, res) => {
    const header = rawHeader(req, "authorization");
    const match = header && /^Bearer (rp_team_ingest_[A-Za-z0-9_-]{43})$/.exec(header);
    if (!match) throw new TeamError("unauthenticated", "A valid project ingestion key is required");
    const ctx = store.getIngestContext(tokenHash(match[1]), states.get(req)!.requestId);
    if (!ctx) throw new TeamError("unauthenticated", "A valid project ingestion key is required");
    keyRates.take(ctx.keyId, L.INGEST_PER_KEY);
    const contentType = rawHeader(req, "content-type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json" && contentType !== "application/x-protobuf") throw new TeamError("unsupported_media_type", "Unsupported telemetry content type");
    const body = await expandedBody(await readBody(req, L.INGEST_WIRE_BYTES), rawHeader(req, "content-encoding") ?? "identity");
    const batch = normalizeTeamIngest(body, contentType === "application/json" ? "json" : "protobuf", match[1]);
    if (states.get(req)!.signal.aborted) return;
    store.ingest(ctx, batch);
    if (contentType === "application/json") send(res, {});
    else res.status(200).type("application/x-protobuf").send(Buffer.alloc(0));
  }));

  const uiDir = options.uiDir ?? await resolveBuiltAppDir();
  app.get("/", (_req, res) => res.redirect(302, "/team"));
  app.use("/assets", express.static(path.join(uiDir, "assets"), { dotfiles: "deny", fallthrough: false }));
  app.use("/fonts", express.static(path.join(uiDir, "fonts"), { dotfiles: "deny", fallthrough: false }));
  app.get(["/favicon.ico", "/favicon.svg"], (req, res, next) => res.sendFile(path.join(uiDir, req.path), error => { if (error) next(new TeamError("not_found", "Resource not found")); }));
  app.get(["/team", "/team/*"], (_req, res, next) => res.sendFile(path.join(uiDir, "index.html"), error => { if (error) next(new TeamError("not_found", "Build the team UI before opening this page")); }));
  app.use((_req, _res, next) => next(new TeamError("not_found", "Resource not found")));
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent || res.destroyed) return;
    const safe = error instanceof TeamError ? error : error instanceof EvidenceError || error instanceof PromptRegistryError || error instanceof EvaluationError
      ? new TeamError(error.status === 403 ? "forbidden" : error.status === 404 ? "not_found" : error.status === 409 ? "conflict" : error.status === 413 ? "too_large" : "invalid_request", error.message)
      : new TeamError("internal_error", "Request failed");
    if (safe.retryAfter !== undefined) res.setHeader("Retry-After", String(Math.min(3600, Math.max(1, Math.ceil(safe.retryAfter)))));
    if (safe.status === 401) {
      try {
        const secret = readSessionSecret(req, config);
        if (secret && !store.getSession(tokenHash(secret))) setSessionCookie(res, config, null);
      } catch { /* An ambiguous credential is rejected without changing another session. */ }
    }
    const body = { error: { code: safe.code, message: Buffer.byteLength(safe.message) <= 512 ? safe.message : "Request failed", requestId: states.get(req)?.requestId ?? randomUUID(), ...(safe.field && ERROR_FIELDS.has(safe.field) ? { field: safe.field } : {}) } };
    if (req.complete) { send(res, body, safe.status); return; }
    // Closing with upload bytes still unread resets the connection, and the client loses this answer. Bun 1.4.5 closes as
    // soon as a "Connection: close" response ends, so the whole answer is written now and the response ends once the rest of
    // the upload was discarded, or the socket is destroyed REQUEST_TIMEOUT_MS after the answer.
    const json = Buffer.from(JSON.stringify(body)), socket = req.socket, end = () => { res.end(); };
    const limit = setTimeout(() => socket.destroy(), options.refusedUploadMs ?? L.REQUEST_TIMEOUT_MS);
    limit.unref(); refused.add(socket); socket.once("close", () => { clearTimeout(limit); refused.delete(socket); });
    states.get(req)?.release?.();
    req.once("end", end); req.once("aborted", end);
    res.status(safe.status).type("application/json").set({ Connection: "close", "Content-Length": String(json.byteLength) });
    if (req.method !== "HEAD") res.write(json);
    if (req.method === "HEAD" || req.aborted || req.destroyed) end(); else req.resume();
  });
  let closeTask: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closeTask ??= (async () => {
      checks.close();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); for (const socket of refused) socket.destroy(); });
      await store.shutdownEvidence();
      await store.shutdownComparisons();
      socketRates.clear(); globalRates.clear(); sessionRates.clear(); keyRates.clear(); store.close();
    })();
    return closeTask;
  };
  return { app, server, store, config, bootstrapFile: bootstrap.file, close };
}
