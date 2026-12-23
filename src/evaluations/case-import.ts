import { parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, type DatasetCase, type DatasetCaseDraft, type DatasetFileV2, type Rule } from "./protocol";
import { canonicalJson, EvaluationError, boundedText, object } from "./validation-primitives";
import { DATASET_FILE_FORMAT, isStableKey, jsonProblem, KEY_RULE, keyMaker, newStableKey, parseDatasetFile, parseFileCase, writtenCaseBytes, type CaseReaders, type FileCase } from "./dataset-file";

export const IMPORT_LIMITS = { MAX_BYTES: L.MAX_REQUEST, MAX_ROWS: L.MAX_DATASETS * L.MAX_CASES, MAX_COLUMNS: 64, MAX_DERIVED_NAME: 60 } as const;
/** Reads as "Line 17: input is empty." The reason never repeats what the file said. */
export interface ImportProblem { line: number; reason: string }
/** `written` holds the same cells when reading changed the digits of a number, such as `1.0`. Those numbers are marked text there. */
export interface ImportRow { line: number; cells: ReadonlyMap<string, unknown>; written?: ReadonlyMap<string, unknown> }
/** `leftOut` counts fields inside objects that did not fit the column limit. */
export interface ImportTable { columns: string[]; rows: ImportRow[]; rejected: ImportProblem[]; leftOut?: number }
export interface ColumnMatch { input: string; name?: string; expectedAnswer?: string; tags?: string; key?: string }
/** `rules` go on every case. `containsExpectedAnswer` adds a check on the expected answer where a row has one, and `exactAnswer` makes it stricter. */
export interface ImportChecks { containsExpectedAnswer: boolean; exactAnswer?: boolean; rules: readonly Rule[] }
/** Every row of the file is in exactly one of the two lists. */
export interface ImportPlan { ready: Array<{ line: number; case: FileCase }>; rejected: ImportProblem[] }

function refuse(message: string, status = 400): never { throw new EvaluationError(message, status); }
const tooLarge = () => refuse("The file is over 2 MiB. Split it into smaller files", 413);

/** A browser's own text reading replaces bytes it cannot read, which would change a case without a word. */
export function decodeCaseFile(bytes: Uint8Array): string {
  if (bytes.byteLength > IMPORT_LIMITS.MAX_BYTES) tooLarge();
  if (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff) refuse("The file is UTF-16. Save it as UTF-8 and choose it again");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return refuse("The file is not UTF-8 text. Save it as UTF-8 and choose it again"); }
}

/** The header decides. A comma wins, so a semicolon inside a comma file stays in its cell. */
function delimiterOf(text: string): string {
  const found = new Set<string>();
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && (character === "\n" || character === "\r")) break;
    else if (!quoted) found.add(character);
  }
  return [",", ";", "\t"].find(character => found.has(character)) ?? ",";
}
const lineBreaks = (text: string) => text.match(/\r\n|\r|\n/g)?.length ?? 0;

/** `width` counts every cell. `cells` stops one past the column limit, because such a row is only reported. */
interface CsvRecord { line: number; width: number; cells: string[] }
/**
 * Quoting is strict. After one misplaced quote nobody can tell where the next row starts, so the whole file is refused
 * rather than reading part of a quoted cell as a case.
 */
