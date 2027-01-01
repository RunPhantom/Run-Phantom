#!/usr/bin/env node
/** Local Run Phantom commands, loaded only after CLI mode selection. Each command loads what it needs, because most need no server or database. */
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { askLine } from "./ask-line";
import { RUNPHANTOM_BIND_HOST } from "./local-access";
import { findFreePort, isPortFree, parsePortSetting } from "./port-check";
import { IS_PACKAGED_RUNTIME, VERSION } from "./version";
import { stopRunPhantomStartup } from "./runphantom-startup";
import { registerReplayProject, setActiveDaemonPort } from "./agents-config";
import { openInBrowser } from "./open-browser";
import { ensurePrivateFolder } from "./owner-file";
import { PROGRAM, programWithPort, SOURCE_ENTRY } from "./source-paths";
import { style } from "./terminal-style";
import { databaseBeingUpdated, databaseInUse, databaseReleased, findRecordedDaemon, getRunPhantomHealth, holdDatabase, pidFile, portFile, processAlive, readPid, readPort, removeReleased, signDaemon, type RecordedDaemon } from "./daemon-process";

const STATE_DIR = path.join(os.homedir(), ".runphantom");
const PID_PATH = pidFile(STATE_DIR);
const PORT_PATH = portFile(STATE_DIR);
const LOG_PATH = path.join(STATE_DIR, "runphantom.log");
const DEFAULT_PORT = 5947;
const MAX_PORT = 65535;
const PORT_ENV = "RUNPHANTOM_PORT";
const BIND_HOST_ENV = "RUNPHANTOM_BIND_HOST";
const DEFAULT_BIND_HOST = RUNPHANTOM_BIND_HOST;
const STOP_COMMAND = `${PROGRAM} stop`;

/** An expected failure whose message is all the user needs, so it is printed without a stack. */
class CliError extends Error {
  constructor(message: string, readonly status = 1) { super(message); }
}

/**
 * Causes a launched daemon reports to its launcher as an exit status. The log is shared with other daemons and can
 * hold captured text, so the launcher never quotes it.
 */
const LAUNCHED_ENV = "RUNPHANTOM_LAUNCHED";
const DATABASE_IN_USE = 81;
const DATABASE_FOLDER = 82;
async function startFailure(status: number): Promise<string | null> {
  if (status !== DATABASE_IN_USE && status !== DATABASE_FOLDER) return null;
  const { DatabaseFolderError, getDbPath } = await import("./db");
  return status === DATABASE_FOLDER ? new DatabaseFolderError(path.dirname(getDbPath())).message
    : `Another Run Phantom daemon is already using ${getDbPath()}; stop it with \`${STOP_COMMAND}\`, or press Ctrl+C in its terminal, then try again. To run both, set RUNPHANTOM_DB_PATH to a different file.`;
}

function getConfiguredBindHost(): string {
  const raw = process.env[BIND_HOST_ENV]?.trim();
  return raw ? raw : DEFAULT_BIND_HOST;
}

