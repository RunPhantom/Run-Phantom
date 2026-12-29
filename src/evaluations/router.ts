import { listWithBatches } from "./case-history";
import express, { type Request, type Response, type NextFunction } from "express";
import type { EvaluationService } from "./service";
import { fields, object, parseId, parseVersion, EvaluationError } from "./validation";
import { changedRuns } from "./late-steps";
import type { ExperimentDetail, ExperimentPass } from "./protocol";
import { getDrizzleDb } from "../db";
import { loadSnapshot, listResponseSpans } from "./loader";
import { previewCandidates, snapshotTag } from "./candidates";
import { approvedFor, reportWithFile, resolveBaseline } from "./baselines";
import { EvaluationRefusal } from "./refusal";
import * as store from "./store";
import { redactText } from "../verification/serialization";
import { evaluationReportJUnit } from "./report";
import { DATASET_FILE_FORMAT } from "./dataset-file";
import { exportFile, exportFileIfPrepared, importFile } from "./dataset-file-store";
import { releaseReport } from "./release-report";
import { analyzeTrials, parseTrialSelection } from "./trials";
import { analyzeScoreDistribution, parseDistributionRequest } from "./distributions";
import { previewMonitor } from "./monitor";
import { createEvidenceRouter } from "./evidence-router";
import type { EvidenceImportService } from "./evidence-import";
import type { EvidenceOwner } from "./evidence-inventory";
import { createFindingRouter } from "./finding-router";
import { createCompletionRouter } from "../claims/router";
import { loadScenarioTurns } from "./scenario-capture";
import { isLoopbackRemoteAddress } from "../local-access";