function csvRecords(text: string): CsvRecord[] {
  const delimiter = delimiterOf(text), records: CsvRecord[] = [];
  const plain = new RegExp(`[^${delimiter}"\\r\\n]*`, "y"), end = /\r\n|\r|\n/y;
  let at = 0, line = 1;
  while (at < text.length) {
    const start = line, cells: string[] = [];
    let quoted = false, width = 0;
    for (;;) {
      let cell = "";
      if (text[at] === '"') {
        const opened = line;
        for (at++; ;) {
          const quote = text.indexOf('"', at);
          if (quote < 0) return refuse(`Line ${opened} opens a quoted cell that is never closed`);
          const doubled = text[quote + 1] === '"', part = text.slice(at, doubled ? quote + 1 : quote);
          cell += part; line += lineBreaks(part);
          at = quote + (doubled ? 2 : 1);
          if (!doubled) break;
        }
        if (at < text.length && ![delimiter, "\r", "\n"].includes(text[at])) refuse(`Line ${line} has text after a closing quote. Double the quotes inside a quoted cell`);
        quoted = true;
      } else {
        plain.lastIndex = at;
        cell = plain.exec(text)?.[0] ?? "";
        at += cell.length;
        if (text[at] === '"') refuse(`Line ${line} has a quote inside an unquoted cell. Quote the whole cell and double the quotes inside it`);
      }
      if (width++ <= IMPORT_LIMITS.MAX_COLUMNS) cells.push(cell);
      if (text[at] !== delimiter) break;
      at++;
    }
    end.lastIndex = at;
    const ending = end.exec(text)?.[0];
    if (ending) { at += ending.length; line++; }
    if (width === 1 && !cells[0] && !quoted) continue;
    // The header is one more record than the rows.
    if (records.length > IMPORT_LIMITS.MAX_ROWS) tooManyRows();
    records.push({ line: start, width, cells });
  }
  return records;
}
const tooManyRows = () => refuse(`The file has more than ${IMPORT_LIMITS.MAX_ROWS} rows. Split it into smaller files`, 413);
const count = (amount: number) => `${amount} ${amount === 1 ? "cell" : "cells"}`;

