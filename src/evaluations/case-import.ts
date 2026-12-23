import { parseUniqueJsonEvidence } from "./json-evidence";
import { EVALUATION_LIMITS as L, type DatasetCase, type DatasetCaseDraft, type DatasetFileV2, type Rule } from "./protocol";
import { canonicalJson, EvaluationError, boundedText, object } from "./validation-primitives";
import { DATASET_FILE_FORMAT, isStableKey, jsonProblem, KEY_RULE, keyMaker, newStableKey, parseDatasetFile, parseFileCase, writtenCaseBytes, type CaseReaders, type FileCase } from "./dataset-file";

export const IMPORT_LIMITS = { MAX_BYTES: L.MAX_REQUEST, MAX_ROWS: L.MAX_DATASETS * L.MAX_CASES, MAX_COLUMNS: 64, MAX_DERIVED_NAME: 60 } as const;
/** Reads as "Line 17: input is empty." The reason never repeats what the file said. */
export interface ImportProblem { line: number; reason: string }
/** `numbersKept` is false when a number was written in a way that reading it loses, such as `1.0`. */
export interface ImportRow { line: number; cells: ReadonlyMap<string, unknown>; numbersKept?: boolean }
export interface ImportTable { columns: string[]; rows: ImportRow[]; rejected: ImportProblem[] }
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
function numbersKept(source: string): boolean {
  for (const [token] of source.matchAll(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d[\d.eE+-]*/g)) if (!token.startsWith('"') && String(Number(token)) !== token) return false;
  return true;
}
/** Many files wrap the text in an object, so each of its fields can be chosen as a column. A real column with the same name wins. */
function addInnerColumns({ rows }: ImportTable, columns: Set<string>): ImportRow[] {
  const inner = new Set<string>();
  for (const { cells } of rows) for (const [column, value] of cells) if (isFields(value)) for (const field of Object.keys(value)) {
    const name = `${column}.${field}`;
    if (!columns.has(name) && columns.size + inner.size < IMPORT_LIMITS.MAX_COLUMNS) inner.add(name);
  }
  if (!inner.size) return rows;
  for (const name of inner) columns.add(name);
  return rows.map(row => ({ ...row, cells: new Map([...row.cells, ...[...row.cells].flatMap(([column, value]) => isFields(value)
    ? Object.entries(value).flatMap(([field, content]): Array<[string, unknown]> => inner.has(`${column}.${field}`) ? [[`${column}.${field}`, content]] : []) : [])]) }));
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
    table.rows.push({ line, cells: new Map(cells), numbersKept: numbersKept(source) });
  }
  if (!table.rows.length && !table.rejected.length) refuse("The file is empty");
  const rows = addInnerColumns(table, columns);
  return { ...table, rows, columns: [...columns] };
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
  const plain = columns.map(column => column.toLowerCase().replace(/[^a-z0-9]/g, "")), match: Partial<ColumnMatch> = {};
  for (const field of Object.keys(COLUMN_NAMES) as Array<keyof ColumnMatch>) {
    const name = COLUMN_NAMES[field].find(item => plain.includes(item));
    if (name !== undefined) match[field] = columns[plain.indexOf(name)];
  }
  // An input that is an object cannot be a case. Its question can, or its only field.
  const outer = match.input;
  if (outer !== undefined && rows.some(row => isFields(row.cells.get(outer)))) {
    const inner = columns.filter(column => column.startsWith(`${outer}.`)), known = suggestColumns(inner.map(column => column.slice(outer.length + 1))).input;
    if (known !== undefined) match.input = `${outer}.${known}`; else if (inner.length === 1) match.input = inner[0];
  }
  return match;
}