function version(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) throw new EvaluationError("version must be a positive integer");
  return parseVersion(Number(value));
}
export function createEvaluationRouter(service: EvaluationService, evidence?: { service: EvidenceImportService; owner: EvidenceOwner }, extensions?: { mount(router: express.Router): void }): express.Router {
  const router = express.Router();
  if (evidence) router.use("/evidence", createEvidenceRouter(evidence.service, evidence.owner));
  if (evidence?.owner.scope.kind === "local") {
    router.use("/findings", createFindingRouter(evidence.owner));
    router.use("/claims", createCompletionRouter(evidence.owner));
  }
  const route = (handler: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve().then(() => handler(req, res)).catch(next);
  };
  router.get("/datasets", route((_req, res) => res.json(store.listDatasets())));
  router.post("/datasets", route((req, res) => res.status(201).json(service.createDataset(req.body))));
  router.post("/datasets/import", route((req, res) => {
    if ((req.body as { format?: unknown } | null)?.format === DATASET_FILE_FORMAT) { res.status(201).json(importFile(service, req.body)); return; }
    res.status(201).json(service.importDataset(req.body));
  }));
  const candidates = route((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const selected = version(req.query.version);
    if (!selected) throw new EvaluationError("Candidate matching requires a dataset version");
    res.json(previewCandidates(parseId(req.params.id), selected, req.method === "POST" ? req.body ?? null : undefined,
      req.query.baseline === undefined ? undefined : parseId(req.query.baseline)));
  });
  router.get("/datasets/:id/candidates", candidates);
  router.post("/datasets/:id/candidates", candidates);
  router.get("/datasets/:id/export", route((req, res) => {
    if (req.query.format === "v2") { res.json((req.query.ifPrepared === "1" ? exportFileIfPrepared : exportFile)(parseId(req.params.id), version(req.query.version))); return; }
    res.json(service.exportDataset(parseId(req.params.id), version(req.query.version)));
  }));
  router.get("/datasets/:id", route((req, res) => res.json(store.getRevision(parseId(req.params.id), version(req.query.version)))));
  router.put("/datasets/:id", route((req, res) => res.status(201).json(service.updateDataset(parseId(req.params.id), req.body))));
  router.post("/datasets/:id/restore", route((req, res) => res.status(201).json(service.restoreRevision(parseId(req.params.id), req.body))));
  router.delete("/datasets/:id", route((req, res) => { store.deleteDataset(parseId(req.params.id)); res.status(204).end(); }));
  router.get("/runs/:id/snapshot", route((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const snapshot = loadSnapshot(parseId(req.params.id), req.query.outputSpanId === undefined ? undefined : parseId(req.query.outputSpanId));
    res.json({ ...snapshot, snapshotTag: snapshotTag(snapshot) });
  }));
  router.get("/runs/:id/response-spans", route((req, res) => res.json(listResponseSpans(parseId(req.params.id)))));
  router.get("/experiments", route((_req, res) => res.json(listWithBatches())));
  router.get("/runs/:id/scenario-turns", route((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!evidence || !isLoopbackRemoteAddress(req.socket.remoteAddress)) throw new EvaluationError("A local workspace is required.", 403);
    if (Object.keys(req.query).length) throw new EvaluationError("Scenario captures do not accept query parameters.");
    res.json(loadScenarioTurns(evidence.owner, parseId(req.params.id)));
  }));
  router.get("/judge-spend", route((_req, res) => res.json(store.judgeSpendTotals())));
  router.post("/monitor", route((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(previewMonitor(req.body));
  }));
  router.post("/analyses/repeated-trials", route((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(analyzeTrials(parseTrialSelection(req.body), store.readExperimentSelection));
  }));
  router.post("/analyses/score-distributions", route((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(analyzeScoreDistribution(parseDistributionRequest(req.body), store.readDistributionSelection));
  }));
  router.post("/experiments", route((req, res) => res.status(202).json(service.start(req.body))));
  router.post("/compare-summaries", route((req, res) => res.json(service.compareSummaries(req.body, (baseline, candidate) => baseline === "approved" ? approvedFor(candidate) : baseline))));
  router.get("/compare", route((req, res) => {
    const candidate = parseId(req.query.candidate);
    res.json(service.compare(resolveBaseline(req.query.baseline, candidate), candidate));
  }));
  router.get("/experiments/:id", route((req, res) => {
    const experiment = service.getExperiment(parseId(req.params.id)), changed = changedRuns(getDrizzleDb().$client, experiment);
    res.json({ ...experiment, ...(changed.length ? { changedRuns: changed } : {}) } satisfies ExperimentDetail);
  }));
  router.get("/experiments/:id/passes", route((req, res) => {
    const experiment = service.getExperiment(parseId(req.params.id));
    res.json((experiment.batch ? store.batchPasses(experiment.batch.id) : [experiment]).map(({ id, status }): ExperimentPass => ({ id, status })));
  }));
  router.get("/experiments/:id/report", route((req, res) => {
    const format = req.query.format ?? "json";
    if (format !== "json" && format !== "junit" && format !== "markdown") throw new EvaluationError("format must be json, junit or markdown");
    const id = parseId(req.params.id);
    const baseline = req.query.baseline === undefined ? undefined : resolveBaseline(req.query.baseline, id);
    if (req.query.include !== undefined && (req.query.include !== "metrics" || format !== "json" || !baseline)) {
      throw new EvaluationError("include=metrics requires a baseline and JSON format");
    }
    const changed = changedRuns(getDrizzleDb().$client, service.getExperiment(id));
    const report = { ...service.report(id, baseline, format === "markdown" || req.query.include === "metrics", req.query.baseline === "approved"), ...(changed.length ? { changedRuns: changed } : {}) };
    res.setHeader("Cache-Control", "no-store");
    if (format === "junit") res.type("application/xml").send(evaluationReportJUnit(report));
    else if (format === "markdown") res.type("text/markdown").send(releaseReport(report).markdown);
    else res.json(report);
  }));
  router.post("/experiments/:id/report", route((req, res) => {
    const id = parseId(req.params.id), body = object(req.body, "report request"); fields(body, ["baselineFile"], "report request");
    const report = reportWithFile(service, id, body.baselineFile), changed = changedRuns(getDrizzleDb().$client, service.getExperiment(id));
    res.setHeader("Cache-Control", "no-store");
    res.json({ ...report, ...(changed.length ? { changedRuns: changed } : {}) });
  }));
  router.post("/experiments/:id/cancel", route((req, res) => res.json(service.cancel(parseId(req.params.id)))));
  router.get("/experiments/:id/reviews", route((req, res) => res.json(store.listReviews(parseId(req.params.id)))));
  router.post("/experiments/:id/reviews", route((req, res) => res.status(201).json(service.addReview(parseId(req.params.id), req.body))));
  extensions?.mount(router);
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const expected = error instanceof EvaluationError;
    res.status(expected ? error.status : 500).json({ error: expected ? redactText(error.message) : "Evaluation request failed",
      ...(error instanceof EvaluationRefusal ? { code: error.code, ...(error.cases.length ? { cases: error.cases.map(name => redactText(name)) } : {}), ...(error.calls === undefined ? {} : { calls: error.calls }) } : {}) });
  });
  return router;
}
