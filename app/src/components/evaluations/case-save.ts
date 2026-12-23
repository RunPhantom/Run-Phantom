import { copyCaseExtras } from "../../../../src/evaluations/case-extras";
import { EVALUATION_LIMITS as L, type Dataset, type DatasetCase, type DatasetCaseDraft, type DatasetRevision } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { ApiError } from "../../api/request";
import { runDisplayName } from "../../utils/helpers";
import type { Run } from "../../utils/types";

/** The whole saved case, so that writing a revision never loses a field of a case nobody touched. */
export function savedDraft(item: DatasetCase): DatasetCaseDraft {
  return { id: item.id, name: item.name, ...(item.input === null ? {} : { input: item.input }), ...(item.sourceRunId ? { sourceRunId: item.sourceRunId } : {}), ...(item.sourceSpanId ? { sourceSpanId: item.sourceSpanId } : {}),
    tags: item.tags, rules: item.rules, ...copyCaseExtras(item) };
}
const same = (a: DatasetCase, b: DatasetCase) => JSON.stringify(savedDraft(a)) === JSON.stringify(savedDraft(b));

/** Whether the saved case already is what the draft asks for. True after a save whose answer was lost on the way back. */
function isSaved(item: DatasetCase, draft: DatasetCaseDraft): boolean {
  const facts = (entry: DatasetCaseDraft) => JSON.stringify([entry.name, entry.sourceRunId ?? "", entry.sourceSpanId ?? "", entry.tags ?? [], entry.rules, entry.expectedAnswer ?? ""]);
  return facts(savedDraft(item)) === facts(draft) && (draft.input === undefined || draft.input === item.input);
}

/** Someone else changed or deleted this case after it was opened. Nothing was saved. */
export class CaseConflict extends Error {
  constructor(readonly latest: DatasetRevision, readonly deleted: boolean) {
    super(deleted ? `This case was deleted in revision ${latest.version}. Your changes are not saved.` : `This case was changed elsewhere and is now in revision ${latest.version}. Your changes are not saved.`);
  }
}
/** The write may or may not have been applied. */
class NoAnswer extends Error {}
const changedMeanwhile = (error: unknown) => error instanceof ApiError && error.status === 409 && /changed|reload/i.test(error.message)
  ? new Error("The dataset was saved elsewhere at the same moment. Your case is still here. Save again.")
  : error instanceof ApiError ? error : new NoAnswer("Run Phantom did not answer, so the case may or may not be saved. It is still here. Save it again as it is: it will not be added twice.");
async function write(revision: DatasetRevision, cases: DatasetCaseDraft[]): Promise<DatasetRevision> {
  try { return await evaluationsApi.saveRevision(revision.datasetId, revision.version, cases); }
  catch (error) { throw changedMeanwhile(error); }
}

/** Creates a dataset, or finds the empty one that an earlier try created without an answer. */
export async function createDatasetOnce(name: string, unanswered: { current: ReadonlySet<string> | null }): Promise<string> {
  const datasets = await evaluationsApi.datasets(), before = unanswered.current;
  const earlier = before && datasets.find(item => !before.has(item.id) && item.name === name && !item.caseCount);
  if (earlier) return earlier.id;
  if (!before) unanswered.current = new Set(datasets.map(item => item.id));
  try {
    const { datasetId } = await evaluationsApi.createDataset(name);
    unanswered.current = null;
    return datasetId;
  } catch (error) {
    if (error instanceof ApiError) { unanswered.current = null; throw error; }
    throw new NoAnswer("Run Phantom did not answer, so the dataset may or may not exist. Your case is still here. Save again: the dataset will not be made twice.");
  }
}

/** The cases a dataset had before a save that got no answer, so the next try can tell whether that save worked. */
export type Unanswered = Map<string, ReadonlySet<string>>;
/** Reads the dataset again first. A new case never collides with what someone else saved, so it simply joins it. */
export async function saveNewCase(datasetId: string, draft: DatasetCaseDraft, unanswered: Unanswered = new Map()): Promise<{ revision: DatasetRevision; caseId: string }> {
  const latest = await evaluationsApi.revision(datasetId), known = new Set(latest.cases.map(item => item.id)), before = unanswered.get(datasetId);
  const earlier = before && latest.cases.find(item => !before.has(item.id) && isSaved(item, draft));
  if (earlier) return { revision: latest, caseId: earlier.id };
  if (latest.cases.length >= L.MAX_CASES) throw new Error(`${latest.datasetName} already has ${L.MAX_CASES} cases, the maximum. Choose another dataset.`);
  if (!before) unanswered.set(datasetId, known);
  let revision: DatasetRevision;
  try { revision = await write(latest, [...latest.cases.map(savedDraft), draft]); }
  catch (error) {
    if (!(error instanceof NoAnswer)) unanswered.delete(datasetId);
    throw error;
  }
  return { revision, caseId: revision.cases.find(item => !known.has(item.id))!.id };
}

/** Changes one case and leaves the others as they are in the latest revision, not as they were when this one was opened. */
export async function saveExistingCase(datasetId: string, opened: DatasetCase, draft: DatasetCaseDraft, overwrite: boolean): Promise<{ revision: DatasetRevision; caseId: string }> {
  const latest = await evaluationsApi.revision(datasetId), current = latest.cases.find(item => item.id === opened.id);
  if (current && isSaved(current, draft)) return { revision: latest, caseId: opened.id };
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
/** The dataset to fill in for a run. One that another agent's cases go to is left out, because its cases are sent to a single agent. `agents` are the agents that are known. */
export function datasetToOffer(agent: string, datasets: readonly Pick<Dataset, "id" | "name">[], agents: readonly string[] = []): string | undefined {
  if (!agent) return datasets[0]?.id;
  const namesOf = (name: string) => [`${name} cases`, name].map(item => item.toLowerCase());
  const own = datasetForAgent(agent), names = namesOf(agent), used = new Set(remembered().map(([, id]) => id)), others = new Set(agents.flatMap(namesOf));
  return (datasets.find(item => item.id === own) ?? datasets.find(item => names.includes(item.name.toLowerCase())) ?? datasets.find(item => !used.has(item.id) && !others.has(item.name.toLowerCase())))?.id;
}
/** The agent of a run and not its title, because an exporter may give every run a title of its own. */
export const agentOf = (run: Run): string => run.agent?.trim() || runDisplayName(run);
export function rememberDataset(agent: string, datasetId: string): void {
  const key = digest(agent);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([[key, datasetId], ...remembered().filter(([other]) => other !== key)].slice(0, MAX_REMEMBERED))); } catch { /* Storage can be off. The name of the dataset then decides, or its age. */ }
}
