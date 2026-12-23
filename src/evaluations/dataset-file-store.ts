import { eq } from "drizzle-orm";
import { getDrizzleDb } from "../db";
import { evaluation_datasets as datasets } from "../db/schema";
import { exportDatasetFile, parseDatasetFile, type SavedDataset } from "./dataset-file";
import { adoptKeys, parseAdoptKeysRequest, parseSyncRequest, planSync, syncResult } from "./dataset-sync";
import { caseReaders } from "./case-readers";
import type { DatasetFileV2, DatasetRevision, SyncResult } from "./protocol";
import type { EvaluationService } from "./service";
import { datasetSettings, getRevision } from "./store";
import { EvaluationError } from "./validation";

function saved(datasetId: string, version?: number): SavedDataset {
  const revision = getRevision(datasetId, version);
  return { datasetId, version: revision.version, name: revision.datasetName, cases: revision.cases, ...datasetSettings(datasetId) };
}
/** Everything is read and written as one change, so two people or pipelines cannot mix their edits. */
function atomically<T>(work: () => T): T { return getDrizzleDb().transaction(work, { behavior: "immediate" }); }

export function exportFile(datasetId: string, version?: number): DatasetFileV2 { return exportDatasetFile(saved(datasetId, version), caseReaders); }
/** Null when nobody has prepared this dataset for a file yet. That is a normal state, so a page that only asks gets an answer and no error. */
export function exportFileIfPrepared(datasetId: string, version?: number): DatasetFileV2 | null {
  const dataset = saved(datasetId, version);
  return dataset.key === null || dataset.cases.some(item => item.key === undefined) ? null : exportDatasetFile(dataset, caseReaders);
}
export function importFile(service: EvaluationService, body: unknown): DatasetRevision {
  return service.createFromFile(parseDatasetFile(body, caseReaders));
}

/** Compares a file with the dataset that has its key. It writes only when the request says so. */
export function syncFile(service: EvaluationService, body: unknown): SyncResult {
  const { dataset: file, apply, expectedVersion } = parseSyncRequest(body, caseReaders);
  return atomically(() => {
    const row = getDrizzleDb().select({ id: datasets.id }).from(datasets).where(eq(datasets.dataset_key, file.key)).get();
    const current = row ? saved(row.id) : null, plan = planSync(current, file, expectedVersion);
    if (!apply) return syncResult(plan, null);
    if (!current) return syncResult(plan, service.createFromFile(file));
    const { version } = plan.needsRevision ? service.updateDataset(current.datasetId, { expectedVersion: current.version, cases: plan.cases }) : current;
    if (plan.gateChanged) getDrizzleDb().update(datasets).set({ gate: file.gate ? JSON.stringify(file.gate) : null }).where(eq(datasets.id, current.datasetId)).run();
    if (plan.nameChanged) getDrizzleDb().update(datasets).set({ name: file.name }).where(eq(datasets.id, current.datasetId)).run();
    return syncResult(plan, { datasetId: current.datasetId, version });
  });
}

export function adoptDatasetKeys(service: EvaluationService, datasetId: string, body: unknown): DatasetRevision {
  const request = parseAdoptKeysRequest(body);
  return atomically(() => {
    const cases = adoptKeys(saved(datasetId), request), db = getDrizzleDb();
    if (db.select({ id: datasets.id }).from(datasets).where(eq(datasets.dataset_key, request.key)).get()) throw new EvaluationError("Another dataset already uses this key", 409);
    db.update(datasets).set({ dataset_key: request.key }).where(eq(datasets.id, datasetId)).run();
    return service.updateDataset(datasetId, { expectedVersion: request.expectedVersion, cases });
  });
}
