import { Database } from "bun:sqlite";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, like, ne, or, sql as drizzleSql, type SQL } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import path from "path";
import os from "os";
import fs from "fs";
import { detectSubAgents } from "./agents";
import { deriveRunAgent, selectRootAgentHints } from "./run-agent";
import { normalizeStoredSpan } from "./spans/normalize";
import { captureCompletion, type NormalizedSpan } from "./spans/normalized";
import { countedErrors, deriveRunStatus, rootFailed, runErrorEvidenceFromSpans } from "./run-status";
import * as schema from "./db/schema";
import { embeddedMigrationFiles, embeddedMigrationJournal } from "./db/migration-assets";
import { SOURCE_MIGRATIONS_DIR } from "./source-paths";
import { IS_PACKAGED_RUNTIME, VERSION } from "./version";
import { withholdAgentDefinitionCapture } from "./agent-definitions";
import { OTLP_EVIDENCE_LIMITS } from "./spans/otlp-evidence";
import { activeLocalEvidenceAttachmentIds } from "./evaluations/evidence-inventory";
import { clearExecutionContent } from "./evaluations/execution-store";
import { clearEvaluationExtras } from "./evaluations/clear-extras";
import { EvidenceError } from "./evaluations/evidence-protocol";
import { bridgeLegacyFindingMigration } from "./db/legacy-finding-migration";
import { migrateDatabase } from "./db/migrate";
import { databaseInUse } from "./daemon-process";
import { matchPattern, PatternError } from "./pattern-matcher";
import { byStartSql, recordedEndSql, runDurationMs, stepDurationMs, stepDurationSql, type StepTimes } from "./step-time";

const RUNPHANTOM_DB_PATH_ENV_VAR = "RUNPHANTOM_DB_PATH";

function resolveDbPath(): string {
  const explicit = process.env[RUNPHANTOM_DB_PATH_ENV_VAR];
  if (explicit && explicit.trim()) {
    return explicit;
  }
  return path.join(os.homedir(), ".runphantom", "runphantom.db");
}

function resolveMigrationsFolder(): string {
  if (
    !IS_PACKAGED_RUNTIME &&
    fs.existsSync(path.join(SOURCE_MIGRATIONS_DIR, "meta", "_journal.json"))
  ) {
    return SOURCE_MIGRATIONS_DIR;
  }
  return ensureEmbeddedMigrationsFolder();
}

