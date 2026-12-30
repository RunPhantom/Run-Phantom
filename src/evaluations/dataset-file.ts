import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, type DatasetCase, type DatasetFileV2, type GatePolicy, type Rule } from "./protocol";
import { array, boundedText, EvaluationError, fields, isStableKey, KEY_RULE, object } from "./validation-primitives";
import { gatePolicyProblem, MAX_MUST_PASS_TAGS } from "./gate";

export { isStableKey, KEY_RULE } from "./validation-primitives";
export const DATASET_FILE_FORMAT = "runphantom-evaluations/v2";
export type FileCase = DatasetFileV2["cases"][number];
export interface CaseReaders {
  parseRule(value: unknown): Rule;
  /** True when a saved case would hold exactly this text. Text the store withholds would make a file differ from its dataset on every sync. */
  keepsText(text: string): boolean;
}
export interface SavedDataset {
  datasetId: string; version: number; key: string | null; name: string; gate: GatePolicy | null; cases: readonly DatasetCase[];
}

const encoder = new TextEncoder();
const isPresent = (value: Record<string, unknown>, field: string) => Object.prototype.hasOwnProperty.call(value, field);
function error(message: string, status = 400): never { throw new EvaluationError(message, status); }

/** Makes distinct keys from names. It remembers the last suffix, because an import can hold thousands of rows with one name. */
export function keyMaker(used: Iterable<string>): (name: string) => string {
  const taken = new Set(used), attempts = new Map<string, number>();
  return name => {
    const words = (name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "") || "case").slice(0, 64);
    for (let attempt = attempts.get(words) ?? 1; ; attempt++) {
      const suffix = attempt === 1 ? "" : `-${attempt}`;
      const key = words.slice(0, 64 - suffix.length).replace(/-$/, "") + suffix;
      if (taken.has(key)) continue;
      taken.add(key); attempts.set(words, attempt + 1);
      return key;
    }
  };
}
export const newStableKey = (name: string, used: Iterable<string>): string => keyMaker(used)(name);

function keptText(value: unknown, label: string, max: number, readers: CaseReaders, empty = false): string {
  const text = boundedText(value, label, max, empty);
  if (encoder.encode(text).byteLength > L.MAX_TEXT_BYTES) error(`${label} must be at most 16 KiB`);
  if (!readers.keepsText(text)) error(`${label} contains credentials or unavailable data`);
  return text;
}
export function parseGatePolicy(value: unknown): GatePolicy {
  const gate = object(value, "gate");
  fields(gate, ["minPassRate", "mustPassTags"], "gate");
  if (typeof gate.minPassRate !== "number") return error("gate minPassRate must be a number between 0 and 1");
  const policy = { minPassRate: gate.minPassRate, mustPassTags: array(gate.mustPassTags, "gate mustPassTags", MAX_MUST_PASS_TAGS).map(tag => boundedText(tag, "must-pass tag", 64)) };
  const problem = gatePolicyProblem(policy);
  return problem === null ? policy : error(`gate: ${problem}`);
}
export function parseFileCase(value: unknown, readers: CaseReaders): FileCase {
  const item = object(value, "case");
  fields(item, ["key", "name", "input", "expectedAnswer", "tags", "rules"], "case");
  if (!isStableKey(item.key)) return error(`key ${KEY_RULE}`);
  const name = keptText(item.name, "name", L.MAX_NAME, readers);
  const input = isPresent(item, "input") ? keptText(item.input, "input", L.MAX_TEXT_BYTES, readers, true) : undefined;
  // An empty answer is how an update clears one, so in a file it means there is none.
  const expectedAnswer = isPresent(item, "expectedAnswer") && item.expectedAnswer !== ""
    ? keptText(item.expectedAnswer, "expected answer", L.MAX_EXPECTED, readers) : undefined;
  const tags = isPresent(item, "tags") ? array(item.tags, "tags", L.MAX_TAGS).map(tag => keptText(tag, "tag", 64, readers)) : undefined;
  const rules = array(item.rules, "checks", L.MAX_RULES, 1).map((raw, index) => {
    let rule: Rule;
    try { rule = readers.parseRule(raw); }
    catch (cause) { if (cause instanceof EvaluationError) return error(`check ${index + 1}: ${cause.message}`, cause.status); throw cause; }
    if (rule.kind === "rubric" && rule.evidence?.expectedAnswer && expectedAnswer === undefined) error(`check ${index + 1}: this rubric needs an expected answer on the case`);
    return rule;
  });
  return { key: item.key, name, ...(input === undefined ? {} : { input }), ...(expectedAnswer === undefined ? {} : { expectedAnswer }), ...(tags === undefined ? {} : { tags }), rules };
}
export function parseDatasetFile(value: unknown, readers: CaseReaders): DatasetFileV2 {
  const file = object(value, "Dataset file");
  if (file.format === "runphantom-evaluations/v1") error(`This is a v1 file, which has no stable keys. Change the format to ${DATASET_FILE_FORMAT} and add a "key" to the dataset and to every case, for example "key": "refund-twice"`);
  if (file.format !== DATASET_FILE_FORMAT) error(`Dataset file format must be ${DATASET_FILE_FORMAT}`);
  fields(file, ["format", "key", "name", "gate", "cases"], "Dataset file");
  if (!isStableKey(file.key)) return error(`Dataset key ${KEY_RULE}`);
  const name = keptText(file.name, "Dataset name", L.MAX_NAME, readers);
  const gate = isPresent(file, "gate") ? parseGatePolicy(file.gate) : undefined;
  const seen = new Map<string, number>();
  const cases = array(file.cases, "Dataset cases", L.MAX_CASES, 1).map((raw, index) => {
    const key = typeof raw === "object" && raw !== null ? Object.getOwnPropertyDescriptor(raw, "key")?.value as unknown : undefined;
    const label = `Case ${index + 1}${isStableKey(key) ? ` (${key})` : ""}`;
    let item: FileCase;
    try { item = parseFileCase(raw, readers); }
    catch (cause) { if (cause instanceof EvaluationError) return error(`${label}: ${cause.message}`, cause.status); throw cause; }
    const first = seen.get(item.key);
    if (first !== undefined) error(`Case ${index + 1} repeats the key of case ${first}`);
    seen.set(item.key, index + 1);
    return item;
  });
  return { format: DATASET_FILE_FORMAT, key: file.key, name, ...(gate === undefined ? {} : { gate }), cases };
}

