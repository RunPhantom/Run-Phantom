import type { AdoptKeysRequest, DatasetCase, DatasetCaseDraft, DatasetFileV2, GatePolicy, SyncRequest, SyncResult } from "./protocol";
import { EvaluationError, fields, object } from "./validation-primitives";
import { canonicalCase, canonicalGate, isStableKey, KEY_RULE, keyMaker, parseDatasetFile, requireSavedKey, savedFileCase, type CaseReaders, type FileCase, type SavedDataset } from "./dataset-file";

const CASE_FIELDS = ["name", "input", "expectedAnswer", "tags", "rules"] as const;
export type CaseField = typeof CASE_FIELDS[number];
export interface SyncedCase { key: string; name: string }
export interface ChangedCase extends SyncedCase { caseId: string; savedName: string; fields: CaseField[] }
export interface SyncPlan {
  datasetId: string | null; fromVersion: number | null;
  added: SyncedCase[]; changed: ChangedCase[]; removed: Array<SyncedCase & { caseId: string }>; unchanged: number;
  gateChanged: boolean;
  nameChanged: boolean;
  gate: { from: GatePolicy | null; to: GatePolicy | null }; name: { from: string; to: string };
  /** False when saving would only repeat the current revision. A gate change alone needs none. */
  needsRevision: boolean;
  /** The whole next revision, in file order, for the same path as a browser save. */
  cases: DatasetCaseDraft[];
}
function conflict(message: string): never { throw new EvaluationError(message, 409); }
function parseExpectedVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new EvaluationError("expectedVersion must be a positive integer");
  return value;
}

export function parseSyncRequest(value: unknown, readers: CaseReaders): SyncRequest {
  const body = object(value, "Sync request");
  fields(body, ["dataset", "apply", "expectedVersion"], "Sync request");
  const chosen = (field: string) => Object.prototype.hasOwnProperty.call(body, field);
  if (chosen("apply") && body.apply !== true) throw new EvaluationError("apply must be true when it is sent");
  return { dataset: parseDatasetFile(body.dataset, readers), ...(chosen("apply") ? { apply: true } : {}),
    ...(chosen("expectedVersion") ? { expectedVersion: parseExpectedVersion(body.expectedVersion) } : {}) };
}
export function parseAdoptKeysRequest(value: unknown): AdoptKeysRequest {
  const body = object(value, "Key request");
  fields(body, ["key", "expectedVersion"], "Key request");
  if (!isStableKey(body.key)) throw new EvaluationError(`Dataset key ${KEY_RULE}`);
  return { key: body.key, expectedVersion: parseExpectedVersion(body.expectedVersion) };
}

const source = ({ sourceRunId, sourceSpanId }: DatasetCase) => ({ ...(sourceRunId === null ? {} : { sourceRunId }), ...(sourceSpanId === null ? {} : { sourceSpanId }) });
/** Built from the saved values, not the file's, so an untouched case keeps its exact bytes and its history shows no change. */
function untouched(item: DatasetCase, key: string): DatasetCaseDraft {
  const { name, input, expectedAnswer } = savedFileCase(item, key);
  return { id: item.id, key, name, ...(input === undefined ? {} : { input }), ...(expectedAnswer === undefined ? {} : { expectedAnswer }), ...source(item), tags: item.tags, rules: item.rules };
}
function updated(item: DatasetCase, next: FileCase): DatasetCaseDraft {
  const { key, name, input, expectedAnswer, tags, rules } = next;
  return { id: item.id, key, name, ...(input === undefined ? {} : { input }),
    // An update that omits the answer keeps the old one. Only an empty string clears it.
    ...(expectedAnswer !== undefined ? { expectedAnswer } : item.expectedAnswer ? { expectedAnswer: "" } : {}),
    // With its source attached, a draft without an input gets the old input back.
    ...(input === undefined && item.input !== null ? {} : source(item)), tags: tags ?? [], rules };
}

/** Cases match by key alone. A case never matches by name or input, because then a renamed key would hide what was removed. */
export function planSync(saved: SavedDataset | null, file: DatasetFileV2, expectedVersion?: number): SyncPlan {
  if (expectedVersion !== undefined && saved?.version !== expectedVersion) conflict("Dataset changed. Compare the file with the latest revision again");
  if (saved && saved.key === null) conflict("This dataset has no stable keys. Prepare it for a repository file first");
  if (saved && saved.key !== file.key) conflict("This file has a different key from the dataset");
  const remaining = new Map<string, DatasetCase>();
  for (const item of saved?.cases ?? []) {
    const key = requireSavedKey(item);
    if (remaining.has(key)) conflict("Two saved cases have the same key");
    remaining.set(key, item);
  }
  const added: SyncedCase[] = [], changed: ChangedCase[] = [];
  let unchanged = 0;
  const cases = file.cases.map((item): DatasetCaseDraft => {
    const { key, name } = item, prior = remaining.get(key);
    if (!prior) { added.push({ key, name }); return { ...item, tags: item.tags ?? [] }; }
    remaining.delete(key);
    const before = canonicalCase(savedFileCase(prior, key)), after = canonicalCase(item);
    const different = CASE_FIELDS.filter(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
    if (!different.length) { unchanged++; return untouched(prior, key); }
    changed.push({ key, name, caseId: prior.id, savedName: prior.name, fields: different });
    return updated(prior, item);
  });
  const removed = [...remaining].map(([key, item]) => ({ key, name: item.name, caseId: item.id }));
  const [from, to] = [saved?.gate, file.gate].map(gate => gate ? canonicalGate(gate) : null);
  return { datasetId: saved?.datasetId ?? null, fromVersion: saved?.version ?? null, added, changed, removed, unchanged,
    gateChanged: JSON.stringify(from) !== JSON.stringify(to), gate: { from, to },
    nameChanged: saved !== null && saved.name !== file.name, name: { from: saved?.name ?? file.name, to: file.name },
    needsRevision: !saved || added.length + changed.length + removed.length > 0, cases };
}
/** `written` is null for a preview, which must not name a version that does not exist. Cases are listed by key. */
export function syncResult(plan: SyncPlan, written: { datasetId: string; version: number } | null): SyncResult {
  const keys = (items: readonly SyncedCase[]) => items.map(item => item.key);
  return { datasetId: written?.datasetId ?? plan.datasetId, fromVersion: plan.fromVersion, toVersion: written?.version ?? null, applied: written !== null,
    added: keys(plan.added), changed: keys(plan.changed), removed: keys(plan.removed), unchanged: plan.unchanged, gateChanged: plan.gateChanged,
    ...(plan.gateChanged ? { gate: plan.gate } : {}), ...(plan.nameChanged ? { name: plan.name } : {}) };
}

/** Every case of the next revision, with nothing changed but its key. */
export function adoptKeys(saved: SavedDataset, { expectedVersion }: AdoptKeysRequest): DatasetCaseDraft[] {
  if (saved.key !== null) conflict("This dataset already has stable keys");
  if (saved.version !== expectedVersion) conflict("Dataset changed. Reload the latest revision before adding keys");
  const newKey = keyMaker(saved.cases.flatMap(item => item.key ?? []));
  return saved.cases.map(item => untouched(item, item.key ?? newKey(item.name)));
}
