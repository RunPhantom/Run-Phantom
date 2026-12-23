import { copyCaseExtras } from "../../../../src/evaluations/case-extras";
import { EVALUATION_LIMITS as L, type DatasetCase, type DatasetCaseDraft, type DatasetRevision } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { ApiError } from "../../api/request";

/** The whole saved case, so that writing a revision never loses a field of a case nobody touched. */
export function savedDraft(item: DatasetCase): DatasetCaseDraft {
  return { id: item.id, name: item.name, ...(item.input === null ? {} : { input: item.input }), ...(item.sourceRunId ? { sourceRunId: item.sourceRunId } : {}), ...(item.sourceSpanId ? { sourceSpanId: item.sourceSpanId } : {}),
    tags: item.tags, rules: item.rules, ...copyCaseExtras(item) };
}
const same = (a: DatasetCase, b: DatasetCase) => JSON.stringify(savedDraft(a)) === JSON.stringify(savedDraft(b));

/** Someone else changed or deleted this case after it was opened. Nothing was saved. */
export class CaseConflict extends Error {
  constructor(readonly latest: DatasetRevision, readonly deleted: boolean) {
    super(deleted ? `This case was deleted in revision ${latest.version}. Your changes are not saved.` : `This case was changed elsewhere and is now in revision ${latest.version}. Your changes are not saved.`);
  }
}
const changedMeanwhile = (error: unknown) => error instanceof ApiError && error.status === 409 && /changed|reload/i.test(error.message)
  ? new Error("The dataset was saved elsewhere at the same moment. Your case is still here. Save again.") : error;
async function write(revision: DatasetRevision, cases: DatasetCaseDraft[]): Promise<DatasetRevision> {
  try { return await evaluationsApi.saveRevision(revision.datasetId, revision.version, cases); }
  catch (error) { throw changedMeanwhile(error); }
}

/** Reads the dataset again first. A new case never collides with what someone else saved, so it simply joins it. */
export async function saveNewCase(datasetId: string, draft: DatasetCaseDraft): Promise<{ revision: DatasetRevision; caseId: string }> {
  const latest = await evaluationsApi.revision(datasetId), known = new Set(latest.cases.map(item => item.id));
  if (latest.cases.length >= L.MAX_CASES) throw new Error(`${latest.datasetName} already has ${L.MAX_CASES} cases, the maximum. Choose another dataset.`);
  const revision = await write(latest, [...latest.cases.map(savedDraft), draft]);
  return { revision, caseId: revision.cases.find(item => !known.has(item.id))!.id };
}

/** Changes one case and leaves the others as they are in the latest revision, not as they were when this one was opened. */
export async function saveExistingCase(datasetId: string, opened: DatasetCase, draft: DatasetCaseDraft, overwrite: boolean): Promise<{ revision: DatasetRevision; caseId: string }> {
  const latest = await evaluationsApi.revision(datasetId), current = latest.cases.find(item => item.id === opened.id);
  if (!overwrite && (!current || !same(current, opened))) throw new CaseConflict(latest, !current);
  const next = { ...draft, id: opened.id };
  if (!current && latest.cases.length >= L.MAX_CASES) throw new Error(`This dataset now has ${L.MAX_CASES} cases, the maximum. Remove one to add this case back.`);
  const revision = await write(latest, current ? latest.cases.map(item => item.id === opened.id ? next : savedDraft(item)) : [...latest.cases.map(savedDraft), next]);
  return { revision, caseId: opened.id };
}

const STORAGE_KEY = "runphantom:case-datasets", MAX_REMEMBERED = 50;
/** A digest, because an agent's name is captured data and must not outlive a clear in the browser. */
function digest(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(36);
}
function remembered(): Array<[string, string]> {
  try { const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((item): item is [string, string] => Array.isArray(item) && item.length === 2 && item.every(part => typeof part === "string")) : []; }
  catch { return []; }
}
export const datasetForAgent = (agent: string): string | undefined => remembered().find(([key]) => key === digest(agent))?.[1];
export function rememberDataset(agent: string, datasetId: string): void {
  const key = digest(agent);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([[key, datasetId], ...remembered().filter(([other]) => other !== key)].slice(0, MAX_REMEMBERED))); } catch { /* Storage can be off. The newest dataset is then offered. */ }
}