function printRunPhantomAccess(port: number, opts: { pid?: number | null; logs?: boolean } = {}): void {
  const dim = (text: string) => style(2, text, process.stdout.isTTY);
  console.log("");
  console.log(`${style(36, "Run Phantom:", process.stdout.isTTY)} ${style(4, `http://localhost:${port}`, process.stdout.isTTY)}`);
  if (opts.pid) console.log(dim(`Stop: ${STOP_COMMAND}`));
  if (opts.logs) console.log(dim(`Logs: ${LOG_PATH}`));
  console.log("");
  console.log("env");
  console.log("  " + dim(`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:${port}/v1/traces`));
  console.log("");
}

function printPortFallback(requestedPort: number, port: number): void {
  if (port !== requestedPort) {
    console.log(`requested :${requestedPort}; using :${port}`);
  }
}

async function runBackend(): Promise<void> {
  // Loading takes a while. A port that was free before it may be taken after it.
  const [{ createServer }, { DatabaseFolderError }, { CodingHookOwnerRefusal }] = await Promise.all([import("./server"), import("./db"), import("./coding-hooks/owner")]);
  const requestedPort = getConfiguredPort();
  const port = hasExplicitPort() ? requestedPort : await findFreePort(requestedPort);
  const bindHost = getConfiguredBindHost();
  const launched = process.env[LAUNCHED_ENV] === "1";
  delete process.env[LAUNCHED_ENV];
  const { server, close } = await createServer(port).catch(async (error: unknown) => {
    const status = error instanceof DatabaseFolderError ? DATABASE_FOLDER
      : error instanceof CodingHookOwnerRefusal && error.reason === "occupied" ? DATABASE_IN_USE : null;
    const message = status && await startFailure(status);
    if (!message) throw error;
    throw new CliError(message, launched ? status : 1);
  });

  // The daemon is detached with stdio redirected to a log file, so anything that
  // escapes a handler kills it leaving nothing but a truncated log — observed in
  // testing as a daemon that simply vanished mid-session. A rejected promise is
  // usually one stray fetch and losing every open WebSocket over it is the worse
  // outcome, so log and keep serving. An uncaught exception can leave real state
  // torn, so record it properly and then exit.
  process.on("unhandledRejection", (reason) => {
    console.error("[runphantom] unhandled promise rejection (continuing):",
      reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });
  let closing = false, exitStatus = 0;
  const shutdown = (status = 0) => {
    exitStatus = Math.max(exitStatus, status);
    if (closing) return;
    closing = true;
    try { void close().then(() => process.exit(exitStatus), error => { console.error("[runphantom] daemon shutdown failed:", error); process.exit(1); }); }
    catch { process.exit(1); }
  };
  process.on("uncaughtException", (err) => {
    console.error("[runphantom] uncaught exception, shutting down:", err?.stack ?? err);
    shutdown(1);
  });

  process.on("SIGINT", () => shutdown());
  process.on("SIGTERM", () => shutdown());
  process.on("SIGUSR2", () => shutdown()); // nodemon/tsx watch sends SIGUSR2

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE") throw error;
    console.error(`Port ${port} is already in use. Stop the program that uses it, or set ${PORT_ENV} to a free port, then try again.`);
    shutdown(1);
  });
  server.listen(port, bindHost, () => {
    printPortFallback(requestedPort, port);
    printRunPhantomAccess(port);
    void signDaemon(STATE_DIR, port).catch((error: unknown) => console.error("[runphantom] `runphantom stop` may not recognise this daemon:", (error as Error).message));
  });

  // Block forever. Caller (`process.exit(await dispatchRunPhantom(...))`) would
  // otherwise kill us the moment server.listen schedules its callback.
  await new Promise<void>(() => {});
}

