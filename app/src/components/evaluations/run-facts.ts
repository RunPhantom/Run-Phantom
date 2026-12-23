import type { Snapshot } from "../../../../src/evaluations/protocol";
import { evidenceLoss } from "../../../../src/evaluations/checks/tool-evidence";
import { findJson, readJson } from "../../../../src/evaluations/checks/json-in-text";
import { isSensitiveKey } from "../../../../src/verification/redaction";

export interface FieldValue { path: string; value: unknown }
const MAX_FIELDS = 60, MAX_DEPTH = 4;

/** Every value that a path can name, in the order it was captured. Lists show their first entries only. */
export function fieldsOf(value: unknown): FieldValue[] {
  const found: FieldValue[] = [];
  const visit = (item: unknown, path: string, depth: number) => {
    if (found.length >= MAX_FIELDS) return;
    if (typeof item !== "object" || item === null || depth === MAX_DEPTH) { if (path) found.push({ path, value: item }); return; }
    const entries = Array.isArray(item) ? item.slice(0, 3).map((entry, index): [string, unknown] => [String(index), entry]) : Object.entries(item);
    if (!entries.length && path) found.push({ path, value: item });
    for (const [key, entry] of entries) if (key.trim() && !key.includes(".") && !isSensitiveKey(key)) visit(entry, path ? `${path}.${key}` : key, depth + 1);
  };
  visit(value, "", 0);
  return found;
}
/** The object or list of a response. `inText` is set when it stands in a code block or between words. */
export function responseJson({ output }: Snapshot): { value: object; inText: boolean } | null {
  if (!output.complete || output.value === null) return null;
  const json = findJson(output.value);
  return json.found === "value" && typeof json.value === "object" && json.value !== null ? { value: json.value, inText: readJson(output.value).found !== "value" } : null;
}

/** Names and paths to offer in a form, so nobody has to remember how a tool or a field is spelled. */
export interface RunFacts { tools: string[]; responseFields: string[]; /** The response has JSON only inside other text. */ jsonInText: boolean; inputs: Record<string, string[]>; results: Record<string, string[]>; reported: string[]; snapshot: Snapshot | null; expectedAnswer?: string }
export function runFacts(...snapshots: ReadonlyArray<Snapshot | null | undefined>): RunFacts {
  const runs = snapshots.filter(item => !!item), facts: RunFacts = { tools: [], responseFields: [], jsonInText: false, inputs: {}, results: {}, reported: [], snapshot: runs[0] ?? null };
  const add = (list: string[], items: readonly string[]) => { for (const item of items) if (!list.includes(item)) list.push(item); };
  for (const run of runs) {
    const tools = run.tools.filter(tool => tool.name !== "Unavailable");
    add(facts.tools, tools.map(tool => tool.name));
    const json = responseJson(run);
    facts.jsonInText ||= json?.inText === true;
    add(facts.responseFields, fieldsOf(json?.value).map(field => field.path));
    add(facts.reported, (run.reportedChecks?.items ?? []).map(item => item.name));
    for (const tool of tools) for (const [target, evidence] of [[facts.inputs, tool.arguments], [facts.results, tool.result]] as const) {
      if (evidence && evidenceLoss(evidence) === null) add(target[tool.name] ??= [], fieldsOf(evidence.value).map(field => field.path));
    }
  }
  return facts;
}