function ensureEmbeddedMigrationsFolder(): string {
  const cacheRoot = path.join(os.homedir(), ".runphantom", "migrations", VERSION);
  const journalPath = path.join(cacheRoot, "meta", "_journal.json");
  const journal = JSON.stringify(embeddedMigrationJournal, null, 2);
  // Different source builds may share VERSION. File presence alone can retain
  // an older journal or record modified cached SQL under an unexpected hash.
  try {
    if (fs.readFileSync(journalPath, "utf8").trim() === journal
      && embeddedMigrationFiles.every(asset => fs.readFileSync(path.join(cacheRoot, asset.relativePath)).equals(fs.readFileSync(asset.sourcePath)))) return cacheRoot;
  } catch { /* A missing or unreadable cache is extracted from the trusted assets below. */ }

  const tmp = `${cacheRoot}.extract.${process.pid}.${Date.now()}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, "meta"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "meta", "_journal.json"), journal);
  for (const asset of embeddedMigrationFiles) {
    const target = path.join(tmp, asset.relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, fs.readFileSync(asset.sourcePath));
  }

  fs.mkdirSync(path.dirname(cacheRoot), { recursive: true });
  fs.rmSync(cacheRoot, { recursive: true, force: true });
  fs.renameSync(tmp, cacheRoot);
  return cacheRoot;
}

let _sqliteDb: Database | null = null;
let _dbPath: string | null = null;
type RunPhantomDb = BunSQLiteDatabase<typeof schema> & { $client: Database };
let _drizzleDb: RunPhantomDb | null = null;

export function getDbPath(): string {
  if (_dbPath) return _dbPath;
  _dbPath = resolveDbPath();
  return _dbPath;
}

// The folder is not always private: RUNPHANTOM_DB_PATH may name an existing shared one.
// SQLite gives new -wal and -shm files the mode of the database, so a new database starts private.
function createPrivateDatabase(dbPath: string): void {
  // Closing a descriptor drops this process's SQLite locks on the file, so an existing one is not opened.
  if (process.platform === "win32" || fs.existsSync(dbPath)) return;
  try {
    fs.closeSync(fs.openSync(dbPath, "a", 0o600));
  } catch {
    // SQLite reports an unusable path with a clearer error.
  }
}

/** Call only once SQLite has accepted the file: a mistaken path can name anything the user owns. */
function restrictDatabaseFiles(dbPath: string): void {
  if (process.platform === "win32") return;
  const realPath = fs.realpathSync(dbPath); // SQLite keeps the sidecars beside a symlink's target.
  for (const file of [realPath, `${realPath}-wal`, `${realPath}-shm`]) {
    try {
      const stat = fs.lstatSync(file);
      // Only other users lose access; the owner may have write-protected the file on purpose.
      if (stat.isFile()) fs.chmodSync(file, stat.mode & 0o700);
    } catch {
      // Absent sidecar, or a filesystem or owner that refuses mode changes; the database still works.
    }
  }
}

export class DatabaseFolderError extends Error {
  constructor(folder: string, options?: ErrorOptions) {
    super(`The database folder ${folder} cannot be opened or created; check the path and its permissions, or set RUNPHANTOM_DB_PATH.`, options);
  }
}

function databaseFile(dbPath: string): string {
  // Traces, keys and hook capabilities live here; Codex hook install refuses a group- or world-readable state folder.
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  } catch (cause) {
    throw new DatabaseFolderError(path.dirname(dbPath), { cause });
  }
  // Trusted startup resolves the real parent once so OS aliases such as /var
  // cannot create a second lifetime-lease identity for the same owner file.
  return path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
}

/** The path of the database, which exists afterwards. A daemon takes its lock on it before it opens the database. Null when an uninstall holds the lock and has deleted it. */
export function ensureDatabaseFile(): string | null {
  const file = databaseFile(resolveDbPath());
  // A new database would stay behind after the uninstall.
  if (databaseInUse(file)) return fs.existsSync(file) ? file : null;
  createPrivateDatabase(file);
  try { if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, "a")); } catch { /* SQLite reports an unusable path with a clearer error. */ }
  // A layered file system, such as a container's, copies a file when it is first opened for writing. The copy counts as another file, so it has to be there before the lock.
  try { new Database(file, { readwrite: true, create: false }).close(); } catch { /* As above. */ }
  return file;
}

/** A daemon can update a large database on a slow disk for this long. Another writer is not known to end, so it is reported early. */
const UPDATE_WAIT_MS = 60_000, REQUEST_WAIT_MS = 1_000;

const isLocked = (error: unknown) => /^SQLITE_(?:BUSY|LOCKED)/.test(String((error as { code?: unknown } | null)?.code));

/** SQLite refuses to change the journal of a locked database at once, whatever its busy timeout. */
function useWriteAheadLog(database: Database, waitMs: number): void {
  for (const deadline = Date.now() + waitMs; ;) {
    try { database.exec("PRAGMA journal_mode = WAL"); return; }
    catch (error) { if (!isLocked(error) || Date.now() >= deadline) throw error; }
    Bun.sleepSync(50);
  }
}

export function openingError(error: unknown, dbPath: string): Error {
  if (isLocked(error)) return new Error(
    `The Run Phantom database at ${dbPath} is locked by another process, for example a copy that is updating it. Nothing was changed. Wait for it to finish or stop it, then try again.`);
  return new Error(
    `Failed to migrate Run Phantom DB at ${dbPath}: ${(error as Error).message}\n` +
      `If you do not need the local trace history, run: runphantom reset`,
  );
}

/** `waitMs` is how long to wait for another writer. It is only known to end soon where a daemon updates the database. */
export function getDrizzleDb(waitMs?: number): RunPhantomDb {
  if (_drizzleDb) return _drizzleDb;
  const dbPath = resolveDbPath(), actualDbPath = databaseFile(dbPath);
  _dbPath = actualDbPath;
  createPrivateDatabase(actualDbPath);
  _sqliteDb = new Database(actualDbPath, { create: true });
  _drizzleDb = drizzle(_sqliteDb, { schema });
  try {
    waitMs ??= databaseInUse(actualDbPath) ? UPDATE_WAIT_MS : REQUEST_WAIT_MS;
    _sqliteDb.exec(`PRAGMA busy_timeout = ${waitMs}`);
    useWriteAheadLog(_sqliteDb, waitMs);
    restrictDatabaseFiles(actualDbPath);
    // Apple's SQLite overwrites deleted rows by default; the one bundled with Bun elsewhere leaves them readable in the file.
    _sqliteDb.exec("PRAGMA secure_delete = ON");
    // Both pragmas are required for the table rebuild in
    // 0003_span_identity_per_run.sql, which creates `__new_spans`, drops
    // `spans`, then renames. They must be set on the connection: drizzle runs
    // each migration inside a transaction, and SQLite ignores PRAGMA there, so
    // the copies inside the .sql file never take effect.
    //
    // legacy_alter_table: the `runs_with_hints` view from 0001 selects from
    // `spans`. Dropping the table leaves that view dangling, and since SQLite
    // 3.25 an ALTER TABLE ... RENAME reparses every view and trigger to fix up
    // references — so it aborts on the broken view with
    // "Failed to run the query 'ALTER TABLE `__new_spans` RENAME TO `spans`'".
    // Legacy mode skips that reparse, which is correct here because the rename
    // is what makes the view valid again. macOS links an older system SQLite
    // that did not reparse, so this only ever failed on Linux.
    //
    // foreign_keys: `spans.run_id` references `runs.id`, and SQLite requires
    // enforcement off while a referenced table is dropped and recreated.
    _sqliteDb.exec("PRAGMA legacy_alter_table = ON");
    _sqliteDb.exec("PRAGMA foreign_keys = OFF");
    const migrationsFolder = resolveMigrationsFolder();
    // SQLite's immediate transaction coordinates the finite legacy backfill;
    // all startup work stays synchronous, before feature stores or listeners.
    const validateLegacyUpgrade = bridgeLegacyFindingMigration(_sqliteDb, migrationsFolder);
    migrateDatabase(_sqliteDb, migrationsFolder);
    _sqliteDb.exec("PRAGMA foreign_keys = ON");
    _sqliteDb.exec("PRAGMA legacy_alter_table = OFF");
    validateLegacyUpgrade?.();
    _sqliteDb.exec(`PRAGMA busy_timeout = ${REQUEST_WAIT_MS}`);
  } catch (err) {
    closeDb();
    throw openingError(err, dbPath);
  }
  return _drizzleDb;
}

type DrizzleExecutor = Pick<RunPhantomDb, "run" | "get" | "all" | "values">;

function bindRawSql(query: string, args: unknown[]): SQL {
  if (args.length === 0) return drizzleSql.raw(query);
  const parts = query.split("?");
  if (parts.length - 1 !== args.length) {
    throw new Error(`SQL parameter mismatch: expected ${parts.length - 1}, got ${args.length}`);
  }
  const chunks: unknown[] = [];
  for (let i = 0; i < parts.length; i++) {
    chunks.push(drizzleSql.raw(parts[i]));
    if (i < args.length) chunks.push(drizzleSql.param(args[i]));
  }
  return drizzleSql.join(chunks as any[]);
}

// Raw SQL escape hatch for queryTraces and the few trace reads that depend on
// dynamic SQL fragments, SQLite scalar functions, or regex post-filtering.
function rawQuery(query: string, executor?: DrizzleExecutor) {
  if (!executor) {
    const stmt = getDrizzleDb().$client.prepare(query);
    return {
      run: (...args: unknown[]) => stmt.run(...(args as any[])),
      get: <T = unknown>(...args: unknown[]) => stmt.get(...(args as any[])) as T | undefined,
      all: <T = unknown>(...args: unknown[]) => stmt.all(...(args as any[])) as T[],
      values: <T extends unknown[] = unknown[]>(...args: unknown[]) => stmt.values(...(args as any[])) as T[],
    };
  }
  return {
    run: (...args: unknown[]) => executor.run(bindRawSql(query, args)),
    get: <T = unknown>(...args: unknown[]) => executor.get<T>(bindRawSql(query, args)),
    all: <T = unknown>(...args: unknown[]) => executor.all<T>(bindRawSql(query, args)),
    values: <T extends unknown[] = unknown[]>(...args: unknown[]) => executor.values<T>(bindRawSql(query, args)),
  };
}

export interface QueryTracesOpts {
  limit?: number;
  maxBytes?: number;
}

export interface QueryTracesResult {
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  truncated: boolean;
  elapsed_ms: number;
}

const BLOCKED_QUERY_RE = /\b(attach|detach|insert|update|delete|replace|drop|alter|create|pragma|vacuum|reindex|analyze)\b/i;
const OUTPUT_AMPLIFYING_SQL_FUNCTIONS = new Set([
  "randomblob", "zeroblob", "printf", "format", "hex", "quote",
  "group_concat", "json_group_array", "json_group_object",
]);

const TRACE_SAFE_TABLES = new Set([
  "annotations",
  "live_events",
  "runs",
  "runs_with_hints",
  "spans",
]);

interface SqlToken {
  kind: "identifier" | "punctuation" | "string";
  value: string;
  quoted?: boolean;
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  for (let index = 0; index < sql.length;) {
    const char = sql[index];
    // SQLite treats a BOM as whitespace at token start, but retains it inside identifiers.
    if (/[ \t\n\r\f\uFEFF]/.test(char)) {
      index++;
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      let value = "";
      index++;
      while (index < sql.length) {
        if (sql[index] === close) {
          if (close !== "]" && sql[index + 1] === close) {
            value += close;
            index += 2;
            continue;
          }
          index++;
          break;
        }
        value += sql[index++];
      }
      tokens.push({ kind: char === "'" ? "string" : "identifier", value: value.toLowerCase(), quoted: true });
      continue;
    }
    const identifier = sql.slice(index).match(/^[a-z_\u0080-\u{10ffff}][a-z0-9_$\u0080-\u{10ffff}]*/iu)?.[0];
    if (identifier) {
      tokens.push({ kind: "identifier", value: identifier.toLowerCase() });
      index += identifier.length;
      continue;
    }
    tokens.push({ kind: "punctuation", value: char });
    index++;
  }
  return tokens;
}

function assertTraceSafeTables(tokens: readonly SqlToken[]): void {
  const fromClauses = new Set<number>();
  let depth = 0;
  const clauseEnd = new Set(["except", "group", "having", "intersect", "limit", "order", "union", "where"]);

  const validateSource = (index: number): void => {
    let source = tokens[index];
    let sourceDepth = depth;
    while (source?.kind === "punctuation" && source.value === "(") {
      source = tokens[++index];
      // Subqueries expose their own FROM clauses. Parenthesized table/join
      // groups do not, so validate their first source and subsequent commas.
      if (source?.kind === "identifier" && !source.quoted && (source.value === "select" || source.value === "values")) return;
      fromClauses.add(++sourceDepth);
    }
    if (!source || (source.kind !== "identifier" && source.kind !== "string")) {
      throw new Error("query_traces may read only trace-safe tables");
    }
    if (!TRACE_SAFE_TABLES.has(source.value)) {
      throw new Error(`query_traces may read only trace-safe tables; rejected ${source.value}`);
    }
    const next = tokens[index + 1];
    if (next?.kind === "punctuation" && (next.value === "." || next.value === "(")) {
      throw new Error("query_traces may read only bare trace-safe tables");
    }
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === "punctuation" && token.value === "(") {
      depth++;
      continue;
    }
    if (token.kind === "punctuation" && token.value === ")") {
      fromClauses.delete(depth);
      depth = Math.max(0, depth - 1);
      continue;
    }
    const windowClause = token.value === "window"
      && (tokens[index + 1]?.kind === "identifier" || tokens[index + 1]?.kind === "string")
      && tokens[index + 2]?.value === "as" && !tokens[index + 2]?.quoted
      && tokens[index + 3]?.value === "(";
    if (token.kind === "identifier" && !token.quoted && (clauseEnd.has(token.value) || windowClause)) {
      fromClauses.delete(depth);
      continue;
    }
    if (token.kind === "identifier" && !token.quoted && token.value === "from") {
      fromClauses.add(depth);
      validateSource(index + 1);
      continue;
    }
    if (token.kind === "identifier" && !token.quoted && token.value === "join") {
      validateSource(index + 1);
      continue;
    }
    // SQLite's bare IN table shorthand reads a table without a FROM clause.
    if (token.kind === "identifier" && !token.quoted && token.value === "in"
      && !(tokens[index + 1]?.kind === "punctuation" && tokens[index + 1]?.value === "(")) {
      validateSource(index + 1);
      continue;
    }
    if (token.kind === "punctuation" && token.value === "," && fromClauses.has(depth)) {
      validateSource(index + 1);
    }
  }
}

function stripSqlComments(sql: string): string {
  let out = "";
  for (let index = 0; index < sql.length;) {
    const char = sql[index];
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const start = index++;
      const close = char === "[" ? "]" : char;
      while (index < sql.length) {
        if (sql[index++] !== close) continue;
        if (close !== "]" && sql[index] === close) { index++; continue; }
        break;
      }
      out += sql.slice(start, index);
    } else if (char === "-" && sql[index + 1] === "-") {
      index += 2;
      while (index < sql.length && sql[index] !== "\n") index++;
      out += " ";
    } else if (char === "/" && sql[index + 1] === "*") {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 2;
      out += " ";
    } else {
      out += sql[index++];
    }
  }
  return out;
}

/**
 * Blanks the CONTENTS of string literals and quoted identifiers, keeping the
 * quotes and overall length.
 *
 * The guards below are regexes, and they were run over the raw SQL — so a
 * perfectly legal `WHERE name LIKE '%delete%'` tripped the blocked-keyword rule
 * and `SELECT 'a;b'` tripped the one-statement rule. Only the code outside
 * quotes can carry a keyword or a statement separator, so mask the rest first.
 */
function maskSqlLiterals(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length;) {
    const char = sql[i];
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      out += char;
      i++;
      while (i < sql.length) {
        // '' and "" are escaped quotes inside a literal, not the end of it.
        if (sql[i] === close && sql[i + 1] === close && close !== "]") {
          out += "  ";
          i += 2;
          continue;
        }
        if (sql[i] === close) { out += close; i++; break; }
        out += " ";
        i++;
      }
      continue;
    }
    out += char;
    i++;
  }
  return out;
}

function assertReadOnlyTraceQuery(sql: string): string {
  // JavaScript trim() also removes characters that SQLite retains in identifiers.
  const trimmed = stripSqlComments(sql)
    .replace(/^[ \t\n\r\f\uFEFF]+/, "")
    .replace(/[ \t\n\r\f]+$/, "");
  if (!trimmed) throw new Error("sql required");

  const withoutTrailingSemicolon = trimmed
    .replace(/;[ \t\n\r\f\uFEFF]*$/, "")
    .replace(/[ \t\n\r\f]+$/, "");
  // Mask literals for keyword/separator checks; token-based name checks below
  // retain quoted function and table identifiers.
  const code = maskSqlLiterals(withoutTrailingSemicolon);
  if (code.includes(";")) {
    throw new Error("only one SQL statement is allowed");
  }
  if (!/^(select|with)\b/i.test(code)) {
    throw new Error("only SELECT queries are allowed");
  }
  // SQLite executes recursive CTEs even when the optional RECURSIVE keyword
  // is omitted. Until execution can be time-bounded, reject all CTE syntax.
  if (/\bwith\b/i.test(code)) {
    throw new Error("query_traces does not allow CTEs");
  }
  if (BLOCKED_QUERY_RE.test(code)) {
    throw new Error("query contains a blocked SQL keyword");
  }
  const tokens = tokenizeSql(withoutTrailingSemicolon);
  if (tokens.some((token, index) => OUTPUT_AMPLIFYING_SQL_FUNCTIONS.has(token.value)
    && tokens[index + 1]?.kind === "punctuation" && tokens[index + 1]?.value === "(")) {
    throw new Error("query_traces does not allow SQL functions that can amplify output size");
  }
  assertTraceSafeTables(tokens);
  return withoutTrailingSemicolon;
}

/** Keeps the most leading rows whose serialized result fits. Each row is serialized at most once. */
function rowsWithinBytes(columns: string[], rows: Record<string, unknown>[], truncated: boolean, maxBytes: number): Record<string, unknown>[] {
  const resultBytes = (count: number, rowBytes: number): number =>
    envelopeBytes + String(count).length + String(truncated || count < rows.length).length + rowBytes + Math.max(0, count - 1);
  const envelopeBytes = JSON.stringify({ columns, rows: [], row_count: "", truncated: "", elapsed_ms: 0 }).length - 4;
  let kept = 0;
  for (let count = 1, rowBytes = 0; count <= rows.length; count++) {
    rowBytes += JSON.stringify(rows[count - 1]).length;
    if (rowBytes > maxBytes) break;
    if (resultBytes(count, rowBytes) <= maxBytes) kept = count;
  }
  return rows.slice(0, kept);
}

export function queryTraces(sql: string, opts: QueryTracesOpts = {}): QueryTracesResult {
  const started = Date.now();
  const safeSql = assertReadOnlyTraceQuery(sql);
  // Floor before clamping: these are bound as SQL integers, and a fractional
  // limit reached SQLite as a bare "datatype mismatch" rather than a usable
  // message about the caller's own argument.
  const asInt = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  const limit = Math.max(1, Math.min(1000, asInt(opts.limit, 100)));
  const maxBytes = Math.max(1_000, Math.min(1_000_000, asInt(opts.maxBytes, 120_000)));

  const wrappedSql = `SELECT * FROM (${safeSql}) LIMIT ${limit + 1}`;
  const rawRows = rawQuery(wrappedSql).all<Record<string, unknown>>();
  let truncated = rawRows.length > limit;
  const rows = rawRows.slice(0, limit);
  const columns = rows[0] ? Object.keys(rows[0]) : [];

  const keptRows = rowsWithinBytes(columns, rows, truncated, maxBytes);
  truncated ||= keptRows.length < rows.length;

  return {
    columns,
    rows: keptRows,
    row_count: keptRows.length,
    truncated,
    elapsed_ms: Date.now() - started,
  };
}

/** Wall-clock budget for one trace query before the daemon stops waiting on it. */
export const TRACE_QUERY_TIMEOUT_MS = 5_000;

/**
 * Run a trace query with a hard time bound.
 *
 * Same validation and byte-budget trimming as queryTraces, but the SQL executes in
 * a worker (see query-worker.ts) so exceeding the budget returns an error to the
 * caller instead of blocking the daemon's single thread until SQLite finishes.
 */
export async function queryTracesBounded(
  sql: string,
  opts: QueryTracesOpts = {},
  timeoutMs: number = TRACE_QUERY_TIMEOUT_MS,
): Promise<QueryTracesResult> {
  const started = Date.now();
  const safeSql = assertReadOnlyTraceQuery(sql);
  // Floor before clamping: these are bound as SQL integers, and a fractional
  // limit reached SQLite as a bare "datatype mismatch" rather than a usable
  // message about the caller's own argument.
  const asInt = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  const limit = Math.max(1, Math.min(1000, asInt(opts.limit, 100)));
  const maxBytes = Math.max(1_000, Math.min(1_000_000, asInt(opts.maxBytes, 120_000)));
  const dbPath = getDbPath();

  const worker = new Worker(new URL("./query-worker.ts", import.meta.url).href);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rawRows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`query exceeded the ${timeoutMs}ms limit — narrow it with a WHERE clause or a smaller join`));
      }, timeoutMs);
      worker.onmessage = (event: MessageEvent<{ ok: boolean; rows?: Record<string, unknown>[]; error?: string }>) => {
        if (event.data.ok) resolve(event.data.rows ?? []);
        else reject(new Error(event.data.error ?? "query failed"));
      };
      worker.onerror = (event: ErrorEvent) => reject(new Error(event.message || "query worker failed"));
      worker.postMessage({ dbPath, sql: safeSql, limit: limit + 1 });
    });

    let truncated = rawRows.length > limit;
    const rows = rawRows.slice(0, limit);
    const columns = rows[0] ? Object.keys(rows[0]) : [];
    const keptRows = rowsWithinBytes(columns, rows, truncated, maxBytes);
    truncated ||= keptRows.length < rows.length;
    return { columns, rows: keptRows, row_count: keptRows.length, truncated, elapsed_ms: Date.now() - started };
  } finally {
    if (timer) clearTimeout(timer);
    // Terminate unconditionally: on timeout this is what frees the daemon, and on
    // success the worker has already done its only job.
    worker.terminate();
  }
}

export const _queryTracesInternal = { assertReadOnlyTraceQuery };

export function closeDb(): void {
  const hadConnection = _sqliteDb !== null;
  clearTimeout(_eraseTimer);
  _eraseTimer = undefined;
  _rebuildPending = false;
  _drizzleDb = null;
  if (_sqliteDb) {
    // Plain close() leaves prepared statements usable and can keep the profile locked.
    _sqliteDb.close(true);
    _sqliteDb = null;
  }
  _dbPath = null;
  // Bun on Windows can retain Drizzle's native SQLite handles until collection.
  // Release them at this explicit lifecycle boundary so profiles can be removed.
  if (hadConnection && process.platform === "win32") Bun.gc(true);
}

export function upsertRun(run: { id: string; event_id?: string; name?: string; event_name?: string; user_id?: string; convo_id?: string; started_at: number; last_updated_at: number; metadata?: string }) {
  getDrizzleDb()
    .insert(schema.runs)
    .values({
      id: run.id,
      event_id: run.event_id ?? null,
      name: run.name ?? null,
      event_name: run.event_name ?? null,
      user_id: run.user_id ?? null,
      convo_id: run.convo_id ?? null,
      started_at: run.started_at,
      last_updated_at: run.last_updated_at,
      metadata: run.metadata ?? null,
    })
    .onConflictDoUpdate({
      target: schema.runs.id,
      set: {
        event_id: drizzleSql`COALESCE(excluded.event_id, ${schema.runs.event_id})`,
        name: drizzleSql`COALESCE(excluded.name, ${schema.runs.name})`,
        event_name: drizzleSql`COALESCE(excluded.event_name, ${schema.runs.event_name})`,
        user_id: drizzleSql`COALESCE(excluded.user_id, ${schema.runs.user_id})`,
        convo_id: drizzleSql`COALESCE(excluded.convo_id, ${schema.runs.convo_id})`,
        last_updated_at: drizzleSql`MAX(excluded.last_updated_at, ${schema.runs.last_updated_at})`,
        started_at: drizzleSql`MIN(excluded.started_at, ${schema.runs.started_at})`,
        metadata: drizzleSql`COALESCE(excluded.metadata, ${schema.runs.metadata})`,
      },
    })
    .run();
}

export function findRunByEventId(eventId: string): { id: string } | null {
  return getDrizzleDb()
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(eq(schema.runs.event_id, eventId))
    .orderBy(drizzleSql`CASE WHEN ${schema.runs.id} = ${eventId} THEN 1 ELSE 0 END`, desc(schema.runs.last_updated_at))
    .limit(1)
    .get() ?? null;
}

export function adoptRunByEventId(eventId: string, newRunId: string): boolean {
  getDrizzleDb()
    .update(schema.runs)
    .set({ event_id: drizzleSql`COALESCE(${schema.runs.event_id}, ${eventId})` })
    .where(eq(schema.runs.id, newRunId))
    .run();

  const existing = getDrizzleDb()
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(and(or(eq(schema.runs.event_id, eventId), eq(schema.runs.id, eventId)), ne(schema.runs.id, newRunId)))
    .all();
  if (existing.length === 0) return false;

  getDrizzleDb().transaction((tx) => {
    for (const row of existing) {
      rawQuery(`
        UPDATE runs
        SET
          name = COALESCE(runs.name, source.name),
          event_name = COALESCE(runs.event_name, source.event_name),
          display_name = COALESCE(runs.display_name, source.display_name),
          user_id = COALESCE(runs.user_id, source.user_id),
          convo_id = COALESCE(runs.convo_id, source.convo_id),
          started_at = MIN(runs.started_at, source.started_at),
          last_updated_at = MAX(runs.last_updated_at, source.last_updated_at),
          metadata = COALESCE(runs.metadata, source.metadata)
        FROM runs AS source
        WHERE runs.id = ?
          AND source.id = ?
      `, tx).run(newRunId, row.id);
      tx.update(schema.spans).set({ run_id: newRunId }).where(eq(schema.spans.run_id, row.id)).run();
      tx.update(schema.live_events).set({ trace_id: newRunId }).where(eq(schema.live_events.trace_id, row.id)).run();
      tx.delete(schema.runs).where(eq(schema.runs.id, row.id)).run();
    }
  });
  return true;
}

export function updateRunMetadata(runId: string, metadata: string) {
  getDrizzleDb().update(schema.runs).set({ metadata }).where(eq(schema.runs.id, runId)).run();
}

export function setRunDisplayName(runId: string, displayName: string | null) {
  getDrizzleDb().update(schema.runs).set({ display_name: displayName }).where(eq(schema.runs.id, runId)).run();
}

/**
 * Last-resort stitcher for a replay whose agent never echoed its replayRunId.
 *
 * It must only ever match a run the AGENT produced. Every concurrent replay of
 * the same source writes a placeholder under the identical `replay:<name>` event
 * name, so matching on event name alone let one replay adopt another's
 * placeholder, overwrite its metadata and name, and hand back the wrong run id —
 * corrupting both. Two conditions rule that out: a placeholder carries a
 * `"replay":` metadata block (a real OTLP run only gets one after promotion),
 * and it has no spans, whereas the run being looked for is defined by having
 * shipped some.
 */
export function findRecentRunByEventName(eventName: string, afterTimestamp: number, excludeId?: string): any {
  const conditions = [
    eq(schema.runs.event_name, eventName),
    gte(schema.runs.started_at, afterTimestamp),
    drizzleSql`(${schema.runs.metadata} IS NULL OR ${schema.runs.metadata} NOT LIKE '%"replay":%')`,
    drizzleSql`EXISTS (SELECT 1 FROM spans WHERE spans.run_id = ${schema.runs.id})`,
  ];
  if (excludeId) conditions.push(ne(schema.runs.id, excludeId));
  return getDrizzleDb()
    .select()
    .from(schema.runs)
    .where(and(...conditions))
    .orderBy(desc(schema.runs.started_at))
    .limit(1)
    .get() ?? null;
}

export function countReplaysBySource(sourceRunId: string): number {
  const row = getDrizzleDb()
    .select({ count: count() })
    .from(schema.runs)
    .where(like(schema.runs.metadata, `%"sourceRunId":"${sourceRunId}"%`))
    .get();
  return row?.count ?? 0;
}

export function deleteRun(runId: string) {
  const db = getDrizzleDb();
  db.transaction((tx) => {
    const runImports = activeLocalEvidenceAttachmentIds(db.$client, "run"), inspections = activeLocalEvidenceAttachmentIds(db.$client, "inspection"), checks = activeLocalEvidenceAttachmentIds(db.$client, "check");
    const capturedChecks = tx.select({ id: schema.verification_reports.id }).from(schema.verification_reports).where(eq(schema.verification_reports.run_id, runId)).all();
    if (runImports.has(runId) || inspections.has(runId) || capturedChecks.some(check => checks.has(check.id))) throw new EvidenceError("Run deletion is blocked by an active evidence import; cancel it first", 409);
    tx.delete(schema.spans).where(eq(schema.spans.run_id, runId)).run();
    tx.delete(schema.live_events).where(eq(schema.live_events.trace_id, runId)).run();
    // Annotations are not FK-cascaded, so leaving them behind orphans every note
    // and flag on the deleted run: they stay countable in the annotations API and
    // reattach to whatever later run reuses the id.
    tx.delete(schema.annotations).where(eq(schema.annotations.run_id, runId)).run();
    tx.delete(schema.runs).where(eq(schema.runs.id, runId)).run();
  });
}

/** What `deleteRun` does, for every run. Datasets, experiments, conversations and live checks stay, as they do there. */
export function deleteAllRuns(): void {
  const db = getDrizzleDb(), client = db.$client;
  db.transaction((tx) => {
    const checks = activeLocalEvidenceAttachmentIds(client, "check");
    const ofRuns = tx.select({ id: schema.verification_reports.id }).from(schema.verification_reports).where(isNotNull(schema.verification_reports.run_id)).all();
    if (activeLocalEvidenceAttachmentIds(client, "run").size || activeLocalEvidenceAttachmentIds(client, "inspection").size || ofRuns.some(check => checks.has(check.id))) throw new EvidenceError("Run deletion is blocked by an active evidence import; cancel it first", 409);
    tx.delete(schema.spans).run();
    tx.delete(schema.live_events).run();
    tx.delete(schema.annotations).run();
    // The triggers on runs do this too, but they search every record again for each deleted run.
    client.run("UPDATE evaluation_fix_checks SET record=NULL,run_id=NULL WHERE status<>'running'");
    tx.delete(schema.runs).run();
  });
}

/**
 * Moves a placeholder run's annotations onto the run that replaced it.
 *
 * A replay creates a placeholder run immediately so the URL resolves, then
 * deletes it once the agent's real OTLP trace arrives. Anything the user
 * annotated on the placeholder while the replay was in flight belongs to the
 * promoted run, not to a row that is about to disappear. span_id is cleared
 * because placeholder spans do not exist under the new run id.
 */
/**
 * Clears one run's spans so an import can restore the file exactly.
 *
 * Import used to upsert on top of whatever was already stored, so re-importing
 * a run that had since gained spans produced a union of the two — a run that
 * matched neither the file nor the original. Annotations are deliberately kept:
 * they are the user's own work, not part of the imported trace.
 */
export function deleteRunSpans(runId: string): void {
  getDrizzleDb().transaction((tx) => {
    tx.delete(schema.spans).where(eq(schema.spans.run_id, runId)).run();
    tx.delete(schema.live_events).where(eq(schema.live_events.trace_id, runId)).run();
  });
}

export function reassignAnnotations(fromRunId: string, toRunId: string): number {
  if (fromRunId === toRunId) return 0;
  const rows = getDrizzleDb()
    .update(schema.annotations)
    .set({ run_id: toRunId, span_id: null })
    .where(eq(schema.annotations.run_id, fromRunId))
    .returning({ id: schema.annotations.id })
    .all();
  return rows.length;
}

export function insertSpan(span: { id: string; run_id: string; parent_span_id?: string; name: string; span_type?: string; status?: string; input_payload?: string; output_payload?: string; start_time_ms: number; end_time_ms: number; duration_ms: number | null; model?: string; provider?: string; input_tokens?: number; output_tokens?: number; attributes?: string; otlp_evidence?: string }) {
  const row = {
    id: span.id,
    run_id: span.run_id,
    parent_span_id: span.parent_span_id ?? null,
    name: span.name,
    span_type: span.span_type ?? null,
    status: span.status ?? "UNSET",
    input_payload: span.input_payload ?? null,
    output_payload: span.output_payload ?? null,
    start_time_ms: span.start_time_ms,
    end_time_ms: span.end_time_ms,
    duration_ms: span.duration_ms,
    model: span.model ?? null,
    provider: span.provider ?? null,
    input_tokens: span.input_tokens ?? null,
    output_tokens: span.output_tokens ?? null,
    attributes: span.attributes ?? null,
    otlp_evidence: span.otlp_evidence ?? null,
  };
  getDrizzleDb()
    .insert(schema.spans)
    .values(row)
    // Identity is (run_id, id): OTel only guarantees a SpanId is unique within its
    // trace, so two traces may legitimately share one. Conflicting on the composite
    // key keeps re-ingest idempotent per run while letting both runs keep their span.
    .onConflictDoUpdate({
      target: [schema.spans.run_id, schema.spans.id], set: row,
      // Exporters send some steps twice, at their start and at their end, and the first copy can arrive last. It must not
      // open a finished step again.
      setWhere: drizzleSql`excluded.end_time_ms <> 0 OR COALESCE(${schema.spans.end_time_ms}, 0) = 0`,
    })
    .run();
}

/** Whether the run has already stored each of these steps with its end, so that copies without one say nothing new. */
export function stepsAreFinished(runId: string, spanIds: readonly string[]): boolean {
  const ids = [...new Set(spanIds)];
  const { finished } = rawQuery(`SELECT COUNT(*) AS finished FROM spans WHERE run_id = ? AND ${recordedEndSql()} IS NOT NULL AND id IN (SELECT value FROM json_each(?))`).get(runId, JSON.stringify(ids)) as { finished: number };
  return finished === ids.length;
}

/**
 * Run a batch of writes as one unit.
 *
 * OTLP ingest writes a run row and then its spans. Without a transaction a batch
 * that fails partway leaves the runs it already committed plus an orphan run row
 * for the trace that failed, and still answers 500 — so the exporter retries and
 * duplicates the successful half. bun:sqlite is synchronous and these helpers all
 * share one connection, so plain nested calls join this transaction.
 */
export function runInTransaction<T>(fn: () => T): T {
  return getDrizzleDb().transaction(() => fn()) as T;
}

export function upsertEventSpan(span: { id: string; run_id: string; name: string; span_type?: string; status?: string; input_payload?: string; output_payload?: string; start_time_ms: number; end_time_ms: number; duration_ms: number | null; model?: string; attributes?: string }) {
  getDrizzleDb()
    .insert(schema.spans)
    .values({
      id: span.id,
      run_id: span.run_id,
      name: span.name,
      span_type: span.span_type ?? null,
      status: span.status ?? "UNSET",
      input_payload: span.input_payload ?? null,
      output_payload: span.output_payload ?? null,
      start_time_ms: span.start_time_ms,
      end_time_ms: span.end_time_ms,
      duration_ms: span.duration_ms,
      model: span.model ?? null,
      attributes: span.attributes ?? null,
    })
    .onConflictDoUpdate({
      // Must match the composite primary key; a bare `id` target names no unique
      // index and SQLite rejects the whole statement at runtime.
      target: [schema.spans.run_id, schema.spans.id],
      set: {
        name: drizzleSql`COALESCE(excluded.name, ${schema.spans.name})`,
        span_type: drizzleSql`COALESCE(excluded.span_type, ${schema.spans.span_type})`,
        status: drizzleSql`CASE WHEN excluded.status != 'UNSET' THEN excluded.status ELSE ${schema.spans.status} END`,
        input_payload: drizzleSql`COALESCE(excluded.input_payload, ${schema.spans.input_payload})`,
        output_payload: drizzleSql`COALESCE(excluded.output_payload, ${schema.spans.output_payload})`,
        start_time_ms: drizzleSql`MIN(excluded.start_time_ms, ${schema.spans.start_time_ms})`,
        end_time_ms: drizzleSql`MAX(excluded.end_time_ms, ${schema.spans.end_time_ms})`,
        duration_ms: drizzleSql`CASE WHEN MAX(excluded.end_time_ms, ${schema.spans.end_time_ms}) <> 0 THEN MAX(excluded.end_time_ms, ${schema.spans.end_time_ms}) - MIN(excluded.start_time_ms, ${schema.spans.start_time_ms}) END`,
        model: drizzleSql`COALESCE(excluded.model, ${schema.spans.model})`,
        attributes: drizzleSql`COALESCE(excluded.attributes, ${schema.spans.attributes})`,
      },
    })
    .run();
}

export function runCaptureCompletion(attributes: string | null) {
  if (!attributes || Buffer.byteLength(attributes) > 16384) return null;
  try {
    return captureCompletion(normalizeStoredSpan({ name: "", span_type: "AGENT_ROOT", input_payload: null, output_payload: null, attributes }).normalized.capture);
  } catch { return null; }
}

export function getRuns(limit = 200) {
  // Deliberately not `select()`: runs_with_hints also derives payload_total_chars,
  // which sums LENGTH() over every payload of every run it returns. Measured on
  // 400 runs x 40 spans, that one column was 194ms of a 232ms query while the
  // rest of the row cost 1ms — and the sidebar never renders it. It stays on the
  // view for query_traces discovery; the list just stops asking for it.
  const rows = getDrizzleDb()
    .select({
      id: schema.runs_with_hints.id,
      event_id: schema.runs_with_hints.event_id,
      name: schema.runs_with_hints.name,
      event_name: schema.runs_with_hints.event_name,
      display_name: schema.runs_with_hints.display_name,
      user_id: schema.runs_with_hints.user_id,
      convo_id: schema.runs_with_hints.convo_id,
      started_at: schema.runs_with_hints.started_at,
      last_updated_at: schema.runs_with_hints.last_updated_at,
      metadata: schema.runs_with_hints.metadata,
      model: schema.runs_with_hints.model,
      finished: schema.runs_with_hints.finished,
      span_count: schema.runs_with_hints.span_count,
      live_event_count: schema.runs_with_hints.live_event_count,
      // The outer view must be qualified inside the correlated root lookup.
      capture_attributes: drizzleSql<string | null>`(SELECT CASE WHEN length(CAST(root.attributes AS BLOB)) <= 16384 THEN root.attributes END FROM spans root WHERE root.run_id = runs_with_hints.id AND root.parent_span_id IS NULL AND root.span_type = 'AGENT_ROOT' ORDER BY root.start_time_ms, root.id LIMIT 1)`,
    })
    .from(schema.runs_with_hints)
    .orderBy(desc(schema.runs_with_hints.last_updated_at))
    .limit(limit)
    .all()
    .map(({ capture_attributes, ...run }) => ({ ...run, capture_completion: runCaptureCompletion(capture_attributes) }));
  const ids = rows.map((r) => r.id).filter((id): id is string => id != null);
  const evidence = runErrorEvidence(ids);
  const now = Date.now();
  return rows.map((r) => {
    const counts = (r.id != null ? evidence.get(r.id) : undefined) ?? EMPTY_ERROR_EVIDENCE;
    const run = { ...r, ...counts };
    return { ...run, run_status: deriveRunStatus(run, now).status };
  });
}

const EMPTY_ERROR_EVIDENCE = Object.freeze({ error_count: 0, tool_error_count: 0, root_failed: false });

/**
 * Error evidence for run status (src/run-status.ts). The runs_with_hints view
 * intentionally stays lean, so the counts come from one scoped grouped query.
 */
function runErrorEvidence(ids: readonly string[]): Map<string, { error_count: number; tool_error_count: number; root_failed: boolean }> {
  const result = new Map<string, { error_count: number; tool_error_count: number; root_failed: boolean }>();
  if (!ids.length) return result;
  const rows = getDrizzleDb()
    .select({
      run_id: schema.spans.run_id,
      errors: drizzleSql<number>`SUM(CASE WHEN ${schema.spans.status} = 'ERROR' THEN 1 ELSE 0 END)`,
      toolErrors: drizzleSql<number>`SUM(CASE WHEN ${schema.spans.status} = 'ERROR' AND ${schema.spans.span_type} = 'TOOL_CALL' THEN 1 ELSE 0 END)`,
      roots: drizzleSql<number>`SUM(CASE WHEN ${schema.spans.parent_span_id} IS NULL THEN 1 ELSE 0 END)`,
      rootErrors: drizzleSql<number>`SUM(CASE WHEN ${schema.spans.parent_span_id} IS NULL AND ${schema.spans.status} = 'ERROR' THEN 1 ELSE 0 END)`,
      agentRoots: drizzleSql<number>`SUM(CASE WHEN ${schema.spans.parent_span_id} IS NULL AND ${schema.spans.span_type} = 'AGENT_ROOT' THEN 1 ELSE 0 END)`,
      agentRootErrors: drizzleSql<number>`SUM(CASE WHEN ${schema.spans.parent_span_id} IS NULL AND ${schema.spans.span_type} = 'AGENT_ROOT' AND ${schema.spans.status} = 'ERROR' THEN 1 ELSE 0 END)`,
    })
    .from(schema.spans)
    .where(inArray(schema.spans.run_id, [...ids]))
    .groupBy(schema.spans.run_id)
    .all();
  for (const row of rows) {
    result.set(row.run_id, {
      error_count: countedErrors(Number(row.errors) || 0, Number(row.agentRootErrors) || 0),
      tool_error_count: Number(row.toolErrors) || 0,
      root_failed: rootFailed({ roots: Number(row.roots) || 0, rootErrors: Number(row.rootErrors) || 0, agentRoots: Number(row.agentRoots) || 0, agentRootErrors: Number(row.agentRootErrors) || 0 }),
    });
  }
  return result;
}

export function hasAnyRuns(): boolean {
  const row = getDrizzleDb()
    .select({ value: count() })
    .from(schema.runs)
    .get();
  return (row?.value ?? 0) > 0;
}

/**
 * Augment a stored span row with the SDK-agnostic typed view produced by
 * the adapter dispatcher. Done here (rather than at write time) so that
 * old DB rows automatically get a normalized view too — no migration or
 * backfill required.
 */
function attachNormalized<T extends {
  name: string;
  span_type: string | null;
  input_payload: string | null;
  output_payload: string | null;
  attributes: string | null;
  id?: string; run_id?: string; otlp_evidence?: string | null;
} & StepTimes>(span: T): T & { normalized: NormalizedSpan } {
  const match = normalizeStoredSpan(span);
  return { ...span, duration_ms: stepDurationMs(span), normalized: match.normalized, ...(match.captureVisibility ? { captureVisibility: match.captureVisibility } : {}) };
}

export function getRunWithSpans(runId: string) {
  // Use runs_with_hints so the detail endpoint surfaces the same `finished`
  // / `span_count` / `live_event_count` / `payload_total_chars` derivations
  // that the sidebar's `/api/runs` list relies on. Without this `run.finished`
  // comes back undefined and `RunDetail.isActive(run)` falls through to the
  // 30 s `last_updated_at` heuristic, so the title pulse lingers for the full
  // window after a run actually completes.
  const run = getDrizzleDb()
    .select()
    .from(schema.runs_with_hints)
    .where(eq(schema.runs_with_hints.id, runId))
    .limit(1)
    .get();
  const rows = getDrizzleDb()
    .select()
    .from(schema.spans)
    .where(eq(schema.spans.run_id, runId))
    .orderBy(drizzleSql.raw(byStartSql()))
    .all() as Array<{
    id: string;
    parent_span_id: string | null;
    start_time_ms: number;
    name: string;
    span_type: string | null;
    input_payload: string | null;
    output_payload: string | null;
    attributes: string | null;
  }>;
  const spans = rows.map(attachNormalized);
  const root = [...spans].filter(span => span.span_type === "AGENT_ROOT" && span.parent_span_id === null)
    .sort((a, b) => a.start_time_ms - b.start_time_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (!run) return { run: null, spans };
  const evidence = { ...run, capture_completion: runCaptureCompletion(root?.attributes ?? null), ...runErrorEvidenceFromSpans(spans) };
  return { run: { ...evidence, run_status: deriveRunStatus(evidence).status }, spans };
}

/** See getSpanMeta on why an unscoped span id is ambiguous and how it resolves. */
export function getSpanPayloadColumn(spanId: string, target: "input" | "output", runId?: string): string | null {
  const payloadColumn = target === "input" ? schema.spans.input_payload : schema.spans.output_payload;
  const row = getDrizzleDb()
    .select({ payload: payloadColumn, run_id: schema.spans.run_id })
    .from(schema.spans)
    .innerJoin(schema.runs, eq(schema.runs.id, schema.spans.run_id))
    .where(runId ? and(eq(schema.spans.id, spanId), eq(schema.spans.run_id, runId)) : eq(schema.spans.id, spanId))
    .orderBy(desc(schema.runs.last_updated_at))
    .limit(1)
    .get();
  if (!row) return null;
  return row.payload ?? "";
}

/** See getSpanMeta on why an unscoped span id is ambiguous and how it resolves. */
export function getSpanById(spanId: string, runId?: string) {
  const row = getDrizzleDb()
    .select()
    .from(schema.spans)
    .innerJoin(schema.runs, eq(schema.runs.id, schema.spans.run_id))
    .where(runId ? and(eq(schema.spans.id, spanId), eq(schema.spans.run_id, runId)) : eq(schema.spans.id, spanId))
    .orderBy(desc(schema.runs.last_updated_at))
    .limit(1)
    .get() as any;
  return row ? attachNormalized(row.spans ?? row) : null;
}

// Row shape returned by getSpanMeta. Mirrors the spans table columns selected
// below, plus the COALESCE/SUBSTR/LENGTH-derived preview fields (which are
// always non-null because of the COALESCE).
export interface SpanMetaRow {
  id: string;
  run_id: string;
  parent_span_id: string | null;
  name: string;
  span_type: string | null;
  status: string | null;
  start_time_ms: number | null;
  end_time_ms: number | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  model: string | null;
  provider: string | null;
  attributes: string | null;
  input_head: string;
  input_chars: number;
  output_head: string;
  output_chars: number;
}

/**
 * Look up a span by id, optionally scoped to its run.
 *
 * Span identity is (run_id, id): OTel only guarantees a SpanId is unique within
 * its trace, so an unscoped lookup is genuinely ambiguous. Callers that know the
 * run should pass it; the unscoped path resolves to the most recently updated run
 * so the result is at least deterministic and stable across calls.
 */
export function getSpanMeta(spanId: string, runId?: string): SpanMetaRow | null {
  const row = getDrizzleDb()
    .select({
      id: schema.spans.id,
      run_id: schema.spans.run_id,
      parent_span_id: schema.spans.parent_span_id,
      name: schema.spans.name,
      span_type: schema.spans.span_type,
      status: schema.spans.status,
      start_time_ms: schema.spans.start_time_ms,
      end_time_ms: schema.spans.end_time_ms,
      duration_ms: schema.spans.duration_ms,
      input_tokens: schema.spans.input_tokens,
      output_tokens: schema.spans.output_tokens,
      model: schema.spans.model,
      provider: schema.spans.provider,
      attributes: schema.spans.attributes,
      otlp_evidence: schema.spans.otlp_evidence,
      input_head: drizzleSql<string>`SUBSTR(COALESCE(${schema.spans.input_payload}, ''), 1, 81)`,
      input_chars: drizzleSql<number>`LENGTH(COALESCE(${schema.spans.input_payload}, ''))`,
      output_head: drizzleSql<string>`SUBSTR(COALESCE(${schema.spans.output_payload}, ''), 1, 81)`,
      output_chars: drizzleSql<number>`LENGTH(COALESCE(${schema.spans.output_payload}, ''))`,
    })
    .from(schema.spans)
    .innerJoin(schema.runs, eq(schema.runs.id, schema.spans.run_id))
    .where(runId ? and(eq(schema.spans.id, spanId), eq(schema.spans.run_id, runId)) : eq(schema.spans.id, spanId))
    .orderBy(desc(schema.runs.last_updated_at))
    .limit(1)
    .get();
  return row ? { ...row, duration_ms: stepDurationMs(row) } : null;
}

export function getRunById(runId: string) {
  return getDrizzleDb()
    .select()
    .from(schema.runs_with_hints)
    .where(eq(schema.runs_with_hints.id, runId))
    .limit(1)
    .get() ?? null;
}

type RunForAgent = { id: string | null; event_name: string | null; name: string | null; finished?: number | null; status?: string | null };

/** deriveRunAgent for one run row; `status` is the outline's root status when the row has no `finished`. */
export function runAgentFor(run: RunForAgent): string | null {
  if (!run.id) return null;
  const finished = run.finished ?? (run.status === "OK" || run.status === "ERROR" ? 1 : 0);
  return deriveRunAgent({ event_name: run.event_name, name: run.name, finished, hints: selectRootAgentHints(getDrizzleDb().$client, [run.id]).get(run.id)! });
}

export function getMostRecentlyTouchedRun() {
  return getDrizzleDb()
    .select()
    .from(schema.runs_with_hints)
    .orderBy(desc(schema.runs_with_hints.last_updated_at))
    .limit(1)
    .get() ?? null;
}

export function upsertLiveEvent(event: { traceId: string; spanId?: string; type: string; content?: string; timestamp: number; metadata?: Record<string, any> }): number {
  const inserted = getDrizzleDb().insert(schema.live_events).values({
    trace_id: event.traceId,
    span_id: event.spanId ?? null,
    type: event.type,
    content: event.content ?? null,
    timestamp: event.timestamp,
    metadata: event.metadata ? JSON.stringify(event.metadata) : null,
  }).returning({ id: schema.live_events.id }).get();
  if (!inserted) throw new Error("Live event insert did not return its identity");
  return inserted.id;
}

export function getLiveEvents(traceId: string) {
  return getDrizzleDb()
    .select()
    .from(schema.live_events)
    .where(eq(schema.live_events.trace_id, traceId))
    .orderBy(asc(schema.live_events.timestamp))
    .all();
}

export function tailLiveEvents(
  runId: string,
  opts: { after_id?: number; types?: string[]; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
  const filters = [eq(schema.live_events.trace_id, runId)];
  if (typeof opts.after_id === "number") filters.push(drizzleSql`${schema.live_events.id} > ${opts.after_id}`);
  if (opts.types && opts.types.length) filters.push(inArray(schema.live_events.type, opts.types));
  const events = getDrizzleDb()
    .select({
      id: schema.live_events.id,
      span_id: schema.live_events.span_id,
      type: schema.live_events.type,
      content: schema.live_events.content,
      timestamp: schema.live_events.timestamp,
      metadata: schema.live_events.metadata,
    })
    .from(schema.live_events)
    .where(and(...filters))
    .orderBy(asc(schema.live_events.id))
    .limit(limit)
    .all() as any[];

  const next_after_id = events.length
    ? events[events.length - 1].id
    : (typeof opts.after_id === "number" ? opts.after_id : 0);

  return { events, next_after_id };
}

export function getRunsByConvoId(convoId: string) {
  return getDrizzleDb()
    .select()
    .from(schema.runs_with_hints)
    .where(eq(schema.runs_with_hints.convo_id, convoId))
    .orderBy(asc(schema.runs_with_hints.started_at))
    .all();
}

const ERASE_RETRY_MS = 1_000;
let _eraseTimer: ReturnType<typeof setTimeout> | undefined;
let _rebuildPending = false;

/**
 * Empties the write-ahead log, which otherwise keeps deleted text. Rebuilding the
 * file as well removes text that was deleted before secure_delete was on.
 *
 * SQLite cannot do this inside a transaction or while another connection reads,
 * and automatic checkpoints leave the old log content in place. It therefore never
 * waits here, where waiting would stall the daemon, and tries again later instead.
 */
export function eraseDeletedContent({ rebuild = false } = {}): void {
  _rebuildPending ||= rebuild;
  clearTimeout(_eraseTimer);
  _eraseTimer = undefined;
  const database = getDrizzleDb().$client;
  let erased = false;
  if (!database.inTransaction) {
    const { timeout } = database.query("PRAGMA busy_timeout").get() as { timeout: number };
    try {
      database.exec("PRAGMA busy_timeout = 0");
      if (_rebuildPending) database.exec("VACUUM");
      _rebuildPending = false;
      erased = (database.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy === 0;
    } catch (error) {
      if (!/^SQLITE_(BUSY|LOCKED)/.test((error as { code?: string }).code ?? "")) {
        // For example a full disk. The rows are gone, so the deletion itself succeeded.
        _rebuildPending = false;
        console.warn(`Could not erase deleted content from the database file: ${(error as Error).message}`);
        return;
      }
    } finally {
      database.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
  }
  if (erased) return;
  _eraseTimer = setTimeout(() => eraseDeletedContent(), ERASE_RETRY_MS);
  _eraseTimer.unref();
}

export function clearAll() {
  const database = getDrizzleDb();
  database.transaction((tx) => {
    clearExecutionContent(database.$client);
    clearEvaluationExtras(database.$client);
    // Keep source epochs and suppression tombstones while fencing every old callback.
    tx.update(schema.coding_hook_owner).set({ generation: drizzleSql`lower(hex(randomblob(16)))`, updated_at: Date.now() }).where(eq(schema.coding_hook_owner.id, 1)).run();
    tx.delete(schema.review_queues).run();
    tx.delete(schema.evaluation_reviews).run();
    tx.delete(schema.evaluation_experiments).run();
    tx.delete(schema.evaluation_revisions).run();
    tx.delete(schema.evaluation_datasets).run();
    tx.delete(schema.verification_snapshots).run();
    tx.delete(schema.verification_reports).run();
    tx.delete(schema.verification_flows).run();
    tx.delete(schema.live_events).run();
    tx.delete(schema.spans).run();
    // Annotations are not FK-cascaded. Left behind they still count in the
    // annotations API and re-attach to whatever run later reuses the id.
    tx.delete(schema.annotations).run();
    tx.delete(schema.runs).run();
  });
}

export function cacheSavedRun(id: string, data: string) {
  getDrizzleDb()
    .insert(schema.saved_run_cache)
    .values({ id, data })
    .onConflictDoUpdate({ target: schema.saved_run_cache.id, set: { data } })
    .run();
}

export function getCachedRun(id: string): string | null {
  const row = getDrizzleDb()
    .select({ data: schema.saved_run_cache.data })
    .from(schema.saved_run_cache)
    .where(eq(schema.saved_run_cache.id, id))
    .limit(1)
    .get();
  return row?.data ?? null;
}

export function deleteCachedRun(id: string) {
  getDrizzleDb().delete(schema.saved_run_cache).where(eq(schema.saved_run_cache.id, id)).run();
}

export interface SavedEventRow {
  id: string;
  event_name: string;
  user_id: string | null;
  convo_id: string | null;
  timestamp: string;
  user_input: string | null;
  assistant_output: string | null;
  signals: { id: string; name: string; score?: number }[] | null;
  properties: Record<string, unknown> | null;
  saved_at: number;
  summary: string | null;
  source: "local" | "cloud" | null;
  folder: string | null;
}

interface SavedEventDbRow {
  id: string;
  event_name: string;
  user_id: string | null;
  convo_id: string | null;
  timestamp: string;
  user_input: string | null;
  assistant_output: string | null;
  signals: string | null;
  properties: string | null;
  saved_at: number;
  summary: string | null;
  source: string | null;
  folder: string | null;
}

function rowToSavedEvent(r: SavedEventDbRow): SavedEventRow {
  let signals: SavedEventRow["signals"] = null;
  let properties: SavedEventRow["properties"] = null;
  try { signals = r.signals ? JSON.parse(r.signals) : null; } catch { signals = null; }
  try { properties = r.properties ? JSON.parse(r.properties) : null; } catch { properties = null; }
  return {
    id: r.id,
    event_name: r.event_name,
    user_id: r.user_id,
    convo_id: r.convo_id,
    timestamp: r.timestamp,
    user_input: r.user_input,
    assistant_output: r.assistant_output,
    signals,
    properties,
    saved_at: r.saved_at,
    summary: r.summary,
    source: r.source === "local" || r.source === "cloud" ? r.source : null,
    folder: r.folder,
  };
}

export function listSavedEvents(): SavedEventRow[] {
  const rows = getDrizzleDb()
    .select()
    .from(schema.saved_events)
    .orderBy(desc(schema.saved_events.saved_at))
    .all() as SavedEventDbRow[];
  return rows.map(rowToSavedEvent);
}

export function getSavedEvent(id: string): SavedEventRow | null {
  const row = getDrizzleDb()
    .select()
    .from(schema.saved_events)
    .where(eq(schema.saved_events.id, id))
    .limit(1)
    .get() as SavedEventDbRow | undefined;
  return row ? rowToSavedEvent(row) : null;
}

export function upsertSavedEvent(event: SavedEventRow): void {
  getDrizzleDb().insert(schema.saved_events).values({
    id: event.id,
    event_name: event.event_name,
    user_id: event.user_id ?? null,
    convo_id: event.convo_id ?? null,
    timestamp: event.timestamp,
    user_input: event.user_input ?? null,
    assistant_output: event.assistant_output ?? null,
    signals: event.signals ? JSON.stringify(event.signals) : null,
    properties: event.properties ? JSON.stringify(event.properties) : null,
    saved_at: event.saved_at,
    summary: event.summary ?? null,
    source: event.source ?? null,
    folder: event.folder ?? null,
  }).onConflictDoUpdate({
    target: schema.saved_events.id,
    set: {
      event_name: drizzleSql`COALESCE(excluded.event_name, ${schema.saved_events.event_name})`,
      user_id: drizzleSql`COALESCE(excluded.user_id, ${schema.saved_events.user_id})`,
      convo_id: drizzleSql`COALESCE(excluded.convo_id, ${schema.saved_events.convo_id})`,
      timestamp: drizzleSql`COALESCE(excluded.timestamp, ${schema.saved_events.timestamp})`,
      user_input: drizzleSql`COALESCE(excluded.user_input, ${schema.saved_events.user_input})`,
      assistant_output: drizzleSql`COALESCE(excluded.assistant_output, ${schema.saved_events.assistant_output})`,
      signals: drizzleSql`COALESCE(excluded.signals, ${schema.saved_events.signals})`,
      properties: drizzleSql`COALESCE(excluded.properties, ${schema.saved_events.properties})`,
      saved_at: drizzleSql`COALESCE(excluded.saved_at, ${schema.saved_events.saved_at})`,
      summary: drizzleSql`COALESCE(excluded.summary, ${schema.saved_events.summary})`,
      source: drizzleSql`COALESCE(excluded.source, ${schema.saved_events.source})`,
      folder: drizzleSql`excluded.folder`,
    },
  }).run();
}

export function patchSavedEvent(id: string, patch: Partial<Omit<SavedEventRow, "id">>): SavedEventRow | null {
  const current = getSavedEvent(id);
  if (!current) return null;
  const next: SavedEventRow = { ...current, ...patch };
  // Allow folder to be explicitly set to null/undefined to "unfile"
  if (Object.prototype.hasOwnProperty.call(patch, "folder")) next.folder = patch.folder ?? null;
  upsertSavedEvent(next);
  return next;
}

export function deleteSavedEvent(id: string): void {
  getDrizzleDb().delete(schema.saved_events).where(eq(schema.saved_events.id, id)).run();
}

export interface SavedFolderRow {
  name: string;
  color: string;
  created_at: number;
}

const FOLDER_PALETTE = [
  "#2F7657",
  "#315F9B",
  "#74529A",
  "#A43F43",
  "#B2572E",
  "#8A6719",
  "#9A466F",
  "#2E7476",
] as const;

export function listSavedFolders(): SavedFolderRow[] {
  return getDrizzleDb()
    .select({ name: schema.saved_folders.name, color: schema.saved_folders.color, created_at: schema.saved_folders.created_at })
    .from(schema.saved_folders)
    .orderBy(asc(schema.saved_folders.created_at))
    .all();
}

function getSavedFolder(name: string): SavedFolderRow | null {
  return getDrizzleDb()
    .select({ name: schema.saved_folders.name, color: schema.saved_folders.color, created_at: schema.saved_folders.created_at })
    .from(schema.saved_folders)
    .where(eq(schema.saved_folders.name, name))
    .limit(1)
    .get() ?? null;
}

export function ensureSavedFolder(name: string, providedColor?: string): SavedFolderRow {
  const existing = getSavedFolder(name);
  if (existing) {
    if (providedColor && providedColor !== existing.color) {
      getDrizzleDb().update(schema.saved_folders).set({ color: providedColor }).where(eq(schema.saved_folders.name, name)).run();
      return { ...existing, color: providedColor };
    }
    return existing;
  }
  const used = new Set(listSavedFolders().map(f => f.color));
  const color = providedColor ?? FOLDER_PALETTE.find(c => !used.has(c)) ?? FOLDER_PALETTE[used.size % FOLDER_PALETTE.length];
  const created_at = Date.now();
  getDrizzleDb().insert(schema.saved_folders).values({ name, color, created_at }).run();
  return { name, color, created_at };
}

export function deleteSavedFolder(name: string): void {
  getDrizzleDb().transaction((tx) => {
    tx.update(schema.saved_events).set({ folder: null }).where(eq(schema.saved_events.folder, name)).run();
    tx.delete(schema.saved_folders).where(eq(schema.saved_folders.name, name)).run();
  });
}

export interface OutlineSpan {
  id: string;
  parent_id: string | null;
  depth: number;
  name: string;
  span_type: string | null;
  status: string;
  /** Null when the step recorded no end. */
  duration_ms: number | null;
  tokens: { in: number; out: number };
  model: string | null;
  input_preview: string;
  output_preview: string;
  child_count: number;
}

type ToolCallSummary = {
  name: string;
  count: number;
  errors: number;
  example: {
    span_id: string;
    status: string;
    input_preview: string;
    output_preview: string;
  };
};

export interface RunOutline {
  run: Record<string, unknown> | null;
  summary: {
    span_type_counts: Record<string, number>;
    tool_calls: {
      total: number;
      by_name: ToolCallSummary[];
      /** Tool names that a caller with `max_spans` did not get. */
      names_omitted?: number;
    };
    final_response_preview: string;
  };
  spans: OutlineSpan[];
  /** Steps in the middle that a caller with `max_spans` did not get. The counts still cover them. */
  spans_omitted?: number;
  live_events: {
    count: number;
    first_ts: number | null;
    last_ts: number | null;
    types: { text_delta: number; reasoning_delta: number; tool_start: number; tool_result: number };
  };
  sub_agents: Array<{ root_span_id: string; name: string; span_count: number }>;
  annotations: unknown[];
  /** `reason` is the first line of the reported error: the failing span's output, else its status or exception message. */
  errors: Array<{ span_id: string; name: string; ts: number; first_line_of_output: string; reason: string }>;
  /** All failed steps. `errors` holds the first 50 of them. */
  errors_total: number;
}

function firstLine(text: string | null | undefined, cap = 200): string {
  if (!text) return "";
  const idx = text.indexOf("\n");
  const head = idx === -1 ? text : text.slice(0, idx);
  return head.length > cap ? head.slice(0, cap) : head;
}

function emptyOutline(): RunOutline {
  return {
    run: null,
    summary: {
      span_type_counts: {},
      tool_calls: { total: 0, by_name: [] },
      final_response_preview: "",
    },
    spans: [],
    live_events: {
      count: 0,
      first_ts: null,
      last_ts: null,
      types: { text_delta: 0, reasoning_delta: 0, tool_start: 0, tool_result: 0 },
    },
    sub_agents: [],
    annotations: [],
    errors: [],
    errors_total: 0,
  };
}

const MAX_OUTLINE_TOOLS = 50;
/** With `maxSpans`, a longer run keeps its first and last steps, where a reader looks first. */
export function getRunOutline(runId: string, payloadPreviewChars = 80, maxSpans = Infinity): RunOutline {
  const cap = Math.max(0, Math.min(400, payloadPreviewChars | 0));

  const run = rawQuery(`
    SELECT r.*,
      (SELECT COUNT(*) FROM spans s WHERE s.run_id = r.id) AS span_count,
      (SELECT COUNT(*) FROM live_events e WHERE e.trace_id = r.id) AS live_event_count,
      (SELECT COALESCE(SUM(input_tokens), 0) FROM spans s WHERE s.run_id = r.id) AS total_input_tokens,
      (SELECT COALESCE(SUM(output_tokens), 0) FROM spans s WHERE s.run_id = r.id) AS total_output_tokens,
      (SELECT COALESCE(SUM(LENGTH(COALESCE(s.input_payload, '')) + LENGTH(COALESCE(s.output_payload, ''))), 0)
       FROM spans s WHERE s.run_id = r.id) AS payload_total_chars,
      (SELECT s.model FROM spans s WHERE s.run_id = r.id AND s.model IS NOT NULL LIMIT 1) AS model,
      /*
       * Run-level status: ERROR if any root failed, OK if every root reached
       * a terminal status, else UNSET (still in flight). Same multi-root
        * pitfall as runs_with_hints.finished — picking one arbitrary root
       * with LIMIT 1 misclassifies legacy-SDK runs that produce N sibling
       * roots (synth + per-tool spans).
       */
      (SELECT CASE
                WHEN COUNT(*) = 0 THEN 'UNSET'
                WHEN SUM(CASE WHEN s.status = 'ERROR' THEN 1 ELSE 0 END) > 0 THEN 'ERROR'
                WHEN COUNT(*) = COUNT(CASE WHEN s.status IN ('OK','ERROR') THEN 1 END) THEN 'OK'
                ELSE 'UNSET'
              END
       FROM spans s WHERE s.run_id = r.id AND s.parent_span_id IS NULL) AS status
    FROM runs r WHERE r.id = ?
  `).get(runId);

  // Short-circuit when the run doesn't exist; the endpoint will 404 on `out.run`,
  // but skipping the four follow-up queries keeps direct helper calls cheap too.
  if (!run) return emptyOutline();

  const rawSpans = rawQuery(`
    SELECT id, parent_span_id, name, span_type, status,
           start_time_ms, end_time_ms, duration_ms,
           input_tokens, output_tokens, model,
           SUBSTR(COALESCE(input_payload, ''), 1, ?) AS input_head,
           LENGTH(COALESCE(input_payload, '')) AS input_chars,
           SUBSTR(COALESCE(output_payload, ''), 1, ?) AS output_head,
           LENGTH(COALESCE(output_payload, '')) AS output_chars
    FROM spans WHERE run_id = ?
    ORDER BY ${byStartSql()}
  `).all(cap + 1, cap + 1, runId) as any[];

  // Build a single id→span index reused for depth + child_count + sub-agents,
  // so the per-span `depthOf` walk stays O(depth) instead of O(N) per call.
  const spanById = new Map<string, any>();
  const childCounts = new Map<string, number>();
  for (const s of rawSpans) {
    spanById.set(s.id, s);
    if (s.parent_span_id) childCounts.set(s.parent_span_id, (childCounts.get(s.parent_span_id) ?? 0) + 1);
  }

  // Iterative and cycle-guarded. Nothing in OTLP forbids a span from naming a
  // descendant as its parent, and the recursive version recursed forever on such
  // a pair: a two-span cycle overflowed the stack and made the run permanently
  // unviewable through both this endpoint and the MCP outline tool. A span
  // inside a cycle is reported at the depth of the first node that closed it.
  const depthCache = new Map<string, number>();
  function depthOf(start: any): number {
    const chain: any[] = [];
    const seen = new Set<string>();
    let node = start;
    let base = 0;

    while (node?.parent_span_id) {
      const cached = depthCache.get(node.id);
      if (cached !== undefined) { base = cached; break; }
      if (seen.has(node.id)) { base = 0; break; }
      seen.add(node.id);
      chain.push(node);
      const parent = spanById.get(node.parent_span_id);
      if (!parent) { base = 0; break; }
      node = parent;
    }
    if (node && !node.parent_span_id) base = 0;

    for (let i = chain.length - 1; i >= 0; i--) {
      base += 1;
      depthCache.set(chain[i].id, base);
    }
    return depthCache.get(start.id) ?? 0;
  }

  const spans: OutlineSpan[] = rawSpans.map((s) => ({
    id: s.id,
    parent_id: s.parent_span_id ?? null,
    depth: depthOf(s),
    name: s.name,
    span_type: s.span_type,
    status: s.status ?? "UNSET",
    duration_ms: stepDurationMs(s),
    tokens: { in: s.input_tokens ?? 0, out: s.output_tokens ?? 0 },
    model: s.model,
    input_preview: s.input_chars > cap ? s.input_head.slice(0, cap) + "…" : s.input_head,
    output_preview: s.output_chars > cap ? s.output_head.slice(0, cap) + "…" : s.output_head,
    child_count: childCounts.get(s.id) ?? 0,
  }));

  const span_type_counts: Record<string, number> = {};
  const toolCounts = new Map<string, RunOutline["summary"]["tool_calls"]["by_name"][number]>();
  let totalToolCalls = 0;
  for (const s of spans) {
    const type = s.span_type ?? "UNSET";
    span_type_counts[type] = (span_type_counts[type] ?? 0) + 1;
    if (s.span_type === "TOOL_CALL") {
      totalToolCalls++;
      const existing = toolCounts.get(s.name) ?? {
        name: s.name,
        count: 0,
        errors: 0,
        example: {
          span_id: s.id,
          status: s.status,
          input_preview: s.input_preview,
          output_preview: s.output_preview,
        },
      };
      existing.count++;
      if (s.status === "ERROR") existing.errors++;
      if (s.status === "ERROR" && existing.example.status !== "ERROR") {
        existing.example = {
          span_id: s.id,
          status: s.status,
          input_preview: s.input_preview,
          output_preview: s.output_preview,
        };
      }
      toolCounts.set(s.name, existing);
    }
  }

  let finalResponsePreview = "";
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span.span_type === "LLM_GENERATION" && span.output_preview) {
      finalResponsePreview = span.output_preview;
      break;
    }
  }

  const tools = Array.from(toolCounts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const cut = maxSpans !== Infinity && tools.length > MAX_OUTLINE_TOOLS;
  const summary: RunOutline["summary"] = {
    span_type_counts,
    tool_calls: {
      total: totalToolCalls,
      ...(cut ? { by_name: tools.sort((a, b) => b.errors - a.errors).slice(0, MAX_OUTLINE_TOOLS), names_omitted: tools.length - MAX_OUTLINE_TOOLS } : { by_name: tools }),
    },
    final_response_preview: finalResponsePreview,
  };

  const eventTypes = getDrizzleDb()
    .select({ type: schema.live_events.type, cnt: count() })
    .from(schema.live_events)
    .where(eq(schema.live_events.trace_id, runId))
    .groupBy(schema.live_events.type)
    .all();
  const eventBounds = getDrizzleDb()
    .select({
      cnt: count(),
      first_ts: drizzleSql<number | null>`MIN(${schema.live_events.timestamp})`,
      last_ts: drizzleSql<number | null>`MAX(${schema.live_events.timestamp})`,
    })
    .from(schema.live_events)
    .where(eq(schema.live_events.trace_id, runId))
    .get() as { cnt: number; first_ts: number | null; last_ts: number | null };

  const types = { text_delta: 0, reasoning_delta: 0, tool_start: 0, tool_result: 0 };
  for (const row of eventTypes) {
    if (row.type in types) (types as any)[row.type] = row.cnt;
  }

  const errorRows = getDrizzleDb()
    .select({
      id: schema.spans.id,
      name: schema.spans.name,
      start_time_ms: schema.spans.start_time_ms,
      output_payload: schema.spans.output_payload,
      // OpenInference, the GenAI instrumentations and most SDKs report a failure
      // only in the span status or an exception event, leaving output empty.
      reported_error: drizzleSql<string | null>`CASE WHEN json_valid(${schema.spans.attributes}) THEN COALESCE(
        json_extract(${schema.spans.attributes}, '$."error.message"'),
        json_extract(${schema.spans.attributes}, '$."ai.response.error"'),
        json_extract(${schema.spans.attributes}, '$."exception.message"'),
        json_extract(${schema.spans.attributes}, '$."otel.status.message"'),
        json_extract(${schema.spans.attributes}, '$."error.type"')) END`,
    })
    .from(schema.spans)
    .where(and(eq(schema.spans.run_id, runId), eq(schema.spans.status, "ERROR")))
    .orderBy(drizzleSql.raw(byStartSql()))
    .limit(50)
    .all();

  const errors = errorRows.map((r) => ({
    span_id: r.id,
    name: r.name,
    ts: r.start_time_ms ?? 0,
    first_line_of_output: firstLine(r.output_payload),
    reason: firstLine(r.output_payload) || firstLine(typeof r.reported_error === "string" ? r.reported_error : r.reported_error == null ? null : String(r.reported_error)),
  }));

  // detectSubAgents only reads id / parent_span_id / name / span_type / status /
  // start_time_ms / end_time_ms / duration_ms / model / input_tokens / output_tokens —
  // all already projected into rawSpans. Reuse it instead of issuing a SELECT * that
  // would pull the fat input_payload / output_payload columns we worked to avoid.
  const sub_agents: RunOutline["sub_agents"] = [];
  for (const sa of detectSubAgents(rawSpans as any)) {
    sub_agents.push({ root_span_id: sa.root_span_id, name: sa.name, span_count: sa.span_ids.length });
  }

  const annotations = getDrizzleDb()
    .select()
    .from(schema.annotations)
    .where(eq(schema.annotations.run_id, runId))
    .orderBy(asc(schema.annotations.created_at))
    .all();

  return {
    run: { ...(run as Record<string, unknown>), duration_ms: runDurationMs(rawSpans), agent: runAgentFor(run as RunForAgent) },
    summary,
    ...(spans.length > maxSpans ? { spans: [...spans.slice(0, Math.ceil(maxSpans / 2)), ...spans.slice(spans.length - Math.floor(maxSpans / 2))], spans_omitted: spans.length - maxSpans } : { spans }),
    live_events: { count: eventBounds.cnt, first_ts: eventBounds.first_ts, last_ts: eventBounds.last_ts, types },
    sub_agents,
    annotations: annotations as unknown[],
    errors,
    errors_total: spans.filter((span) => span.status === "ERROR").length,
  };
}

export interface ListSpansOpts {
  filter?: {
    span_type?: string;
    status?: string;
    name?: string;
    /** Exact names, as `matchingSpanNames` finds them. */
    names?: string[];
    model?: string;
    parent_span_id?: string;
    has_payload_match?: string;
    min_duration_ms?: number;
    min_tokens?: number;
  };
  sort?: "start_asc" | "start_desc" | "duration_desc" | "tokens_desc";
  limit?: number;
  offset?: number;
  payload_preview_chars?: number;
}

export interface SpanSkeleton {
  id: string;
  parent_id: string | null;
  name: string;
  span_type: string | null;
  status: string;
  start_time_ms: number;
  duration_ms: number | null;
  tokens: { in: number; out: number };
  model: string | null;
  input_chars: number;
  output_chars: number;
  input_preview: string;
  output_preview: string;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => "\\" + m);
}

export function listSpansFiltered(runId: string, opts: ListSpansOpts = {}): SpanSkeleton[] {
  const cap = Math.max(0, Math.min(400, (opts.payload_preview_chars ?? 0) | 0));
  const limit = Math.max(1, Math.min(500, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);

  const where: string[] = ["run_id = ?"];
  const params: any[] = [runId];
  const f = opts.filter ?? {};

  if (f.span_type) { where.push("span_type = ?"); params.push(f.span_type); }
  if (f.status) { where.push("status = ?"); params.push(f.status); }
  if (f.name) { where.push("LOWER(name) LIKE ? ESCAPE '\\'"); params.push(`%${escapeLike(f.name.toLowerCase())}%`); }
  if (f.names) { where.push("name IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(f.names)); }
  if (f.model) { where.push("model = ?"); params.push(f.model); }
  if (f.parent_span_id) { where.push("parent_span_id = ?"); params.push(f.parent_span_id); }
  if (f.has_payload_match) {
    where.push(`(LOWER(COALESCE(input_payload,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(output_payload,'')) LIKE ? ESCAPE '\\')`);
    const pat = `%${escapeLike(f.has_payload_match.toLowerCase())}%`;
    params.push(pat, pat);
  }
  if (typeof f.min_duration_ms === "number") { where.push(`${stepDurationSql()} >= ?`); params.push(f.min_duration_ms); }
  if (typeof f.min_tokens === "number") {
    where.push("(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) >= ?");
    params.push(f.min_tokens);
  }

  // Lookup is `as Record<string, string>` so an out-of-enum `sort` (e.g. from a
  // hand-rolled REST query) returns `undefined` cleanly and falls back to the
  // default — instead of producing `ORDER BY undefined`, which SQLite would
  // bubble up as `no such column: undefined` and the REST handler would
  // surface as a 500.
  const orderBy = (({
    start_asc: byStartSql(),
    start_desc: byStartSql("spans", "DESC"),
    duration_desc: `${stepDurationSql()} DESC`,
    tokens_desc: "(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) DESC",
  }) as Record<string, string>)[opts.sort ?? "start_asc"] ?? byStartSql();

  const sql = `
    SELECT id, parent_span_id, name, span_type, status,
           start_time_ms, end_time_ms, duration_ms,
           input_tokens, output_tokens, model,
           SUBSTR(COALESCE(input_payload, ''), 1, ?) AS input_head,
           LENGTH(COALESCE(input_payload, '')) AS input_chars,
           SUBSTR(COALESCE(output_payload, ''), 1, ?) AS output_head,
           LENGTH(COALESCE(output_payload, '')) AS output_chars
    FROM spans
    WHERE ${where.join(" AND ")}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `;

  const rows = rawQuery(sql).all(cap + 1, cap + 1, ...params, limit, offset) as any[];

  return rows.map((s: any) => ({
    id: s.id,
    parent_id: s.parent_span_id ?? null,
    name: s.name,
    span_type: s.span_type,
    status: s.status ?? "UNSET",
    start_time_ms: s.start_time_ms,
    duration_ms: stepDurationMs(s),
    tokens: { in: s.input_tokens ?? 0, out: s.output_tokens ?? 0 },
    model: s.model,
    input_chars: s.input_chars,
    output_chars: s.output_chars,
    input_preview: cap > 0 ? (s.input_chars > cap ? s.input_head.slice(0, cap) + "…" : s.input_head) : "",
    output_preview: cap > 0 ? (s.output_chars > cap ? s.output_head.slice(0, cap) + "…" : s.output_head) : "",
  }));
}

/**
 * Rows `listSpansFiltered` would match if it were not paged.
 *
 * That function returns a bare array capped at 500, so a run with more spans
 * came back looking complete: the span tree rendered orphans whose parents were
 * past the cap and nothing said why. The route reports this alongside the page
 * so a caller can tell a full result from a truncated one.
 */
export function countSpansFiltered(runId: string, opts: ListSpansOpts = {}): number {
  const where: string[] = ["run_id = ?"];
  const params: any[] = [runId];
  const f = opts.filter ?? {};

  if (f.span_type) { where.push("span_type = ?"); params.push(f.span_type); }
  if (f.status) { where.push("status = ?"); params.push(f.status); }
  if (f.name) { where.push("LOWER(name) LIKE ? ESCAPE '\\'"); params.push(`%${escapeLike(f.name.toLowerCase())}%`); }
  if (f.names) { where.push("name IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(f.names)); }
  if (f.model) { where.push("model = ?"); params.push(f.model); }
  if (f.parent_span_id) { where.push("parent_span_id = ?"); params.push(f.parent_span_id); }
  if (f.has_payload_match) {
    where.push(`(LOWER(COALESCE(input_payload,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(output_payload,'')) LIKE ? ESCAPE '\\')`);
    const pat = `%${escapeLike(f.has_payload_match.toLowerCase())}%`;
    params.push(pat, pat);
  }
  if (typeof f.min_duration_ms === "number") { where.push(`${stepDurationSql()} >= ?`); params.push(f.min_duration_ms); }
  if (typeof f.min_tokens === "number") {
    where.push("(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) >= ?");
    params.push(f.min_tokens);
  }

  const row = rawQuery(`SELECT COUNT(*) AS c FROM spans WHERE ${where.join(" AND ")}`).get(...params) as { c: number };
  return row?.c ?? 0;
}

/** SQLite has no REGEXP, so the names a pattern matches are found first and then selected like any other filter. */
export async function matchingSpanNames(runId: string, pattern: string): Promise<string[]> {
  assertSafePattern(pattern);
  const names = (rawQuery("SELECT DISTINCT name FROM spans WHERE run_id = ?").all(runId) as { name: string }[]).map(row => row.name);
  const matches = await matchPattern({ source: pattern, flags: "i", texts: names, perText: 1, total: names.length });
  return matches.map(([index]) => names[index]);
}

export interface SearchRunOpts {
  pattern: string;
  case_sensitive?: boolean;
  scope?: ("span_input" | "span_output" | "span_attributes" | "live_event")[];
  span_type?: string;
  context_chars?: number;
  max_matches?: number;
}

export interface SearchMatch {
  span_id: string | null;
  span_name: string | null;
  scope: "span_input" | "span_output" | "span_attributes" | "live_event";
  match_range: [number, number];
  snippet: string;
  payload_total_chars: number;
}

/**
 * Text that every match of a regex must contain, for a SQL prefilter that skips the other rows. Empty when it cannot
 * be told from the pattern: a word in one alternative or in an optional group is not in every match.
 */
export function requiredLiteral(pattern: string): string {
  // These escapes are longer than two characters.
  if (/\\[ckpux0-9]/i.test(pattern)) return "";
  const re = pattern.replace(/\\./gs, " ").replace(/\[[^\]]*\]/g, " ");
  // Before the quantifiers go, because the `?` of `(?:` would take its bracket along.
  if (/[|(]/.test(re)) return "";
  let best = "";
  for (const m of re.replace(/.(?:[*?]|\{\d+(?:,\d*)?\})/gs, " ").matchAll(/[A-Za-z0-9_]+/g)) {
    if (m[0].length > best.length) best = m[0];
  }
  return best;
}

function buildSnippet(text: string, start: number, end: number, ctx: number): string {
  const a = Math.max(0, start - ctx);
  const b = Math.min(text.length, end + ctx);
  const head = a > 0 ? "…" : "";
  const tail = b < text.length ? "…" : "";
  return head + text.slice(a, start) + "<<MATCH>>" + text.slice(start, end) + "<<END>>" + text.slice(end, b) + tail;
}

/**
 * Rejects at once the patterns that are certain to be slow: an unbounded quantifier on a group that contains
 * another one, as in `(a+)+$`. Others can be slow too, so `matchPattern` also limits the time.
 *
 * Returns a reason string when the pattern is rejected, or null when it is fine.
 */
export function redosRisk(pattern: string): string | null {
  if (pattern.length > 1000) return "pattern exceeds 1000 characters";

  // Depth of the group each unbounded quantifier lives in, so a quantifier on a
  // closing group can ask "did my own body contain one?".
  const openIndices: number[] = [];
  const unboundedInGroup: boolean[] = [false];
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { i++; continue; }
    if (inClass) { if (c === "]") inClass = false; continue; }
    if (c === "[") { inClass = true; continue; }

    if (c === "(") { openIndices.push(i); unboundedInGroup.push(false); continue; }

    if (c === ")") {
      const bodyHadUnbounded = unboundedInGroup.pop() ?? false;
      openIndices.pop();
      if (unboundedInGroup.length === 0) unboundedInGroup.push(false);
      const q = quantifierAt(pattern, i + 1);
      if (q.unbounded) {
        if (bodyHadUnbounded) return "nested unbounded quantifiers can backtrack exponentially";
        unboundedInGroup[unboundedInGroup.length - 1] = true;
        i += q.length;
      } else if (bodyHadUnbounded) {
        unboundedInGroup[unboundedInGroup.length - 1] = true;
      }
      continue;
    }

    const q = quantifierAt(pattern, i);
    if (q.unbounded && q.length > 0) {
      unboundedInGroup[unboundedInGroup.length - 1] = true;
      i += q.length - 1;
    }
  }
  return null;
}

function assertSafePattern(pattern: string): void {
  const risk = redosRisk(pattern);
  if (risk) throw new PatternError(`unsafe regex: ${risk}`, 400);
}

function quantifierAt(pattern: string, i: number): { unbounded: boolean; length: number } {
  const c = pattern[i];
  if (c === "*" || c === "+") return { unbounded: true, length: 1 };
  if (c === "{") {
    const close = pattern.indexOf("}", i);
    if (close === -1) return { unbounded: false, length: 0 };
    const body = pattern.slice(i + 1, close);
    if (/^\d+,$/.test(body)) return { unbounded: true, length: close - i + 1 };
    return { unbounded: false, length: 0 };
  }
  return { unbounded: false, length: 0 };
}

// Bounds the joined live-event transcript a single search will assemble. A long
// streaming run can hold far more text than any one search needs to scan.
const LIVE_EVENT_SEARCH_CHAR_CAP = 2_000_000;
const SPAN_SEARCH_ROW_CAP = 2_000;
const SPAN_SEARCH_BYTE_CAP = 16 * 1024 * 1024;

export class SpanSearchLimitError extends Error {
  readonly status = 413;
  constructor() { super("Selected spans exceed search evidence limits (2,000 rows and 16 MiB acquired text)."); }
}

const PER_PAYLOAD_CAP = 10;
const searchCap = (opts: SearchRunOpts) => Math.max(1, Math.min(200, opts.max_matches ?? 50));

interface SearchText {
  text: string;
  scope: SearchMatch["scope"];
  spanName: string | null;
  spanIdAt: (offset: number) => string | null;
}

function searchMatch({ text, scope, spanName, spanIdAt }: SearchText, start: number, end: number, opts: SearchRunOpts): SearchMatch {
  const ctx = Math.max(0, Math.min(400, opts.context_chars ?? 80));
  return { span_id: spanIdAt(start), span_name: spanName, scope, match_range: [start, end],
    snippet: buildSnippet(text, start, end, ctx), payload_total_chars: text.length };
}

/** Finds plain text. `searchRunPattern` finds what a regex matches. */
export function searchRun(runId: string, opts: SearchRunOpts): { matches: SearchMatch[]; truncated: boolean } {
  const cap = searchCap(opts), ci = !opts.case_sensitive;
  const needle = ci ? opts.pattern.toLowerCase() : opts.pattern;
  const matches: SearchMatch[] = [], limits = { truncated: false };
  for (const source of searchTexts(runId, opts, opts.pattern, limits)) {
    const hay = ci ? source.text.toLowerCase() : source.text;
    for (let found = 0, from = 0; found < PER_PAYLOAD_CAP; found++) {
      const idx = hay.indexOf(needle, from);
      if (idx === -1) break;
      matches.push(searchMatch(source, idx, idx + needle.length, opts));
      if (matches.length >= cap) return { matches, truncated: true };
      from = idx + Math.max(1, needle.length);
    }
  }
  return { matches, truncated: limits.truncated };
}

export async function searchRunPattern(runId: string, opts: SearchRunOpts): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
  assertSafePattern(opts.pattern);
  const cap = searchCap(opts), limits = { truncated: false };
  const sources = [...searchTexts(runId, opts, requiredLiteral(opts.pattern), limits)];
  const found = await matchPattern({ source: opts.pattern, flags: opts.case_sensitive ? "g" : "gi", texts: sources.map(source => source.text), perText: PER_PAYLOAD_CAP, total: cap });
  return { matches: found.map(([index, start, end]) => searchMatch(sources[index], start, end, opts)), truncated: limits.truncated || found.length >= cap };
}

/** Every text of a run that the scopes select. Rows without `literal` can be left out, because nothing in them can match. */
function* searchTexts(runId: string, opts: SearchRunOpts, literal: string, limits: { truncated: boolean }): Generator<SearchText> {
  const scopes = new Set(opts.scope ?? ["span_input", "span_output", "span_attributes", "live_event"]);
  const usePrefilter = literal.length >= 2;
  const likePat = usePrefilter ? `%${escapeLike(opts.case_sensitive ? literal : literal.toLowerCase())}%` : null;

  // Span scopes
  const spanWhere: string[] = ["run_id = ?"];
  const spanParams: any[] = [runId];
  if (opts.span_type) { spanWhere.push("span_type = ?"); spanParams.push(opts.span_type); }
  if (usePrefilter) {
    const conds: string[] = [];
    if (scopes.has("span_input")) { conds.push("LOWER(COALESCE(input_payload,'')) LIKE ? ESCAPE '\\'"); spanParams.push(likePat); }
    if (scopes.has("span_output")) { conds.push("LOWER(COALESCE(output_payload,'')) LIKE ? ESCAPE '\\'"); spanParams.push(likePat); }
    if (scopes.has("span_attributes")) { conds.push("LOWER(COALESCE(attributes,'')) LIKE ? ESCAPE '\\'"); spanParams.push(likePat); }
    if (conds.length) spanWhere.push(`(${conds.join(" OR ")})`);
  }

  if (scopes.has("span_input") || scopes.has("span_output") || scopes.has("span_attributes")) {
    const columns = [["span_input", "input_payload"], ["span_output", "output_payload"], ["span_attributes", "attributes"]]
      .filter(([scope]) => scopes.has(scope)).map(([, column]) => column);
    const fields = ["id", "name", ...columns];
    const receipt = `CASE WHEN length(CAST(otlp_evidence AS BLOB)) <= ${OTLP_EVIDENCE_LIMITS.bytes} THEN otlp_evidence ELSE NULL END`;
    const acquired = [...fields, ...(scopes.has("span_attributes") ? [receipt] : [])];
    const bytes = acquired.map(field => `COALESCE(length(CAST((${field}) AS BLOB)), 0)`).join(" + ");
    const where = spanWhere.join(" AND ");
    const rows = runInTransaction(() => {
      const admission = rawQuery(`SELECT count(*) AS count, COALESCE(SUM(${bytes}), 0) AS bytes FROM spans WHERE ${where}`).get(...spanParams) as { count: number; bytes: number };
      if (!Number.isSafeInteger(admission.count) || !Number.isSafeInteger(admission.bytes)
        || admission.count > SPAN_SEARCH_ROW_CAP || admission.bytes > SPAN_SEARCH_BYTE_CAP) throw new SpanSearchLimitError();
      // The admitted typed companion and requested scopes use this same row
      // population; no raw parallel fetch or prefix can authorize projection.
      return rawQuery(`SELECT ${fields.join(", ")}${scopes.has("span_attributes") ? `, ${receipt} AS otlp_evidence` : ""}
        FROM spans WHERE ${where} ORDER BY ${byStartSql()}`).all(...spanParams) as any[];
    });

    for (const r of rows) {
      for (const [scope, col] of [
        ["span_input", "input_payload"],
        ["span_output", "output_payload"],
        ["span_attributes", "attributes"],
      ] as const) {
        if (!scopes.has(scope)) continue;
        let text = r[col] ?? "";
        if (col === "attributes") {
          try { text = withholdAgentDefinitionCapture({ attributes: r.attributes, otlp_evidence: r.otlp_evidence }).attributes ?? ""; }
          catch {
            // An invalid/unprojectable typed companion proves no composite
            // authority. Withhold relevant carriers before matching, never
            // recover a raw companion or search a guessed safe prefix.
            text = withholdAgentDefinitionCapture({ attributes: r.attributes, otlp_evidence: null }).attributes ?? "";
          }
        }
        if (!text) continue;
        yield { text, scope, spanName: r.name, spanIdAt: () => r.id };
      }
    }
  }

  // Live event scope
  // A span_type filter selects spans by their type, and a live event has none —
  // so the filter was silently dropped for this scope and a narrowed search
  // returned events it had been asked to exclude.
  if (scopes.has("live_event") && !opts.span_type) {
    // Searched as one continuous transcript, not event by event.
    //
    // A streamed reply arrives as many small deltas, so a phrase the user can
    // plainly read in the Conversation tab ("brown fox") is usually split across
    // two rows and matched neither of them. The per-row LIKE prefilter had the
    // same blind spot, discarding the rows before matching even ran. Joining
    // first and mapping offsets back gives the search the same view of the text
    // that the reader has.
    const rows = rawQuery(
      `SELECT id, span_id, content FROM live_events WHERE trace_id = ? ORDER BY id ASC`
    ).all(runId) as any[];

    let joined = "";
    const segments: Array<{ start: number; end: number; span_id: string | null }> = [];
    for (const r of rows) {
      const text = r.content ?? "";
      if (!text) continue;
      if (joined.length >= LIVE_EVENT_SEARCH_CHAR_CAP) { limits.truncated = true; break; }
      segments.push({ start: joined.length, end: joined.length + text.length, span_id: r.span_id ?? null });
      joined += text;
    }

    // A match belongs to the event that its first character falls in.
    if (joined) yield { text: joined, scope: "live_event", spanName: null,
      spanIdAt: offset => segments.find(seg => offset >= seg.start && offset < seg.end)?.span_id ?? null };
  }
}

function spanRowToContextSkeleton(s: any) {
  return {
    id: s.id,
    parent_id: s.parent_span_id ?? null,
    name: s.name,
    span_type: s.span_type,
    status: s.status ?? "UNSET",
    start_time_ms: s.start_time_ms,
    duration_ms: stepDurationMs(s),
    tokens: { in: s.input_tokens ?? 0, out: s.output_tokens ?? 0 },
    model: s.model,
  };
}

export function getSpanContext(
  spanId: string,
  opts: { before?: number; after?: number; includeParent?: boolean } = {},
) {
  const before = Math.max(0, opts.before ?? 2);
  const after = Math.max(0, opts.after ?? 2);
  const includeParent = opts.includeParent ?? true;
  const target = getDrizzleDb()
    .select()
    .from(schema.spans)
    .where(eq(schema.spans.id, spanId))
    .limit(1)
    .get() as any;
  if (!target) return null;

  // Single query handles both root and non-root targets: when parent_span_id is
  // NULL, the (`= ?`) branch fails on NULL comparison and we fall through to
  // the IS NULL branch; when it's a value, the IS NOT NULL guard activates the
  // equality branch and disables the NULL branch.
  const siblingParentFilter = target.parent_span_id
    ? eq(schema.spans.parent_span_id, target.parent_span_id)
    : isNull(schema.spans.parent_span_id);
  const siblings = getDrizzleDb()
    .select()
    .from(schema.spans)
    .where(and(eq(schema.spans.run_id, target.run_id), siblingParentFilter))
    .orderBy(drizzleSql.raw(byStartSql()))
    .all() as any[];

  const idx = siblings.findIndex((s) => s.id === spanId);
  const beforeRows = idx >= 0 ? siblings.slice(Math.max(0, idx - before), idx) : [];
  const afterRows = idx >= 0 ? siblings.slice(idx + 1, idx + 1 + after) : [];

  let parent: ReturnType<typeof spanRowToContextSkeleton> | undefined;
  if (includeParent && target.parent_span_id) {
    const p = getDrizzleDb()
      .select()
      .from(schema.spans)
      .where(eq(schema.spans.id, target.parent_span_id))
      .limit(1)
      .get() as any;
    if (p) parent = spanRowToContextSkeleton(p);
  }

  return {
    target: spanRowToContextSkeleton(target),
    before: beforeRows.map((s) => spanRowToContextSkeleton(s)),
    after: afterRows.map((s) => spanRowToContextSkeleton(s)),
    parent,
  };
}