async function runMcp(): Promise<void> {
  // The MCP server is a thin WebSocket bridge to the local daemon. If the
  // daemon isn't already running, the bridge would crash on `backend.connect()`
  // with no clear signal to the user (Claude Code surfaces the failure as
  // "Failed to reconnect"). Auto-start the daemon so the plugin is robust to
  // machine restarts. All progress goes to stderr — stdout is reserved for
  // JSON-RPC frames.
  const acpGrant = process.env.RUNPHANTOM_ACP_MCP_GRANT;
  if (acpGrant && !process.env.RUNPHANTOM_URL) throw new Error("Scoped verification MCP requires its owned daemon origin.");
  if (!process.env.RUNPHANTOM_URL) {
    try {
      const result = await ensureDaemonRunning();
      process.env.RUNPHANTOM_URL = `http://localhost:${result.port}`;
      if (!result.alreadyRunning) {
        console.error(
          `[runphantom mcp] auto-started daemon on :${result.port}` +
            (result.pid ? ` (pid ${result.pid})` : "") +
            ` — logs at ${LOG_PATH}`
        );
      }
    } catch (err) {
      console.error(`[runphantom mcp] failed to ensure daemon: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  const { runMcpServer } = await import("./mcp");
  const handle = await runMcpServer(acpGrant ? { acpGrant: { origin: process.env.RUNPHANTOM_URL!, token: acpGrant } } : {});
  if (acpGrant) { await handle.closed; return; }
  const shutdown = async () => { await handle.close(); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGUSR2", shutdown);

  // Block forever; stdio transport stays alive on its own, but we must not
  // let the dispatch chain return into `process.exit(0)`.
  await new Promise<void>(() => {});
}

interface EnsureDaemonResult {
  alreadyRunning: boolean;
  pid: number | null;
  requestedPort: number;
  port: number;
}

interface RunPhantomPortSelection {
  alreadyRunning: boolean;
  port: number;
}

/** A daemon holds a lock beside its database, so a free one proves that the daemon on this port writes somewhere else. */
async function requireChosenDatabase(port: number): Promise<void> {
  if (!process.env.RUNPHANTOM_DB_PATH) return;
  const database = (await import("./db")).getDbPath();
  if (databaseInUse(database)) return;
  throw new Error(`Run Phantom is already running on :${port}, but it does not use ${database}. Stop it with \`${STOP_COMMAND}\` first. To run both, set ${PORT_ENV} to a free port as well.`);
}

async function ensureDaemonRunning(withoutKeys = false): Promise<EnsureDaemonResult> {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  const requestedPort = getConfiguredPort();
  const selection = hasExplicitPort()
    ? await selectExactRunPhantomPort(requestedPort)
    : await selectRunPhantomPort(requestedPort);
  const port = selection.port;

  if (selection.alreadyRunning) {
    await requireChosenDatabase(port);
    try { fs.writeFileSync(PORT_PATH, String(port)); } catch {}
    const { pid, strayPid } = await findRecordedDaemon(STATE_DIR);
    if (!strayPid && readPid(STATE_DIR) !== pid) try { fs.unlinkSync(PID_PATH); } catch {}
    return { alreadyRunning: true, pid, requestedPort, port };
  }

  // Until the new daemon answers, the state files may still be the only way to stop another one.
  const recorded = await findRecordedDaemon(STATE_DIR);
  const keepRecord = recorded.pid !== null || recorded.doubt !== null;

  const logFd = fs.openSync(LOG_PATH, "a");
  // A compiled release re-executes itself; source mode re-executes Bun with
  // this entry file. Packaged mode is a build capability, not a filename test.
  const childArgs = IS_PACKAGED_RUNTIME
    ? ["serve"]
    : [SOURCE_ENTRY, "serve"];
  const env: NodeJS.ProcessEnv = { ...process.env, [PORT_ENV]: String(port), [LAUNCHED_ENV]: "1" };
  if (withoutKeys) for (const { envVars } of Object.values((await import("./secret-store")).SECRET_DEFS)) for (const name of envVars) delete env[name];
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env,
  });
  let failure: string | undefined, exitCode = 0, idle = 0;
  // Unhandled, the async 'error' event would abort the launcher with a bare stack.
  child.on("error", (err) => { failure = `Run Phantom could not be started: ${err.message}`; });
  child.on("exit", (code, signal) => {
    exitCode = code ?? 0;
    failure ??= `Run Phantom ${signal ? `was stopped by ${signal}` : `exited with code ${code}`} before it was ready.`;
  });
  // Recording a slow start straight away lets `stop` reach it.
  if (!keepRecord && child.pid) recordDaemon(child.pid, port);
  child.unref();

  // 30s — cold-start sqlite migration replay + bun import on a loaded CI
  // worker can run for several seconds before /health responds.
  for (let left = 300; left > 0; left--) {
    await sleep(100);
    const health = await getRunPhantomHealth(port);
    if (health && child.pid && health.pid === child.pid) {
      recordDaemon(child.pid, port);
      return { alreadyRunning: false, pid: child.pid, requestedPort, port };
    }
    if (health) {
      // Another daemon took the port first. Its pid is its own launcher's to record.
      child.kill();
      forgetDaemon(child.pid);
      if (!keepRecord) fs.writeFileSync(PORT_PATH, String(port));
      return { alreadyRunning: true, pid: null, requestedPort, port };
    }
    // Two launchers can race for one database; the loser waits for the winner to answer, briefly unless that one is still updating the database.
    if (failure && (idle = exitCode === DATABASE_IN_USE && databaseBeingUpdated((await import("./db")).getDbPath()) ? 0 : idle + 1) >= 20) break;
  }
  if (failure) {
    forgetDaemon(child.pid);
    throw new Error(`${await startFailure(exitCode) ?? failure} Log: ${LOG_PATH}`);
  }
  // The files name another daemon, so `stop` could never reach this one.
  if (keepRecord) child.kill();
  throw new Error(
    `Run Phantom did not respond on :${port} within 30s${keepRecord ? " and was stopped" : ""} — tail ${LOG_PATH} for details`
  );
}

function recordDaemon(pid: number, port: number): void {
  fs.writeFileSync(PID_PATH, String(pid));
  fs.writeFileSync(PORT_PATH, String(port));
}

function forgetDaemon(pid: number | undefined): void {
  if (readPid(STATE_DIR) !== pid) return;
  try { fs.unlinkSync(PID_PATH); } catch {}
  try { fs.unlinkSync(PORT_PATH); } catch {}
}