class Rejection extends Error {}
function reject(reason: string): never { throw new Rejection(reason); }
function textCell(row: ImportRow, column: string | undefined, label: string): string | undefined {
  const value = column === undefined ? undefined : row.cells.get(column);
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return row.numbersKept ? String(value) : reject(`${label} is a number whose exact digits would be lost. Put it in quotes.`);
  if (isFields(value)) return reject(`${label} holds several fields. Choose one of them as the column.`);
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

/**
 * The case keeps the answer as it was written. The check does not: "input, want" leaves a space before every answer, and a right
 * reply without that space would fail.
 */
function answerRule(expectedAnswer: string, exact: boolean): Rule {
  const value = expectedAnswer.replace(/\r\n?/g, "\n").trim();
  if (JSON.stringify(value).length > L.MAX_EXPECTED) reject(`expected answer is too long for a check on the response, which holds ${(L.MAX_EXPECTED - 2).toLocaleString("en-US")} characters and counts each quote or line break as two.`);
  return { kind: "output", operation: exact ? "equals" : "contains", value };
}
/** An answer with fields is compared as JSON, so the reply may order and space them as it likes. */
function answerCell(row: ImportRow, column: string | undefined): { text: string; json?: unknown } | undefined {
  const value = column === undefined ? undefined : row.cells.get(column);
  if (typeof value === "object" && value !== null) return { text: JSON.stringify(value), json: value };
  const text = textCell(row, column, "expected answer");
  return text === undefined ? undefined : { text };
}
/** Such an answer is easily found inside another one, as "4" is in "42". */
export const isShortAnswer = (answer: string): boolean => { const text = answer.trim(); return [...text].length <= 2 || /^[+-]?\d+(?:[.,]\d+)*$/.test(text); };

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
    const input = textCell(row, match.input, "input") ?? reject("input is empty.");
    const answer = answerCell(row, match.expectedAnswer), expectedAnswer = answer?.text, tags = tagCell(row, match.tags);
    const own: Rule[] = !answerCheck || !answer ? [] : [answer.json === undefined ? answerRule(answer.text, checks.exactAnswer === true) : { kind: "jsonPath", path: "", equals: answer.json }];
    const rules = [...own, ...checks.rules];
    if (!rules.length) reject("has no expected answer, so it would have no check.");
    const name = textCell(row, match.name, "name") ?? derivedName(input);
    if (key === undefined) {
      const content = JSON.stringify([name, input, expectedAnswer, tags]), first = seen.get(content);
      if (first !== undefined) reject(`repeats line ${first}, so the same case would count twice.`);
      seen.set(content, row.line);
    }
    key ??= newKey(name);
    return parseFileCase({ key, name, input, ...(expectedAnswer === undefined ? {} : { expectedAnswer }), ...(tags.length ? { tags } : {}), rules }, readers);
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

const caseContent = ({ input, expectedAnswer, rules }: Pick<FileCase, "input" | "expectedAnswer" | "rules">) => canonicalJson([input ?? null, expectedAnswer ?? "", rules]);
/**
 * Joins imported cases to a dataset. A case whose input, answer and checks are already there is left out. `ownKeys` says that the
 * file named the keys; keys made from names are dropped, because the dataset makes its own.
 */
export function addToDataset(saved: readonly DatasetCase[], cases: readonly FileCase[], ownKeys: boolean): { added: DatasetCaseDraft[]; already: number } {
  const known = new Set(saved.map(item => caseContent({ input: item.input ?? undefined, expectedAnswer: item.expectedAnswer, rules: item.rules }))), keys = new Set(saved.flatMap(item => item.key ?? []));
  const fresh = cases.filter(item => !known.has(caseContent(item))), taken = ownKeys ? fresh.find(item => keys.has(item.key)) : undefined;
  if (taken) refuse(`The stable key ${taken.key} belongs to another case of this dataset`, 409);
  if (saved.length + fresh.length > L.MAX_CASES) refuse(`This dataset has ${saved.length} cases and holds ${L.MAX_CASES}, so ${fresh.length} more do not fit`, 409);
  return { added: fresh.map(({ key, ...item }) => ownKeys ? { key, ...item } : item), already: cases.length - fresh.length };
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
