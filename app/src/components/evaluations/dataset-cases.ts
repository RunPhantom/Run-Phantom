import type { DatasetCase, DatasetRevision, Rule } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { plural } from "../../utils/helpers";
import { savedDraft } from "./case-save";
import { expandRule } from "./check-text";

type Group = "tool" | "response" | "limit" | "judge" | "own";
function groupOf(rule: Rule): Group {
  const full = expandRule(rule);
  if (full.kind === "rubric") return "judge";
  if (full.kind === "reported") return "own";
  if (full.kind === "budget" || full.kind === "errors" || full.kind === "limit") return "limit";
  if (full.kind === "tools" || full.kind === "toolCount" || full.kind === "calls" || full.kind === "toolInput") return "tool";
  return "from" in full && "tool" in full.from ? "tool" : "response";
}
/** "3 checks: 2 tool, 1 response": what a case looks at, without listing every check. */
export function checksSummary(rules: readonly Rule[]): string {
  const counts = new Map<Group, number>();
  for (const rule of rules) counts.set(groupOf(rule), (counts.get(groupOf(rule)) ?? 0) + 1);
  const name = (group: Group) => group === "own" ? "from your code" : group;
  return `${plural(rules.length, "check")}: ${[...counts].map(([group, count]) => counts.size === 1 ? name(group) : `${count} ${name(group)}`).join(", ")}`;
}
export const firstLine = (input: string | null): string => input === null ? "No input" : input.trim().split(/\r?\n/)[0] || "Empty input";

export function filterCases(cases: readonly DatasetCase[], query: string, tag: string): DatasetCase[] {
  const wanted = query.trim().toLowerCase();
  return cases.filter(item => (!tag || item.tags.includes(tag)) && (!wanted || [item.name, item.input ?? "", ...item.tags].some(text => text.toLowerCase().includes(wanted))));
}

export type BulkEdit = { kind: "delete" } | { kind: "addTag" | "removeTag"; tag: string };
export function applyBulkEdit(cases: readonly DatasetCase[], ids: ReadonlySet<string>, edit: BulkEdit): DatasetCase[] {
  if (edit.kind === "delete") return cases.filter(item => !ids.has(item.id));
  return cases.map(item => !ids.has(item.id) ? item : { ...item, tags: edit.kind === "removeTag" ? item.tags.filter(tag => tag !== edit.tag) : item.tags.includes(edit.tag) ? item.tags : [...item.tags, edit.tag] });
}
/** One revision for the whole selection. It starts from the latest one, so a case that someone else just saved stays. */
export async function saveBulkEdit(datasetId: string, ids: ReadonlySet<string>, edit: BulkEdit): Promise<DatasetRevision> {
  const latest = await evaluationsApi.revision(datasetId), next = applyBulkEdit(latest.cases, ids, edit);
  const crowded = next.filter(item => item.tags.length > 8);
  if (crowded.length) throw new Error(`${plural(crowded.length, "case")} already ${crowded.length === 1 ? "has" : "have"} 8 tags, the maximum.`);
  return evaluationsApi.saveRevision(datasetId, latest.version, next.map(savedDraft));
}

/** Reads tags separated by commas. A saved tag may hold a comma itself, and stays whole while its text is untouched. */
export function splitTags(text: string, saved: readonly string[]): string[] {
  const whole = saved.filter(tag => tag.includes(",")).sort((a, b) => b.length - a.length), tags: string[] = [];
  let rest = text;
  while (rest) {
    rest = rest.trimStart();
    const known = whole.find(tag => rest.startsWith(tag) && /^\s*(?:,|$)/.test(rest.slice(tag.length)));
    const comma = rest.indexOf(",", known?.length ?? 0), end = comma < 0 ? rest.length : comma;
    tags.push(rest.slice(0, end).trim());
    rest = rest.slice(end + 1);
  }
  return tags.filter(Boolean);
}