async function cmdStart(args: string[]): Promise<number> {
  const unknown = args.find(arg => arg !== "--without-keys");
  if (unknown) { console.error(`unknown flag: ${unknown}`); return 64; }
  try {
    const result = await ensureDaemonRunning(args.includes("--without-keys"));
    printPortFallback(result.requestedPort, result.port);
    printRunPhantomAccess(result.port, { pid: result.pid, logs: !result.alreadyRunning || Boolean(result.pid) });
    if (result.alreadyRunning && args.length) console.log("It was running before, so --without-keys changed nothing: it keeps the API keys that it has.");
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
}

/** The recorded daemon, or else the one that `status` reports. A foreground daemon leaves no record. */
async function findDaemon(): Promise<RecordedDaemon> {
  const recorded = await findRecordedDaemon(STATE_DIR);
  if (recorded.pid || recorded.strayPid) return recorded;
  const selection = await selectConfiguredRunPhantomPort().catch(() => null);
  return selection?.alreadyRunning ? findRecordedDaemon(STATE_DIR, selection.port) : recorded;
}

async function cmdStop(): Promise<number> {
  let found = await findDaemon(), startup: ReturnType<typeof stopRunPhantomStartup> | undefined;
  if (!found.pid) {
    // The login service runs a daemon that no file names, so look again once it has stopped.
    startup = stopRunPhantomStartup();
    if (found.doubt) found = await findDaemon();
  }
  const { pid, doubt, strayPid } = found;
  if (!pid && startup?.ok && !startup.skipped) console.log(startup.message);
  if (strayPid) {
    console.error(`Run Phantom was not stopped: ${doubt}. If it is Run Phantom, stop it yourself; otherwise delete ${PID_PATH}.`);
    return 1;
  }
  if (!pid) {
    if (doubt) {
      // Both files stay, so that running `stop` again reaches the same answer.
      console.error(`Run Phantom was not stopped: ${doubt}. If it is Run Phantom, it was started in the foreground: press Ctrl+C in its terminal.${fs.existsSync(PORT_PATH) ? ` Otherwise delete ${PORT_PATH}.` : ""}`);
      return 1;
    }
    const stale = readPid(STATE_DIR);
    if (!(startup?.ok && !startup.skipped)) console.log(`Run Phantom is not running (${stale ? `stale pid ${stale}` : "no pid file"})`);
    try { fs.unlinkSync(PID_PATH); } catch {}
    try { fs.unlinkSync(PORT_PATH); } catch {}
    return 0;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    console.error(`failed to signal pid ${pid}:`, (err as Error).message);
    return 1;
  }
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    if (!processAlive(pid)) {
      try { fs.unlinkSync(PID_PATH); } catch {}
      try { fs.unlinkSync(PORT_PATH); } catch {}
      const startup = stopRunPhantomStartup();
      if (startup.ok && !startup.skipped) console.log(startup.message);
      console.log(`Run Phantom stopped (pid ${pid})`);
      return 0;
    }
  }
  console.error(`pid ${pid} did not exit within 5s`);
  return 1;
}

async function cmdReset(args: string[]): Promise<number> {
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log(`runphantom reset — reset the local Run Phantom database

USAGE
    runphantom reset

This deletes local traces and saved data after confirmation.
`);
      return 0;
    } else {
      console.error(`unknown flag: ${arg}`);
      return 64;
    }
  }

  let selection: RunPhantomPortSelection;
  try {
    selection = await selectConfiguredRunPhantomPort();
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  // Asked before anything is stopped, so that a "no" changes nothing.
  console.error("This will permanently delete the local Run Phantom database: runs, datasets, experiments, conversations, live checks, prompts and saved runs.");
  console.error("To delete only the runs, answer no and choose Delete all runs in Settings.");
  const answer = await askLine('Type "Y" to continue: ');
  if (answer?.trim().toLowerCase() !== "y") {
    console.error(answer === null ? "\nreset cancelled, because nobody answered. Nothing was deleted." : "reset cancelled");
    return 1;
  }

  const { closeDb, getDbPath } = await import("./db");
  const dbPath = getDbPath(), found = await findRecordedDaemon(STATE_DIR);
  if (selection.alreadyRunning || found.pid || databaseInUse(dbPath)) {
    console.error("Run Phantom is running, stopping it first…");
    await cmdStop();
  }
  if (!await databaseReleased(dbPath) || (await findRecordedDaemon(STATE_DIR)).pid) {
    console.error(`A Run Phantom daemon is still using ${dbPath}; aborting reset. Stop it, then try again.`);
    return 1;
  }

  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const existing = targets.filter((target) => fs.existsSync(target));

  closeDb();
  const held = holdDatabase(dbPath);
  if (!held) {
    console.error(`A Run Phantom daemon has started to use ${dbPath}; aborting reset.`);
    return 1;
  }
  try {
    for (const target of existing) await removeReleased(target);
  } finally { held.release(); }
  if (existing.length === 0) {
    console.log("Reset successfully.");
  } else {
    console.log("Reset successfully.");
  }
  return 0;
}