function readCsv(text: string): ImportTable {
  const [header, ...records] = csvRecords(text);
  if (!header) return refuse("The file is empty");
  if (header.width > IMPORT_LIMITS.MAX_COLUMNS) refuse(`The file has more than ${IMPORT_LIMITS.MAX_COLUMNS} columns`);
  const columns = header.cells.map((cell, index) => cell.trim() || `Column ${index + 1}`);
  const repeated = columns.find((column, index) => columns.indexOf(column) !== index);
  if (repeated !== undefined) refuse(`The header has two columns named "${repeated}"`);
  if (!records.length) refuse("The file has a header but no rows");
  const table: ImportTable = { columns, rows: [], rejected: [] };
  for (const { line, width, cells } of records) {
    if (width !== columns.length) table.rejected.push({ line, reason: `has ${count(width)}, and the header has ${columns.length}.` });
    else table.rows.push({ line, cells: new Map(columns.map((column, index) => [column, cells[index]])) });
  }
  return table;
}
const isFields = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** No saved text can hold this character, so a line that has it is rejected before numbers are marked with it. */
const MARK = "\0";
function hasMark(source: string): boolean {
  let found = false;
  if (/\\u0000/.test(source)) JSON.parse(source, (key: string, value: unknown) => { found ||= key.includes(MARK) || typeof value === "string" && value.includes(MARK); return value; });
  return found;
}
function withWrittenNumbers(source: string): unknown {
  let changed = false;
  const marked = source.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d[\d.eE+-]*/g, token => {
    if (token.startsWith('"') || String(Number(token)) === token) return token;
    changed = true;
    return JSON.stringify(MARK + token);
  });
  return changed ? JSON.parse(marked) : undefined;
}
/** The cell as the file wrote it. Only the spaces inside an object are not kept. */
export function cellText(row: ImportRow, column: string): string {
  const value = row.cells.get(column), written = row.written?.get(column) ?? value;
  if (value === undefined || value === null) return "";
  if (typeof written === "string") return written.startsWith(MARK) ? written.slice(1) : written;
  return JSON.stringify(written).replace(/"\\u0000([^"]*)"/g, "$1");
}
const plainName = (column: string) => column.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Many files wrap the text in an object, so its fields can be chosen as columns, one level deep. A real column with the same name wins. */
function addInnerColumns({ rows }: ImportTable, columns: Set<string>): Pick<ImportTable, "rows" | "leftOut"> {
  const found = new Set<string>(), wanted = new Set<string>([...COLUMN_NAMES.input, ...COLUMN_NAMES.expectedAnswer]);
  for (const { cells } of rows) for (const [column, value] of cells) if (isFields(value)) for (const field of Object.keys(value)) if (!columns.has(`${column}.${field}`)) found.add(`${column}.${field}`);
  // When there is no room for all of them, a field that is named like an input goes first, then the rest of a likely input.
  const likely = (name: string) => { const [outer, ...field] = name.split("."); return wanted.has(plainName(field.join("."))) ? 0 : wanted.has(plainName(outer)) ? 1 : 2; };
  const inner = new Set([...found].sort((a, b) => likely(a) - likely(b)).slice(0, Math.max(0, IMPORT_LIMITS.MAX_COLUMNS - columns.size)));
  const leftOut = found.size - inner.size, rest = leftOut ? { leftOut } : {};
  if (!inner.size) return { rows, ...rest };
  for (const name of inner) columns.add(name);
  const opened = (cells: ReadonlyMap<string, unknown>) => new Map([...cells, ...[...cells].flatMap(([column, value]) => isFields(value)
    ? Object.entries(value).flatMap(([field, content]): Array<[string, unknown]> => inner.has(`${column}.${field}`) ? [[`${column}.${field}`, content]] : []) : [])]);
  return { rows: rows.map(row => ({ ...row, cells: opened(row.cells), ...(row.written ? { written: opened(row.written) } : {}) })), ...rest };
}
function readJsonl(text: string): ImportTable {
  const columns = new Set<string>(), table: ImportTable = { columns: [], rows: [], rejected: [] };
  for (let at = 0, line = 1; at < text.length; line++) {
    const end = text.indexOf("\n", at), source = text.slice(at, end < 0 ? undefined : end);
    at = end < 0 ? text.length : end + 1;
    if (/^[ \t\r]*$/.test(source)) continue;
    if (table.rows.length + table.rejected.length >= IMPORT_LIMITS.MAX_ROWS) tooManyRows();
    let value: unknown;
    try { value = parseUniqueJsonEvidence(source); }
    catch (cause) { table.rejected.push({ line, reason: `${jsonProblem(cause)}.` }); continue; }
    if (typeof value !== "object" || value === null || Array.isArray(value)) { table.rejected.push({ line, reason: "is not a JSON object." }); continue; }
    let cells: Array<[string, unknown]>;
    try { cells = Object.entries(object(value)); }
    catch { table.rejected.push({ line, reason: "has a field name that is not supported." }); continue; }
    const added = cells.filter(([column]) => !columns.has(column)).length;
    if (cells.length > IMPORT_LIMITS.MAX_COLUMNS) { table.rejected.push({ line, reason: `has ${cells.length} fields, and a file can have at most ${IMPORT_LIMITS.MAX_COLUMNS}.` }); continue; }
    if (columns.size + added > IMPORT_LIMITS.MAX_COLUMNS) { table.rejected.push({ line, reason: `takes the file past ${IMPORT_LIMITS.MAX_COLUMNS} different fields.` }); continue; }
    for (const [column] of cells) columns.add(column);
    if (hasMark(source)) { table.rejected.push({ line, reason: "has a null character, which cannot be saved." }); continue; }
    const written = withWrittenNumbers(source);
    table.rows.push({ line, cells: new Map(cells), ...(isFields(written) ? { written: new Map(Object.entries(written)) } : {}) });
  }
  if (!table.rows.length && !table.rejected.length) refuse("The file is empty");
  const inner = addInnerColumns(table, columns);
  return { ...table, ...inner, columns: [...columns] };
}
/** Nothing is evaluated or converted. A cell such as `=1+1` or `007` stays the text it is. */
export function readCaseFile(text: string, format: "csv" | "jsonl"): ImportTable {
  if (text.length > IMPORT_LIMITS.MAX_BYTES || new TextEncoder().encode(text).byteLength > IMPORT_LIMITS.MAX_BYTES) tooLarge();
  if (text.includes("\0")) refuse("The file is not plain text");
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return format === "csv" ? readCsv(body) : readJsonl(body);
}

