import { canonicalJson } from "./validation-primitives";
import type { DatasetCase } from "./protocol";

export const CHANGE_FIELDS = ["name", "input", "expectedAnswer", "tags", "rules", "source", "key"] as const;
export type ChangeField = typeof CHANGE_FIELDS[number];
export interface CaseChange { before: DatasetCase; after: DatasetCase; fields: ChangeField[] }
export interface RevisionChanges { added: DatasetCase[]; removed: DatasetCase[]; changed: CaseChange[]; unchanged: number; reordered: boolean }

const VALUES: Readonly<Record<ChangeField, (item: DatasetCase) => unknown>> = {
  name: item => item.name, input: item => item.input, expectedAnswer: item => item.expectedAnswer ?? "", tags: item => [...item.tags].sort(),
  rules: item => item.rules, source: item => [item.sourceRunId, item.sourceSpanId], key: item => item.key ?? null,
};
/** Cases are matched by ID, so a new name is a change and not one removed and one added case. */
export function revisionChanges(before: readonly DatasetCase[], after: readonly DatasetCase[]): RevisionChanges {
  const old = new Map(before.map(item => [item.id, item])), next = new Set(after.map(item => item.id));
  const changed: CaseChange[] = [], added: DatasetCase[] = [];
  let unchanged = 0;
  for (const item of after) {
    const prior = old.get(item.id);
    if (!prior) { added.push(item); continue; }
    const fields = CHANGE_FIELDS.filter(field => canonicalJson(VALUES[field](prior)) !== canonicalJson(VALUES[field](item)));
    if (fields.length) changed.push({ before: prior, after: item, fields }); else unchanged++;
  }
  const kept = before.filter(item => next.has(item.id)), stayed = after.filter(item => old.has(item.id));
  return { added, removed: before.filter(item => !next.has(item.id)), changed, unchanged, reordered: kept.some((item, index) => item.id !== stayed[index].id) };
}
export const isSame = ({ added, removed, changed, reordered }: RevisionChanges): boolean => !added.length && !removed.length && !changed.length && !reordered;

/**
 * The next revision after bringing cases back. Without `caseIds` it is the older revision as a whole. A key stays with the
 * case that has it now, because a repository file refers to it.
 */
export function restoredCases(older: readonly DatasetCase[], latest: readonly DatasetCase[], caseIds?: readonly string[]): DatasetCase[] {
  const current = new Map(latest.map(item => [item.id, item])), wanted = caseIds && new Set(caseIds), back = older.filter(item => !wanted || wanted.has(item.id));
  const byId = new Map(back.map(item => [item.id, item]));
  const cases = wanted ? [...latest.map(item => byId.get(item.id) ?? item), ...back.filter(item => !current.has(item.id))] : back;
  const taken = new Set(cases.flatMap(item => current.get(item.id)?.key ?? []));
  return cases.map(({ key: old, ...item }) => {
    const own = current.get(item.id)?.key, key = own ?? (old !== undefined && !taken.has(old) ? old : undefined);
    if (key !== undefined) taken.add(key);
    return { ...item, ...(key === undefined ? {} : { key }) };
  });
}