async function cmdStatus(): Promise<number> {
  const { pid } = await findRecordedDaemon(STATE_DIR);
  const requestedPort = getConfiguredPort();
  let selection: RunPhantomPortSelection;
  try {
    selection = await selectConfiguredRunPhantomPort();
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const port = selection.port;
  const healthy = selection.alreadyRunning;
  if (healthy && pid) {
    console.log(`running on :${port} (pid ${pid})`);
    return 0;
  }
  if (healthy) {
    console.log(`running on :${port} (no pid file — started externally)`);
    return 0;
  }
  if (pid) {
    const unhealthyPort = readPort(STATE_DIR) ?? requestedPort;
    console.log(`pid ${pid} alive but /health on :${unhealthyPort} not responding`);
    console.log(`hint: ${programWithPort()} stop && ${programWithPort()} start`);
    return 2;
  }
  console.log("not running");
  console.log(`hint: start it with \`${programWithPort()} start\`, then open http://localhost:${port}`);
  return 1;
}

/**
 * Default action when the user runs `runphantom` with no further
 * subcommand: ensure the daemon is up, then open the UI in the browser.
 * Idempotent — re-running is harmless.
 */
async function cmdRunPhantomDefault(): Promise<number> {
  let port: number;
  try {
    const result = await ensureDaemonRunning();
    port = result.port;
    if (!process.env.RUNPHANTOM_SKIP_WORKSPACE_ACTIVATE) {
      try {
        await activateWorkspace(port, process.cwd());
      } catch (err) {
        console.warn(`[runphantom] ${(err as Error).message}`);
      }
    }
    printPortFallback(result.requestedPort, result.port);
    printRunPhantomAccess(result.port, { pid: result.pid, logs: !result.alreadyRunning || Boolean(result.pid) });
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const url = `http://localhost:${port}`;
  openInBrowser(url);
  return 0;
}

/**
 * `runphantom connect` configures the current project to export traces to
 * the local debugger. Three jobs, in order:
 *
 *   1. Write `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:<port>/v1/traces` into
 *      ./.env (idempotent; won't clobber a different existing value unless
 *      `--force` is given).
 *   2. Start the daemon (or no-op if already running).
 *   3. Open the UI in the browser.
 *
 * The single command a new user runs after install. Designed to be the
 * shortest distance between installation and seeing local traces
 * appear in a browser".
 */
async function cmdConnect(args: string[]): Promise<number> {
  let force = false;
  let envFile: string | null = null;
  let printOnly = false;
  let part: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--force") force = true;
    else if (a === "--print") printOnly = true;
    else if (/^--print=(guide|typescript|python)$/.test(a)) part = a.slice("--print=".length);
    else if (a === "--file") envFile = args[++i] ?? null;
    else if (a.startsWith("--file=")) envFile = a.slice("--file=".length);
    else if (a === "--help" || a === "-h") {
      console.log(`runphantom connect — configure local trace export

USAGE
    runphantom connect [--file=PATH] [--force] [--print]
    runphantom connect --print=guide|typescript|python

WHAT IT DOES
    1. Writes OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:<port>/v1/traces into ./.env
       (or --file=PATH). Idempotent — same line already present is a no-op.
    2. Starts the daemon if not already running.
    3. Opens the UI in the browser.

FLAGS
    --file=PATH   Target env file (default: ./.env in current directory).
    --force       Replace an existing OTEL_EXPORTER_OTLP_TRACES_ENDPOINT line that
                  points elsewhere. Without this, setup bails on a conflict.
    --print       Don't modify any file; just print the export line and
                  skip start/open. Useful for shells that don't read .env.
    --print=guide Print the guide that a coding agent follows to connect a project.
    --print=typescript, --print=python
                  Print a helper without dependencies that sends the steps of an agent.
`);
      return 0;
    } else {
      console.error(`unknown flag: ${a}`);
      return 64;
    }
  }

  if (part === "guide") {
    const guide = (await (await import("./init-skills")).getSkillFiles()).find(file => file.sourceName === "instrument-agent")!.content;
    // Not the PowerShell form: coding agents on Windows often run their commands in Git Bash.
    const program = `${hasExplicitPort() ? `${PORT_ENV}=${getConfiguredPort()} ` : ""}${PROGRAM}`;
    console.log(guide.replaceAll("`runphantom ", () => `\`${program} `));
    return 0;
  }
  if (part) {
    const { pythonSnippet, typescriptSnippet } = await import("./connect-helper");
    console.log(part === "python" ? pythonSnippet() : typescriptSnippet());
    return 0;
  }

  let selection: RunPhantomPortSelection;
  try {
    selection = await selectConfiguredRunPhantomPort();
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const port = selection.port;
  const targetLine = `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:${port}/v1/traces`;

  if (printOnly) {
    console.log(targetLine);
    return 0;
  }

  const target = path.resolve(envFile ?? path.join(process.cwd(), ".env"));
  const writeResult = writeEnvLine(target, targetLine, { force });
  if (writeResult.kind === "conflict") {
    console.error(
      `[connect] ${target} has a different OTEL_EXPORTER_OTLP_TRACES_ENDPOINT value:\n` +
        `  existing: ${writeResult.existing}\n` +
        `  proposed: ${targetLine}\n` +
        `re-run with --force to overwrite, or edit the file manually.`
    );
    return 2;
  }
  if (writeResult.kind === "noop") {
    console.log(`[connect] ${target} already has OTEL_EXPORTER_OTLP_TRACES_ENDPOINT — nothing to write`);
  } else {
    console.log(`[connect] wrote ${targetLine} to ${target}`);
  }

  // Start daemon + open UI. Failure here doesn't undo the env-write — that's
  // intentional, the env line is still useful even if the daemon is down.
  const runResult = await cmdRunPhantomDefault();
  return runResult;
}

interface EnvWriteResult {
  kind: "wrote" | "noop" | "conflict";
  existing?: string;
}

/**
 * Idempotent line-level upsert into a `.env`-style file:
 *
 *   - File doesn't exist → create with the single line.
 *   - Line already present (exact match) → no-op.
 *   - Line key present but value differs:
 *       - force=true → replace the line.
 *       - force=false → return "conflict" without modifying the file.
 *   - Line key absent → append (preserving trailing newline shape).
 */
function writeEnvLine(file: string, line: string, opts: { force: boolean }): EnvWriteResult {
  const eq = line.indexOf("=");
  const key = line.slice(0, eq);
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\s*=`);

  let original = "";
  let exists = false;
  try {
    original = fs.readFileSync(file, "utf8");
    exists = true;
  } catch { /* file doesn't exist — we'll create it */ }

  if (!exists) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, line + "\n");
    return { kind: "wrote" };
  }

  const lines = original.split("\n");
  const idx = lines.findIndex((l) => keyRe.test(l));
  if (idx === -1) {
    const sep = original.endsWith("\n") || original.length === 0 ? "" : "\n";
    fs.writeFileSync(file, original + sep + line + "\n");
    return { kind: "wrote" };
  }
  if (lines[idx].trim() === line) {
    return { kind: "noop" };
  }
  if (!opts.force) {
    return { kind: "conflict", existing: lines[idx] };
  }
  lines[idx] = line;
  fs.writeFileSync(file, lines.join("\n"));
  return { kind: "wrote" };
}

async function isHealthy(port: number): Promise<boolean> {
  return Boolean(await getRunPhantomHealth(port));
}

async function activateWorkspace(port: number, cwd: string): Promise<void> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/workspace/active`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
      signal: AbortSignal.timeout(1_000),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(body || `HTTP ${res.status}`);
    }
  } catch (err) {
    throw new Error(`failed to activate workspace ${cwd}: ${(err as Error).message}`);
  }
}