/** Names such as "output" and "answer" are left out: they often hold a captured reply, and that reply may be the bug. */
const COLUMN_NAMES: { readonly [K in keyof Required<ColumnMatch>]: readonly string[] } = {
  input: ["input", "question", "prompt", "usermessage", "message", "query"],
  name: ["name", "casename", "title"],
  expectedAnswer: ["expectedanswer", "expected", "expectedoutput", "expectedresponse", "reference", "referenceanswer", "groundtruth"],
  tags: ["tags", "tag", "labels"],
  key: ["stablekey", "key", "casekey"],
};
export function suggestColumns(columns: readonly string[], rows: readonly ImportRow[] = []): Partial<ColumnMatch> {
  const plain = columns.map(plainName), match: Partial<ColumnMatch> = {};
  for (const field of Object.keys(COLUMN_NAMES) as Array<keyof ColumnMatch>) {
    const name = COLUMN_NAMES[field].find(item => plain.includes(item));
    if (name !== undefined) match[field] = columns[plain.indexOf(name)];
  }
  // An input that is an object cannot be a case. Its question can, or its only field.
  const outer = match.input;
  if (outer !== undefined && rows.some(row => isFields(row.cells.get(outer)))) {
    const inner = columns.filter(column => column.startsWith(`${outer}.`)), known = suggestColumns(inner.map(column => column.slice(outer.length + 1))).input;
    if (known !== undefined) match.input = `${outer}.${known}`; else if (inner.length === 1 && rows.some(row => typeof row.cells.get(inner[0]) === "string")) match.input = inner[0];
  }
  return match;
}

class Rejection extends Error {}
function reject(reason: string): never { throw new Rejection(reason); }
function textCell(row: ImportRow, column: string | undefined, label: string): string | undefined {
  const value = column === undefined ? undefined : row.cells.get(column);
  if (value === undefined || value === null) return undefined;
  if (column !== undefined && (typeof value === "boolean" || typeof value === "number")) return cellText(row, column);
  if (isFields(value)) return reject(`${label} holds fields instead of text. Choose a column that holds the text.`);
  if (typeof value !== "string") return reject(`${label} must be text.`);
  return value.trim() ? value : undefined;
}
function tagCell(row: ImportRow, column: string | undefined): string[] {
  const value = column === undefined ? undefined : row.cells.get(column);
  if (Array.isArray(value)) {
    if (!value.every((tag): tag is string => typeof tag === "string")) return reject("tags must be text.");
    return [...new Set(value)];
  }
  return [...new Set((textCell(row, column, "tags") ?? "").split(/[,;]/).map(tag => tag.trim()).filter(Boolean))];
}
function derivedName(input: string): string {
  const letters = [...input.trim().split(/[\r\n]/, 1)[0].trim()];
  return letters.length > IMPORT_LIMITS.MAX_DERIVED_NAME ? `${letters.slice(0, IMPORT_LIMITS.MAX_DERIVED_NAME).join("")}…` : letters.join("");
}

/** An answer such as "4" must not pass on "14", and a model may write "can\u2019t" for "can't". */
const saysAnswer = (text: string): Rule => ({ kind: "value", from: { in: "response" }, test: { is: "contains", text, wholeWords: true, ignoreTypography: true } });
/**
 * The case keeps the answer as it was written. The check does not: "input, want" leaves a space before every answer, and a right
 * reply without that space would fail.
 */
function answerRule(expectedAnswer: string, exact: boolean): Rule {
  const value = expectedAnswer.replace(/\r\n?/g, "\n").trim();
  if (JSON.stringify(value).length > L.MAX_EXPECTED) reject(`expected answer is too long for a check on the response, which holds ${(L.MAX_EXPECTED - 2).toLocaleString("en-US")} characters and counts each quote or line break as two.`);
  return exact ? { kind: "output", operation: "equals", value } : saysAnswer(value);
}
/** Code often prints a yes or no with a capital, so its case does not matter. "true" must not pass on "untrue". */
const booleanRule = (text: string): Rule => ({ kind: "value", from: { in: "response" }, test: { is: "contains", text, ignoreCase: true, wholeWords: true, ignoreTypography: true } });
/** An answer with fields is compared as JSON, so the reply may order and space them as it likes. */
function answerCell(row: ImportRow, column: string | undefined): { text: string; value: unknown } | undefined {
  const value = column === undefined ? undefined : row.cells.get(column);
  if (column !== undefined && isFields(value)) return Object.keys(value).length ? { text: cellText(row, column), value } : undefined;
  if (Array.isArray(value)) return reject("expected answer is a list, which can mean one answer or several. Write it as text.");
  const text = textCell(row, column, "expected answer");
  return text === undefined ? undefined : { text, value };
}
/** Such an answer is easily found in a wrong reply, as "4" is in "3 or 4" and "true" in "not true". */
export const isShortAnswer = (answer: string): boolean => { const text = answer.trim(); return [...text].length <= 3 || /^(?:[+-]?\d[\d.,]*(?:e[+-]?\d+)?|true|false|none|null)$/i.test(text); };