/** Finishes a sentence that starts with the file or the line. */
export function jsonProblem(cause: unknown): string {
  if (cause instanceof DuplicateJsonKeyError) return "repeats a field name, so one value would be lost";
  if (cause instanceof LossyJsonNumberError) return "has a number too long to keep exactly";
  return "is not valid JSON";
}
function assertFileSize(text: string): void {
  if (text.length > L.MAX_REQUEST || encoder.encode(text).byteLength > L.MAX_REQUEST) error("The dataset file is over 2 MiB. Use fewer or smaller cases", 413);
}
export function readDatasetFile(text: string, readers: CaseReaders): DatasetFileV2 {
  assertFileSize(text);
  let value: unknown;
  try { value = parseUniqueJsonEvidence(text.startsWith("\uFEFF") ? text.slice(1) : text); }
  catch (cause) { return error(`The dataset file ${jsonProblem(cause)}`); }
  return parseDatasetFile(value, readers);
}

function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1).map(([key, item]) => [key, sortedJson(item)]));
}
const sortedTags = (tags: readonly string[]) => [...new Set(tags)].sort();
/** One form for text, comparison and diffs. Tags are a set. The order of checks matters, because results refer to it. */
export function canonicalCase({ key, name, input, expectedAnswer, tags, rules }: FileCase): FileCase {
  return { key, name, ...(input === undefined ? {} : { input }), ...(expectedAnswer ? { expectedAnswer } : {}), ...(tags?.length ? { tags: sortedTags(tags) } : {}),
    rules: rules.map(({ kind, ...rest }) => ({ kind, ...sortedJson(rest) as object }) as Rule) };
}
export const canonicalGate = (gate: GatePolicy): GatePolicy => ({ minPassRate: gate.minPassRate, mustPassTags: sortedTags(gate.mustPassTags) });
/** At least what one case adds to a written file. */
export const writtenCaseBytes = (item: FileCase): number => encoder.encode(JSON.stringify({ cases: [canonicalCase(item)] }, null, 2)).byteLength;
export function formatDatasetFile({ format, key, name, gate, cases }: DatasetFileV2): string {
  const text = `${JSON.stringify({ format, key, name, ...(gate ? { gate: canonicalGate(gate) } : {}), cases: cases.map(canonicalCase) }, null, 2)}\n`;
  assertFileSize(text);
  return text;
}

export function savedFileCase(item: DatasetCase, key: string): FileCase {
  return { key, name: item.name, ...(item.input === null ? {} : { input: item.input }), ...(item.expectedAnswer ? { expectedAnswer: item.expectedAnswer } : {}),
    ...(item.tags.length ? { tags: item.tags } : {}), rules: item.rules };
}
export function requireSavedKey(item: DatasetCase): string {
  return item.key ?? error("Some saved cases have no stable keys. Prepare the dataset for a repository file first", 409);
}
/** Writes the file and reads it back, so one that sync or import would refuse, for its size too, is never handed out. */
export function exportDatasetFile(saved: SavedDataset, readers: CaseReaders): DatasetFileV2 {
  if (saved.key === null) error("This dataset has no stable keys. Prepare it for a repository file first", 409);
  const file = { format: DATASET_FILE_FORMAT, key: saved.key, name: saved.name, ...(saved.gate ? { gate: saved.gate } : {}), cases: saved.cases.map(item => savedFileCase(item, requireSavedKey(item))) };
  try { return readDatasetFile(formatDatasetFile(parseDatasetFile(file, readers)), readers); }
  catch (cause) { if (cause instanceof EvaluationError) return error(`This dataset cannot be exported. ${cause.message}`, 409); throw cause; }
}
export function assertV1CanCarry(cases: readonly DatasetCase[]): void {
  if (cases.some(item => item.expectedAnswer)) error("A v1 file cannot carry expected answers. Export this dataset as v2", 409);
}