function getConfiguredPort(): number {
  try {
    return parsePortSetting(PORT_ENV, process.env[PORT_ENV]) ?? DEFAULT_PORT;
  } catch (error) {
    throw new CliError((error as Error).message);
  }
}

function hasExplicitPort(): boolean {
  return Boolean(process.env[PORT_ENV] && process.env[PORT_ENV]?.trim());
}

async function selectExactRunPhantomPort(port: number): Promise<RunPhantomPortSelection> {
  if (await isHealthy(port)) return { alreadyRunning: true, port };
  if (await isPortFree(port)) return { alreadyRunning: false, port };
  throw new Error(`:${port} is already in use by another process.`);
}

async function selectConfiguredRunPhantomPort(): Promise<RunPhantomPortSelection> {
  const requestedPort = getConfiguredPort();
  return hasExplicitPort()
    ? selectExactRunPhantomPort(requestedPort)
    : selectRunPhantomPort(requestedPort);
}

async function selectRunPhantomPort(startPort: number): Promise<RunPhantomPortSelection> {
  const savedPort = hasExplicitPort() ? null : readPort(STATE_DIR);
  if (savedPort && await isHealthy(savedPort)) {
    return { alreadyRunning: true, port: savedPort };
  }

  return findRunPhantomPort(startPort);
}