export function planImport(table: ImportTable, match: ColumnMatch, checks: ImportChecks, readers: CaseReaders): ImportPlan {
  for (const column of Object.values(match) as Array<string | undefined>) {
    if (column !== undefined && !table.columns.includes(column)) refuse(`The file has no column named "${column}"`);
  }
  const answerCheck = checks.containsExpectedAnswer && match.expectedAnswer !== undefined;
  if (!checks.rules.length && !answerCheck) refuse("Add at least one check. A case without one could never fail");
  if (checks.rules.length + (answerCheck ? 1 : 0) > L.MAX_RULES) refuse(`A case can have at most ${L.MAX_RULES} checks`);
  const given = new Map<string, number>(), seen = new Map<string, number>(), newKey = keyMaker([]);
  const ready: ImportPlan["ready"] = [], rejected = [...table.rejected];
  const readRow = (row: ImportRow): FileCase => {
    let key: string | undefined;
    // Keys are claimed first, so a key used twice is reported even when its first row is rejected for something else.
    if (match.key !== undefined) {
      key = textCell(row, match.key, "stable key") ?? reject("stable key is empty.");
      if (!isStableKey(key)) reject(`stable key ${KEY_RULE}.`);
      const first = given.get(key);
      if (first !== undefined) reject(`repeats the stable key of line ${first}.`);
      given.set(key, row.line);
    }
    const input = textCell(row, match.input, "input") ?? reject(row.cells.has(match.input) ? "input is empty." : `has no field ${match.input}, which is chosen as the input.`);
    const answer = answerCell(row, match.expectedAnswer), expectedAnswer = answer?.text, tags = tagCell(row, match.tags);
    const own: Rule[] = !answerCheck || !answer ? [] : [isFields(answer.value) ? { kind: "jsonPath", path: "", equals: answer.value } : typeof answer.value === "boolean" && !checks.exactAnswer ? booleanRule(answer.text) : answerRule(answer.text, checks.exactAnswer === true)];
    const rules = [...own, ...checks.rules];
    if (!rules.length) reject("has no expected answer, so it would have no check.");
    const name = textCell(row, match.name, "name") ?? derivedName(input);
    const content = canonicalJson([name, input, isFields(answer?.value) ? answer.value : [expectedAnswer ?? ""], [...tags].sort()]), first = key === undefined ? seen.get(content) : undefined;
    if (first !== undefined) reject(`repeats line ${first}, so the same case would count twice.`);
    key ??= newKey(name);
    const item = parseFileCase({ key, name, input, ...(expectedAnswer === undefined ? {} : { expectedAnswer }), ...(tags.length ? { tags } : {}), rules }, readers);
    seen.set(content, row.line);
    return item;
  };
  for (const row of table.rows) {
    try { ready.push({ line: row.line, case: readRow(row) }); }
    catch (cause) {
      if (cause instanceof Rejection) rejected.push({ line: row.line, reason: cause.message });
      else if (cause instanceof EvaluationError) rejected.push({ line: row.line, reason: `${cause.message}.` });
      else throw cause;
    }
  }
  return { ready, rejected: rejected.sort((left, right) => left.line - right.line) };
}