async function findRunPhantomPort(startPort: number): Promise<RunPhantomPortSelection> {
  for (let port = startPort; port <= MAX_PORT; port++) {
    if (await isHealthy(port)) return { alreadyRunning: true, port };
    if (await isPortFree(port)) return { alreadyRunning: false, port };
  }

  throw new Error(`no usable port available at or above :${startPort}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printRootHelp(): void {
  console.log(`runphantom ${VERSION} — See the run. Find the reason.

USAGE
    runphantom                       Start the daemon and open Run Phantom.
    runphantom connect [flags]       Configure this project for local OTLP export.
    runphantom setup [flags]         Install skills and MCP in supported agents.

DAEMON
    runphantom open                  Start and open the UI.
    runphantom start                 Start in the background.
    runphantom stop                  Stop the daemon.
    runphantom status                Show daemon health.
    runphantom serve                 Run in the foreground.
    runphantom reset                 Delete all local data, datasets too, after confirmation.
    runphantom mcp                   Serve MCP over stdio.

RUNS
    runphantom runs                  List captured runs. Add --failed, --search TEXT or --since 12h.
    runphantom runs show last-failed Show the steps of a run and why it failed.
    runphantom runs review RUN       Look for known problems in a run, without a model.
    runphantom runs compare RUN RUN  Show what differs between two runs.

TEAM
    runphantom team serve            Start the isolated shared team service.
    runphantom team --help           Show team configuration and access.

EVALUATIONS
    runphantom eval run FILE         Run a dataset file against a local agent and decide the release gate.
    runphantom eval prove            Run a failed case again and grade the new runs.
    runphantom eval exec FILE -- CMD Run its cases with your own command, such as bun agent.ts.
    runphantom eval play NAME        Play a saved conversation against a local agent, once or several times.
    runphantom eval check            Decide again for saved results, also with limits for time and cost.
    runphantom eval --help           Show dataset sync, baselines, reports and exit codes.

TOOLS
    runphantom hooks install codex --local --full --consent-full
                                    Capture this project's Codex observations.
    runphantom hooks doctor codex --local
                                    Inspect configuration without claiming capture.
    runphantom sync                  Refresh tracked agent integrations.
    runphantom replay register       Register replay configuration for this project.
    runphantom uninstall             Remove Run Phantom from this machine.

ENVIRONMENT
    RUNPHANTOM_PORT                  Exact daemon port (default: ${DEFAULT_PORT}).
    RUNPHANTOM_DB_PATH               SQLite path (default: ~/.runphantom/runphantom.db).
    RUNPHANTOM_BIND_HOST             Bind interface (default: 127.0.0.1).
    RUNPHANTOM_ALLOWED_HOSTS         Comma-separated extra Host header names.
    RUNPHANTOM_ALLOWED_SOURCE_IPS    Exact non-loopback client IPs to permit.
    RUNPHANTOM_ALLOWED_ORIGINS       Comma-separated browser origins for mutations.
    RUNPHANTOM_UI_PORT               Local Vite UI port (default: 5948).
    RUNPHANTOM_URL                   Daemon URL used by the MCP bridge.
`);
}

async function dispatchReplay(verb: string | undefined, rest: string[]): Promise<number> {
  switch (verb) {
    case "register": {
      let cwd = process.cwd();
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--cwd") cwd = path.resolve(rest[++i] ?? process.cwd());
        else if (arg.startsWith("--cwd=")) cwd = path.resolve(arg.slice("--cwd=".length));
        else if (arg === "-h" || arg === "--help") {
          console.log(`runphantom replay register — register project replay config

USAGE
    runphantom replay register [--cwd=DIR]
`);
          return 0;
        } else {
          console.error(`unknown flag: ${arg}`);
          return 64;
        }
      }
      try {
        setActiveDaemonPort((await selectConfiguredRunPhantomPort()).port);
        const result = await registerReplayProject(cwd);
        console.log("Registered replay project:");
        console.log(`  path: ${result.cwd}`);
        console.log(`  config: ${result.configPath}`);
        console.log("  agents:");
        for (const agent of result.agents) console.log(`    - eventName: ${agent}`);
        return 0;
      } catch (err) {
        console.error((err as Error).message);
        return 1;
      }
    }
    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(`runphantom replay — local agent replay helpers

USAGE
    runphantom replay register [--cwd=DIR]
`);
      return 0;
    default:
      console.error(`unknown subcommand: replay ${verb}`);
      return 64;
  }
}

const DAEMON_COMMAND_HELP: Record<string, string> = {
  open: "Start the daemon if needed and open Run Phantom in the browser.",
  start: "Start the daemon in the background.",
  stop: "Stop the background daemon.",
  status: "Show daemon health.",
  serve: "Run the daemon in the foreground.",
  mcp: "Serve the Run Phantom MCP tools over stdio.",
};

async function dispatchRunPhantom(verb: string | undefined, rest: string[]): Promise<number> {
  // These verbs take no flags, so without this `stop --help` would stop the daemon.
  if (verb && verb in DAEMON_COMMAND_HELP && rest.some((arg) => arg === "-h" || arg === "--help")) {
    console.log(`runphantom ${verb} — ${DAEMON_COMMAND_HELP[verb]}\n\nUSAGE\n    runphantom ${verb}\n`);
    return 0;
  }
  switch (verb) {
    case undefined:
    case "open":
      return cmdRunPhantomDefault();
    case "connect":
      return cmdConnect(rest);
    case "start":
      return cmdStart(rest);
    case "stop":
      return cmdStop();
    case "reset":
      return cmdReset(rest);
    case "status":
      return cmdStatus();
    case "serve":
      await runBackend(); // never resolves
      return 0;
    case "mcp":
      await runMcp();
      return 0;
    case "-h":
    case "--help":
    case "help":
      printRootHelp();
      return 0;
    case "-v":
    case "--version":
    case "version":
      console.log(VERSION);
      return 0;
    default:
      console.error(`unknown subcommand: ${verb}`);
      console.error(`run \`${PROGRAM} --help\` for usage.`);
      return 64;
  }
}

/** The commands that write to the state folder. `setup` makes the folder itself, because it writes nothing when it finds no coding agent. */
function writesState([top, verb]: string[]): boolean {
  return top === undefined || ["open", "connect", "start", "serve", "mcp", "sync"].includes(top)
    || top === "replay" && verb === "register" || top === "hooks" && verb === "install";
}

(async () => {
  const top = process.argv[2], args = process.argv.slice(2);
  if (writesState(args) && !args.some(arg => arg === "-h" || arg === "--help" || arg.startsWith("--print"))) ensurePrivateFolder(STATE_DIR);
  switch (top) {
    case undefined:
      process.exit(await cmdRunPhantomDefault());
      break;
    case "-h":
    case "--help":
    case "help":
      printRootHelp();
      process.exit(0);
      break;
    case "-v":
    case "--version":
    case "version":
      console.log(VERSION);
      process.exit(0);
      break;
    case "hooks":
      process.exit(await (await import("./coding-hooks/commands")).cmdCodingHooks(process.argv.slice(3), ensureDaemonRunning));
      break;
    case "setup":
      process.exit(await (await import("./init")).cmdSetup(process.argv.slice(3)));
      break;
    case "sync":
      process.exit(await (await import("./install/sync")).cmdSync(process.argv.slice(3)));
      break;
    case "replay":
      process.exit(await dispatchReplay(process.argv[3], process.argv.slice(4)));
      break;
    case "eval":
      process.exit(await (await import("./evaluations/cli")).cmdEval(process.argv.slice(3), process.env.RUNPHANTOM_URL ?? `http://127.0.0.1:${hasExplicitPort() ? getConfiguredPort() : readPort(STATE_DIR) ?? DEFAULT_PORT}`));
      break;
    case "runs":
      process.exit(await (await import("./runs-cli")).cmdRuns(process.argv.slice(3), process.env.RUNPHANTOM_URL ?? `http://127.0.0.1:${hasExplicitPort() ? getConfiguredPort() : readPort(STATE_DIR) ?? DEFAULT_PORT}`));
      break;
    case "uninstall":
      process.exit(await (await import("./uninstall")).cmdUninstall(process.argv.slice(3)));
      break;
    case "open":
    case "connect":
    case "start":
    case "stop":
    case "reset":
    case "status":
    case "serve":
    case "mcp":
      process.exit(await dispatchRunPhantom(top, process.argv.slice(3)));
      break;
    default:
      console.error(`unknown subcommand: ${top}`);
      console.error(`run \`${PROGRAM} --help\` for usage.`);
      process.exit(64);
  }
})().catch((err) => {
  console.error(err instanceof CliError ? err.message : err);
  process.exit(err instanceof CliError ? err.status : 1);
});