/** An answer with fields is the same answer in any order and spacing. */
function answerContent(answer: string): unknown {
  if (!answer.startsWith("{")) return answer;
  try { return parseUniqueJsonEvidence(answer); } catch { return answer; }
}
/** Earlier imports looked for the answer anywhere in the response. Importing such a file again must not add every case a second time. */
const olderCheck = (rule: Rule, answer: string): Rule => rule.kind === "output" && rule.operation === "contains" && rule.value === answer.replace(/\r\n?/g, "\n").trim() ? saysAnswer(rule.value) : rule;
const caseContent = ({ input, expectedAnswer, rules }: Pick<FileCase, "input" | "expectedAnswer" | "rules">, asNew = false) =>
  canonicalJson([input ?? null, answerContent(expectedAnswer ?? ""), asNew ? rules.map(rule => olderCheck(rule, expectedAnswer ?? "")) : rules]);
/**
 * Joins imported cases to a dataset. It only adds: a case whose input, answer and checks are already there is left out, and so is
 * one whose key the dataset uses for something else. `ownKeys` says that the file named the keys. Keys made from names are
 * dropped, because the dataset makes its own. `older` counts the cases left out whose saved check is the weaker one of an earlier
 * import, so that nobody takes them for checked as whole words.
 */
export function addToDataset(saved: readonly DatasetCase[], cases: readonly FileCase[], ownKeys: boolean): { added: DatasetCaseDraft[]; already: number; older: number; taken: string[] } {
  const contents = (asNew: boolean) => new Set(saved.map(({ input, expectedAnswer, rules }) => caseContent({ input: input ?? undefined, expectedAnswer, rules }, asNew)));
  const exact = contents(false), known = new Set([...contents(true), ...exact]), keys = new Set(saved.flatMap(item => item.key ?? []));
  const fresh = cases.filter(item => !known.has(caseContent(item))), taken = ownKeys ? fresh.filter(item => keys.has(item.key)) : [], added = fresh.filter(item => !taken.includes(item));
  if (saved.length + added.length > L.MAX_CASES) refuse(`This dataset has ${saved.length} cases and holds ${L.MAX_CASES}, so ${added.length} more do not fit`, 409);
  return { added: added.map(({ key, ...item }) => ownKeys ? { key, ...item } : item), already: cases.length - fresh.length, older: cases.filter(item => known.has(caseContent(item)) && !exact.has(caseContent(item))).length, taken: taken.map(item => item.key) };
}

/** Room for everything in a file that is not a case. */
const FILE_FRAME_BYTES = 4096;
/** In file order. Cases with much text fill the 2 MiB a dataset file and a request may hold before there are 50 of them. */
function datasetParts(cases: readonly FileCase[]): FileCase[][] {
  const parts: FileCase[][] = [];
  let bytes = Infinity;
  for (const item of cases) {
    const size = writtenCaseBytes(item);
    if (bytes + size > L.MAX_REQUEST - FILE_FRAME_BYTES || parts[parts.length - 1].length === L.MAX_CASES) { parts.push([]); bytes = 0; }
    parts[parts.length - 1].push(item); bytes += size;
  }
  return parts;
}
function partName(name: string, suffix: string): string {
  const room = L.MAX_NAME - suffix.length;
  if (name.length <= room) return name + suffix;
  let short = "";
  for (const letter of name) { if (short.length + letter.length >= room) break; short += letter; }
  return `${short.trimEnd()}…${suffix}`;
}
/** One dataset holds 50 cases, so a longer import becomes several, in file order. */
export function importDatasets(name: string, cases: readonly FileCase[], readers: CaseReaders): DatasetFileV2[] {
  if (!cases.length) refuse("There are no cases to import");
  const parts = cases.length > L.MAX_CASES * L.MAX_DATASETS ? null : datasetParts(cases);
  if (!parts || parts.length > L.MAX_DATASETS) return refuse(`These cases need more than ${L.MAX_DATASETS} datasets`);
  boundedText(name, "Dataset name");
  return parts.map((part, index) => {
    const single = parts.length === 1, suffix = single ? "" : `-${index + 1}`;
    const key = newStableKey(name, []).slice(0, 64 - suffix.length) + suffix;
    return parseDatasetFile({ format: DATASET_FILE_FORMAT, key, name: single ? name : partName(name, ` (${index + 1} of ${parts.length})`), cases: part }, readers);
  });
}
